begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Roll back producers first. Retain all queued events and dedupe keys.
drop function public.record_confirmed_registration(uuid,uuid,text);

create or replace function public.record_verified_billing_analytics(p_owner uuid,p_consent uuid,p_hash text,p_provider text,p_environment text,
 p_subscription text,p_verified_at timestamptz,p_event text,p_key text,p_at timestamptz,p_properties jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Forbidden' using errcode='42501'; end if;
 if p_event not in ('trial_started','trial_converted','trial_cancelled','subscription_cancelled','retention_offer_accepted')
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
