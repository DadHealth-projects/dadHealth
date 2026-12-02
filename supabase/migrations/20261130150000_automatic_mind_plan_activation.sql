begin;

create function public.ensure_pro_mind_plan(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  at_time timestamptz;
  today date;
  goals jsonb;
  variant text;
begin
  if p_user_id is null then return; end if;

  perform pg_advisory_xact_lock(
    hashtextextended('mind-plan:' || p_user_id::text, 0)
  );

  if exists (
    select 1 from public.mind_plans
    where user_id = p_user_id
  ) then return; end if;

  if public.user_has_pro_access(p_user_id)
     is distinct from true then return; end if;

  select profile.goals into goals
  from public.user_profile profile
  where profile.user_id = p_user_id;

  if not found then return; end if;

  at_time := clock_timestamp();
  today := public.scoring_date_at(p_user_id, at_time);

  if today is null then
    raise exception 'Mind plan calendar unavailable';
  end if;

  variant := case
    when goals ? 'I''m struggling and not saying so'
      or goals ? 'I''m going through a tough chapter'
      then 'gentle'
    when goals ? 'I want to be more present'
      then 'presence'
    else 'balanced'
  end;

  insert into public.mind_plans(
    user_id, version, copy_status, variant,
    actions, created_at, started_on
  )
  values(
    p_user_id, 'mind-plan-v1', 'draft', variant,
    public.mind_plan_actions_v1(variant),
    at_time, today
  )
  on conflict (user_id) do nothing;
end;
$$;

revoke all on function public.ensure_pro_mind_plan(uuid)
from public, anon, authenticated, service_role;

create function public.activate_pro_mind_plan()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.ensure_pro_mind_plan(new.user_id);
  return new;
exception when others then
  raise warning 'Mind plan activation failed: %', SQLSTATE;
  return new;
end;
$$;

revoke all on function public.activate_pro_mind_plan()
from public, anon, authenticated, service_role;

create trigger zz_activate_mind_plan_entitlement
after insert or update on public.subscription_entitlements
for each row execute function public.activate_pro_mind_plan();

create trigger zz_activate_mind_plan_manual_grant
after insert or update of manual_pro_grant on public.user_profile
for each row
when (new.manual_pro_grant is true)
execute function public.activate_pro_mind_plan();

select public.ensure_pro_mind_plan(p.user_id)
from public.user_profile p
where public.user_has_pro_access(p.user_id)
and not exists (
  select 1 from public.mind_plans m
  where m.user_id = p.user_id
);

commit;
