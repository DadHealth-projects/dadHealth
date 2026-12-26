begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- A website signup belongs to the original anonymous browser consent.
-- Keep only the once-per-account key on the account. Never merge identities.
create function public.record_confirmed_registration(p_owner uuid,p_consent uuid,p_hash text)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
declare c public.analytics_consents; confirmed timestamptz;
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Forbidden' using errcode='42501'; end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('account-privacy:'||p_owner::text,0));
 perform pg_advisory_xact_lock(hashtextextended('analytics-consent:'||p_consent::text,0));
 if exists(select 1 from public.account_deletion_tombstones where user_id=p_owner) then return false; end if;
 select * into c from public.analytics_consents where id=p_consent and user_id is null
   and secret_hash=p_hash and revoked_at is null and expires_at>clock_timestamp();
 if not found then return false; end if;
 select email_confirmed_at into confirmed from auth.users where id=p_owner
   and created_at>=c.created_at and email_confirmed_at>=created_at
   and email_confirmed_at between clock_timestamp()-interval '7 days' and clock_timestamp();
 if confirmed is null then return false; end if;
 if exists(select 1 from public.analytics_funnel_keys where user_id=p_owner and key='sign_up') then return true; end if;
 if (select count(*) from public.analytics_outbox where consent_id=p_consent and state in ('pending','sending'))>=200 then return false; end if;
 insert into public.analytics_funnel_keys(user_id,key) values(p_owner,'sign_up') on conflict do nothing;
 if found then
  insert into public.analytics_outbox(id,consent_id,user_id,distinct_id,event,occurred_at,properties)
  values(gen_random_uuid(),p_consent,null,c.distinct_id,'sign_up',confirmed,'{}');
 end if;
 return true;
end $$;
revoke all on function public.record_confirmed_registration(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.record_confirmed_registration(uuid,uuid,text) to service_role;

-- Preserve the 20261126170000 verification path and its ACL.
create or replace function public.record_verified_billing_analytics(p_owner uuid,p_consent uuid,p_hash text,p_provider text,p_environment text,
 p_subscription text,p_verified_at timestamptz,p_event text,p_key text,p_at timestamptz,p_properties jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Forbidden' using errcode='42501'; end if;
 if p_event not in ('direct_paid','trial_started','trial_converted','trial_cancelled','subscription_cancelled','retention_offer_accepted')
  or p_key !~ '^billing:[a-f0-9]{64}$' then return false; end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('account-privacy:'||p_owner::text,0));
 perform pg_advisory_xact_lock(hashtextextended('analytics-consent:'||p_consent::text,0));
 if not exists(select 1 from public.analytics_consents where id=p_consent and user_id=p_owner and secret_hash=p_hash and revoked_at is null and expires_at>clock_timestamp()) then return false; end if;
 if not exists(select 1 from public.subscription_entitlements where user_id=p_owner and provider=p_provider and environment=p_environment
  and provider_subscription_id=p_subscription and last_verified_at=p_verified_at)
 and not exists(select 1 from public.billing_analytics_transitions t where t.user_id=p_owner and t.provider=p_provider
  and t.environment=p_environment and t.provider_subscription_id=p_subscription and t.verified_at=p_verified_at) then return false; end if;
 return public.enqueue_analytics_fact(p_owner,p_consent,p_event,p_properties,p_key,p_at);
end $$;

commit;
