begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.subscription_entitlements add column if not exists google_replaced_by uuid;

create or replace function public.upsert_subscription_analytics_snapshot(p_snapshot jsonb,p_evidence jsonb default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare uid uuid:=(p_snapshot->>'p_user_id')::uuid; prior public.subscription_entitlements; accepted public.subscription_entitlements; result_id uuid;
 token text := p_snapshot->>'p_provider_subscription_id';
 linked text := p_snapshot->>'p_google_linked_token';
 verified timestamptz := (p_snapshot->>'p_last_verified_at')::timestamptz;
 predecessor public.subscription_entitlements;
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Forbidden' using errcode='42501'; end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('account-privacy:'||uid::text,0));
 perform pg_advisory_xact_lock(hashtextextended('subscription:'||uid::text,0));
 -- Serialize the token pair even when observations race under different owners.
 if p_snapshot->>'p_provider' = 'google' then
   if token = linked or linked = '' then raise exception 'Invalid Play replacement'; end if;
   perform pg_advisory_xact_lock(hashtextextended('play:' || least(token,linked),0));
   if linked is not null then
     perform pg_advisory_xact_lock(hashtextextended('play:' || greatest(token,linked),0));
   end if;
 end if;
 select * into prior from public.subscription_entitlements where provider=p_snapshot->>'p_provider' and provider_subscription_id=p_snapshot->>'p_provider_subscription_id';
 if p_snapshot->>'p_provider' = 'google' then
   if prior.id is not null and (prior.user_id <> uid or prior.environment <> p_snapshot->>'p_environment') then
     raise exception 'Play ownership mismatch' using errcode='23505';
   end if;
   if prior.last_verified_at >= verified then
     return jsonb_build_object('id',prior.id,'ignored',true);
   end if;
   if linked is not null then
     select * into predecessor from public.subscription_entitlements
       where provider='google' and provider_subscription_id=linked;
     if predecessor.id is not null and (predecessor.user_id <> uid
         or predecessor.id = prior.google_replaced_by
         or predecessor.environment <> p_snapshot->>'p_environment'
         or (predecessor.provider_account_id is not null
             and predecessor.provider_account_id is distinct from p_snapshot->>'p_provider_account_id')
         or (predecessor.google_replaced_by is not null
             and predecessor.google_replaced_by is distinct from prior.id)) then
       raise exception 'Play replacement ownership mismatch' using errcode='23505';
     end if;
   end if;
 end if;
 if prior.google_replaced_by is null then
   result_id:=public.upsert_subscription_with_cancellation_evidence(p_snapshot,p_evidence);
   select * into strict accepted from public.subscription_entitlements where id=result_id;
 else
   -- In a reverse-order chain a delayed middle token may establish its own
   -- predecessor, but cannot restore its access or generate a billing event.
   result_id:=prior.id;
   accepted:=prior;
 end if;
 -- A completed transfer carries the currently effective plan, even during
 -- deferred changes. Pending/cancelled attempts never retire the old token.
 if accepted.provider='google' and linked is not null
    and (accepted.last_verified_at=verified or prior.google_replaced_by is not null)
    and ((p_snapshot->>'p_status' in ('active','trialing','grace_period')
          and (p_snapshot->>'p_current_period_end')::timestamptz>now())
         or (p_snapshot->>'p_status' in ('paused','expired','canceled','revoked')
             and p_snapshot->'p_google_replacement_effective' = 'true'::jsonb))
    and predecessor.google_replaced_by is null then
   if predecessor.id is null then
     -- The replacement can arrive before the original token. Keep a non-granting
     -- ownership marker so its first delayed notification cannot grant access.
     insert into public.subscription_entitlements
       (user_id,provider,provider_subscription_id,provider_account_id,status,environment,google_replaced_by)
     values (uid,'google',linked,accepted.provider_account_id,'revoked',accepted.environment,result_id);
   else
     update public.subscription_entitlements set status='revoked',auto_renews=false,
       google_replaced_by=result_id,updated_at=now() where id=predecessor.id;
   end if;
 end if;
 if prior.google_replaced_by is not null then
   return jsonb_build_object('id',result_id,'ignored',true);
 end if;
 return jsonb_build_object('id',result_id,'previous',case when prior.id is null then null else to_jsonb(prior) end,'current',to_jsonb(accepted),
  'trialPeriod',(select jsonb_build_object('startedAt',started_at,'endsAt',ends_at) from public.subscription_trial_periods where subscription_id=result_id and user_id=uid));
end $$;

commit;
