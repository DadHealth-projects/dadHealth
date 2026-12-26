begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- The previous function cannot enforce supersession. Exclude concurrent
-- writes until the check and schema change commit together.
lock table public.subscription_entitlements in access exclusive mode;
do $$
begin
  if exists(select 1 from public.subscription_entitlements where google_replaced_by is not null) then
    raise exception 'Google replacements exist. Keep the forward function and use a forward correction.';
  end if;
end $$;

create or replace function public.upsert_subscription_analytics_snapshot(p_snapshot jsonb,p_evidence jsonb default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare uid uuid:=(p_snapshot->>'p_user_id')::uuid; prior public.subscription_entitlements; accepted public.subscription_entitlements; result_id uuid;
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Forbidden' using errcode='42501'; end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('account-privacy:'||uid::text,0));
 perform pg_advisory_xact_lock(hashtextextended('subscription:'||uid::text,0));
 select * into prior from public.subscription_entitlements where provider=p_snapshot->>'p_provider' and provider_subscription_id=p_snapshot->>'p_provider_subscription_id';
 result_id:=public.upsert_subscription_with_cancellation_evidence(p_snapshot,p_evidence);
 select * into strict accepted from public.subscription_entitlements where id=result_id;
 return jsonb_build_object('id',result_id,'previous',case when prior.id is null then null else to_jsonb(prior) end,'current',to_jsonb(accepted),
  'trialPeriod',(select jsonb_build_object('startedAt',started_at,'endsAt',ends_at) from public.subscription_trial_periods where subscription_id=result_id and user_id=uid));
end $$;

alter table public.subscription_entitlements drop column google_replaced_by;
commit;
