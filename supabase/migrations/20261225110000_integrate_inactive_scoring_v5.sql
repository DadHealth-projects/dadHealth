-- V4 configuration has a fixed identity and singleton consumers. Keep it intact.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local search_path = pg_catalog, public;

create table public.daily_health_v5_config (
  model_version text primary key check (model_version = 'daily_health_70_30_95_v5'),
  effective_week_start date check (extract(isodow from effective_week_start) = 1),
  activity_target numeric not null default 28 check (activity_target = 28),
  score_scale numeric not null default 0.95 check (score_scale = 0.95)
);
insert into public.daily_health_v5_config(model_version) values ('daily_health_70_30_95_v5');
alter table public.daily_health_v5_config enable row level security;
revoke all on public.daily_health_v5_config from public, anon, authenticated, service_role;
grant select on public.daily_health_v5_config to authenticated, service_role;
grant update(effective_week_start) on public.daily_health_v5_config to service_role;
create policy v5_config_read on public.daily_health_v5_config for select to authenticated using (true);
create trigger guard_daily_health_v5_activation before update or delete on public.daily_health_v5_config
for each row execute function public.guard_daily_health_model_activation();

create function public.daily_health_scoring_v5_applies(day_key date)
returns boolean language sql stable security invoker set search_path = pg_catalog, public as $$
  select coalesce(day_key >= effective_week_start,false) from public.daily_health_v5_config;
$$;
revoke all on function public.daily_health_scoring_v5_applies(date) from public, anon;
grant execute on function public.daily_health_scoring_v5_applies(date) to authenticated, service_role;

-- Calendar history needs elapsed dates only. Move the candidate body into a
-- bounded period implementation and keep the rolling entry point seven days.
do $migration$
declare
  body text := (select prosrc from pg_proc where oid =
    'public.calculate_dad_score_rolling_v5(uuid,date)'::regprocedure);
begin
  if strpos(body,'generate_series(1,7)') = 0 or strpos(body,'if p_user_id is null') = 0 then
    raise exception 'Unexpected candidate calculation';
  end if;
  body := replace(body,'generate_series(1,7)','generate_series(1,p_days)');
  body := replace(body,'if p_user_id is null','if p_days is null or p_days not between 1 and 7 or p_user_id is null');
  execute format('create function public.calculate_dad_score_period_v5(p_user_id uuid,p_end_date date,p_days integer)
    returns table (mind_score numeric,body_score numeric,bond_score numeric,
      mind_has_data boolean,body_has_data boolean,bond_has_data boolean,
      total_score integer,weakest_pillar text,score_model_version text)
    language plpgsql stable security invoker set search_path = pg_catalog, public as %L',body);
end $migration$;
revoke all on function public.calculate_dad_score_period_v5(uuid,date,integer) from public, anon, authenticated;
grant execute on function public.calculate_dad_score_period_v5(uuid,date,integer) to service_role;

create or replace function public.calculate_dad_score_rolling_v5(p_user_id uuid,p_end_date date)
returns table (mind_score numeric,body_score numeric,bond_score numeric,
  mind_has_data boolean,body_has_data boolean,bond_has_data boolean,
  total_score integer,weakest_pillar text,score_model_version text)
language sql stable security invoker set search_path = pg_catalog, public as $$
  select * from public.calculate_dad_score_period_v5(p_user_id,p_end_date,7);
$$;

-- Change only dispatch inside existing guarded procedures. Abort on schema drift.
do $migration$
declare
  patch record;
  ddl text;
begin
  for patch in select * from (values
    ('calculate_dad_score_rolling_active(uuid,date)',
      $old$select effective_week_start into strict effective$old$,
      $new$if public.daily_health_scoring_v5_applies(p_end_date - 1) then
        return query select s.mind_score,s.body_score,s.bond_score,s.mind_has_data,s.body_has_data,s.bond_has_data
        from public.calculate_dad_score_rolling_v5(p_user_id,p_end_date) s;
        return;
      end if;
      select effective_week_start into strict effective$new$),
    ('calculate_dad_score_period(uuid,date,date,timestamptz,timestamptz)',
      $old$select effective_week_start into strict effective$old$,
      $new$if public.daily_health_scoring_v5_applies(p_start_date) then
        if p_end_date is null or p_end_date - p_start_date <> 7 then
          raise exception 'Invalid V5 scoring period' using errcode='22023';
        end if;
        return query select s.mind_score,s.body_score,s.bond_score,s.mind_has_data,s.body_has_data,s.bond_has_data
        from public.calculate_dad_score_rolling_v5(p_user_id,p_end_date) s;
        return;
      end if;
      select effective_week_start into strict effective$new$),
    ('get_daily_health_breakdown_v2()',
      $old$when config.effective_week_start is not null$old$,
      $new$when public.daily_health_scoring_v5_applies(public.scoring_current_date(auth.uid()))
              then 'daily_health_70_30_95_v5'
            when config.effective_week_start is not null$new$),
    ('validate_weekly_report_observation(uuid,date,timestamptz)',
      $old$when public.daily_health_scoring_v4_applies(p_week)$old$,
      $new$when public.daily_health_scoring_v5_applies(p_week) then
              jsonb_build_object('dailyHealth',(select to_jsonb(c) from public.daily_health_v5_config c))
            when public.daily_health_scoring_v4_applies(p_week)$new$),
    ('validate_weekly_report_observation(uuid,date,timestamptz)',
      $old$and public.daily_health_scoring_v4_applies(p_week)$old$,
      $new$and (public.daily_health_scoring_v5_applies(p_week) or public.daily_health_scoring_v4_applies(p_week))$new$),
    ('validate_weekly_report_observation(uuid,date,timestamptz)',
      $old$and not (
              public.daily_health_scoring_v4_applies(p_week)$old$,
      $new$and not (
              (public.daily_health_scoring_v5_applies(p_week) or public.daily_health_scoring_v4_applies(p_week))$new$),
    ('build_weekly_report_candidate(uuid,date,timestamptz)',
      $old$when public.daily_health_scoring_v4_applies(wk)$old$,
      $new$when public.daily_health_scoring_v5_applies(wk) then 'daily_health_70_30_95_v5'
   when public.daily_health_scoring_v4_applies(wk)$new$),
    ('build_weekly_report_candidate(uuid,date,timestamptz)',
      $old$'score',jsonb_build_object('state','available','value',score)$old$,
      $new$'score',case when score is null then jsonb_build_object('state','missing')
       else jsonb_build_object('state','available','value',score) end$new$),
    ('build_weekly_report_candidate(uuid,date,timestamptz)',
      'when comparable and prior_score is not null',
      'when comparable and score is not null and prior_score is not null'),
    ('build_weekly_report_candidate(uuid,date,timestamptz)',
      $old$'focus',jsonb_build_object('pillar',weakest,'action',focus_action,'text',focus_text)$old$,
      $new$'focus',case when pillars#>>'{mind,score,value}' is not null
        and pillars#>>'{body,score,value}' is not null and pillars#>>'{bond,score,value}' is not null
        then jsonb_build_object('pillar',weakest,'action',focus_action,'text',focus_text) end$new$)
  ) as changes(signature,anchor,replacement)
  loop
    ddl := replace(pg_get_functiondef(('public.' || patch.signature)::regprocedure),chr(13),'');
    if array_length(string_to_array(ddl,patch.anchor),1) is distinct from 2 then
      raise exception 'Unexpected scoring definition % at %',patch.signature,patch.anchor;
    end if;
    execute replace(ddl,patch.anchor,patch.replacement);
  end loop;
end $migration$;

-- Preserve the membership migration's owner filter and invoker security.
create or replace view public.dad_score_view
  with (security_invoker = true)
as
select * from (
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when baseline.eligible and current_scores.mind_has_data and previous_scores.mind_has_data
    then previous_scores.mind_score end as previous_mind_score,
  case when baseline.eligible and current_scores.body_has_data and previous_scores.body_has_data
    then previous_scores.body_score end as previous_body_score,
  case when baseline.eligible and current_scores.bond_has_data and previous_scores.bond_has_data
    then previous_scores.bond_score end as previous_bond_score,
  case when baseline.eligible and current_scores.mind_has_data and previous_scores.mind_has_data
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when baseline.eligible and current_scores.body_has_data and previous_scores.body_has_data
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when baseline.eligible and current_scores.bond_has_data and previous_scores.bond_has_data
    then current_scores.bond_score - previous_scores.bond_score end as bond_week_change,
  round((current_scores.mind_score + current_scores.body_score + current_scores.bond_score) / 3.0)::integer as total_score,
  case
    when current_scores.mind_score is null or current_scores.body_score is null or current_scores.bond_score is null then null
    when current_scores.mind_score <= current_scores.body_score and current_scores.mind_score <= current_scores.bond_score then 'mind'
    when current_scores.body_score <= current_scores.bond_score then 'body'
    else 'bond'
  end as weakest_pillar,
  case
    when not exists (select 1 from public.mood_logs m where m.user_id = p.user_id and m.date = current_week.today) then 'checkin'::text
    when current_scores.mind_score is null or current_scores.body_score is null or current_scores.bond_score is null then null
    else (
      select actions.action from lateral (values
        (current_scores.mind_score, true, 'mind_breathing'::text, 1),
        (current_scores.body_score, not exists (
          select 1 from public.workout_sessions w where w.user_id = p.user_id
            and w.performed_at >= public.scoring_display_boundary(p.user_id,current_week.today) and w.performed_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.activity_date = current_week.today
            and (a.pillar = 'body' or (a.pillar = 'bond' and a.activity_type = 'mini_partners'))
        ), 'body_workout'::text, 2),
        (current_scores.bond_score, (v5.active or not exists (
          select 1 from public.journal_entries j where j.user_id = p.user_id
            and j.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and j.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        )) and not exists (
          select 1 from public.bond_logs bl where bl.user_id = p.user_id
            and bl.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and bl.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.present_dad_sessions pds where pds.user_id = p.user_id and pds.status = 'completed'
            and pds.completed_at >= public.scoring_display_boundary(p.user_id,current_week.today) and pds.completed_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.pillar = 'bond' and a.activity_date = current_week.today
        ), 'bond_present_mode'::text, 3)
      ) as actions(score, available, action, priority)
      where actions.available order by actions.score, actions.priority limit 1
    )
  end as recommended_action,
  baseline.eligible and (
    (current_scores.mind_has_data and previous_scores.mind_has_data)
    or (current_scores.body_has_data and previous_scores.body_has_data)
    or (current_scores.bond_has_data and previous_scores.bond_has_data)
  ) as baseline_available,
  case
    when v5.active then 'daily_health_70_30_95_v5'
    when v4_model.effective_week_start is not null
      and current_week.today >= v4_model.effective_week_start
      then v4_model.model_version
    else 'body_bond_70_30_v3'
  end as score_model_version,
  current_scores.mind_has_data,
  current_scores.body_has_data,
  current_scores.bond_has_data
from public.user_profile p
cross join lateral (select public.scoring_current_date(p.user_id) as today, date_trunc('week',public.scoring_current_date(p.user_id))::date as week_start) current_week
cross join public.daily_health_v5_config candidate
cross join lateral (select coalesce(current_week.today >= candidate.effective_week_start,false) as active) v5
cross join public.daily_health_score_model_config v4_model
cross join public.mind_score_model_config mind_model
cross join public.body_bond_score_model_config body_bond_model
cross join public.activity_score_config score_config
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_rolling_active(
  p.user_id, current_week.today + 1
) current_scores
cross join lateral public.calculate_dad_score_rolling_active(
  p.user_id, current_week.today - 6
) previous_scores
-- Require a completed account-calendar week and both rolling windows under one model.
cross join lateral (
  select public.scoring_date_at_owned(p.user_id, p.created_at) as first_day
) account
cross join lateral (
  select account.first_day <= current_week.week_start - 7
    and current_week.today >= account.first_day + 13
    and case when v5.active then current_week.today >= candidate.effective_week_start + 13
      else (v4_model.effective_week_start is null
      or current_week.today < v4_model.effective_week_start
      or current_week.today >= v4_model.effective_week_start + 13) end
    as eligible
) baseline
) as original
where (select public.current_member_feature_access())
  and ((select auth.uid()) is null or original.user_id = (select auth.uid()));

create or replace view public.dad_score_history_view
  with (security_invoker = true)
as
select * from (
select
  p.user_id,
  weeks.week_start,
  round((scores.mind_score + scores.body_score + scores.bond_score) / 3.0)::integer as total_score,
  scores.mind_score,
  scores.body_score,
  scores.bond_score,
  scores.mind_has_data,
  scores.body_has_data,
  scores.bond_has_data,
  case
    when public.daily_health_scoring_v5_applies(weeks.week_start) then 'daily_health_70_30_95_v5'
    when public.daily_health_scoring_v4_applies(weeks.week_start)
      then 'daily_health_70_30_95_v4'
    when weeks.week_start < activity_config.effective_week_start then 'legacy'
    when weeks.week_start < model_config.effective_week_start then 'change_07_70_30'
    when weeks.week_start < mind_model.effective_week_start then model_config.model_version
    when weeks.week_start < body_bond_model.effective_week_start then mind_model.model_version
    else body_bond_model.model_version
  end as score_model_version
from public.user_profile p
cross join generate_series(0, 7) as offsets(week_offset)
cross join lateral (
  select (date_trunc('week', public.scoring_current_date(p.user_id))::date - (week_offset * 7))::date as week_start
) weeks
cross join public.activity_score_config activity_config
cross join public.mind_score_model_config mind_model
 cross join public.body_bond_score_model_config body_bond_model
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral (
  select s.mind_score,s.body_score,s.bond_score,s.mind_has_data,s.body_has_data,s.bond_has_data
  from public.calculate_dad_score_period_v5(p.user_id,
    least(weeks.week_start + 7, public.scoring_current_date(p.user_id) + 1),
    least(7, public.scoring_current_date(p.user_id) + 1 - weeks.week_start)) s
  where public.daily_health_scoring_v5_applies(weeks.week_start)

  union all

  -- V4 calendar history includes only elapsed account-local dates.
  select v4.*
  from public.calculate_dad_score_period_v4(
    p.user_id,
    weeks.week_start,
    least(
      weeks.week_start + 7,
      public.scoring_current_date(p.user_id) + 1
    )
  ) v4
  where not public.daily_health_scoring_v5_applies(weeks.week_start)
    and public.daily_health_scoring_v4_applies(weeks.week_start)

  union all

  -- Preserve historical legacy scoring exactly.
  select legacy.*
  from public.calculate_dad_score_period_pre_v4(
    p.user_id,
    weeks.week_start,
    weeks.week_start + 7,
    weeks.week_start::timestamptz,
    (weeks.week_start + 7)::timestamptz
  ) legacy
  where not public.daily_health_scoring_v5_applies(weeks.week_start)
    and not public.daily_health_scoring_v4_applies(weeks.week_start)
) scores
) as original
where (select public.current_member_feature_access())
  and ((select auth.uid()) is null or original.user_id = (select auth.uid()));

commit;
