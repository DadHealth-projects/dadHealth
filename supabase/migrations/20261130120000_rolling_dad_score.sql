begin;

-- Ongoing scoring uses seven account-local calendar days.
-- Existing historical weekly calculations remain unchanged.

create or replace function public.calculate_dad_score_rolling(
    p_user_id uuid,
    p_end_date date
)
returns table (
    mind_score numeric,
    body_score numeric,
    bond_score numeric,
    mind_has_data boolean,
    body_has_data boolean,
    bond_has_data boolean
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
    start_day date := p_end_date - 7;
    manual record;
    prior record;
    mind_days integer;
    body_days integer;
    bond_days integer;
    mind_activity numeric;
begin
    if auth.role() is distinct from 'service_role'
       and auth.uid() is distinct from p_user_id then
        raise exception using
            errcode = '42501',
            message = 'score_user_mismatch';
    end if;

    if p_user_id is null
       or p_end_date is null
       or not isfinite(p_end_date) then
        raise exception using
            errcode = '22023',
            message = 'invalid_scoring_period';
    end if;

    select * into manual
    from public.calculate_manual_activity_period(
        p_user_id, start_day, p_end_date
    );

    select * into prior
    from public.calculate_dad_score_nonmanual_period_v2(
        p_user_id,
        start_day,
        p_end_date,
        public.scoring_display_boundary(p_user_id, start_day),
        public.scoring_display_boundary(p_user_id, p_end_date)
    );

    select
        count(distinct date) filter (
            where mood_value is not null
        ),
        count(distinct date) filter (
            where energy_level is not null
        ),
        count(distinct date) filter (
            where connection_level is not null
        )
    into mind_days, body_days, bond_days
    from public.mood_logs
    where user_id = p_user_id
      and date >= start_day
      and date < p_end_date;

    mind_activity :=
        public.calculate_mind_activity_points_v2(
            p_user_id, start_day, p_end_date
        );

    mind_score :=
        least(mind_days, 7) * 10
        + least(1, coalesce(mind_activity, 0) / 28.0) * 30;

    body_score :=
        least(body_days, 7) * 10
        + least(
            1,
            greatest(0, coalesce(manual.body_manual_points, 0)) / 28.0
            + least(100, greatest(0, coalesce(prior.body_score, 0))) / 100.0
        ) * 30;

    bond_score :=
        least(bond_days, 7) * 10
        + least(
            1,
            greatest(0, coalesce(manual.bond_manual_points, 0)) / 28.0
            + least(100, greatest(0, coalesce(prior.bond_score, 0))) / 100.0
        ) * 30;

    mind_has_data :=
        mind_days > 0 or coalesce(mind_activity, 0) > 0;

    body_has_data :=
        body_days > 0
        or coalesce(manual.body_manual_has_data, false)
        or coalesce(prior.body_has_data, false);

    bond_has_data :=
        bond_days > 0
        or coalesce(manual.bond_manual_has_data, false)
        or coalesce(prior.bond_has_data, false);

    return next;
end;
$$;

revoke all on function
    public.calculate_dad_score_rolling(uuid,date)
    from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_rolling(uuid,date)
    to authenticated, service_role;

-- Current scores use rolling periods.
create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when previous_scores.mind_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13) then previous_scores.mind_score end as previous_mind_score,
  case when previous_scores.body_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13) then previous_scores.body_score end as previous_body_score,
  case when previous_scores.bond_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13) then previous_scores.bond_score end as previous_bond_score,
  case when previous_scores.mind_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13)
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when previous_scores.body_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13)
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when previous_scores.bond_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13)
    then current_scores.bond_score - previous_scores.bond_score end as bond_week_change,
  round((current_scores.mind_score + current_scores.body_score + current_scores.bond_score) / 3.0)::integer as total_score,
  case
    when current_scores.mind_score <= current_scores.body_score and current_scores.mind_score <= current_scores.bond_score then 'mind'
    when current_scores.body_score <= current_scores.bond_score then 'body'
    else 'bond'
  end as weakest_pillar,
  case
    when not exists (select 1 from public.mood_logs m where m.user_id = p.user_id and m.date = current_week.today) then 'checkin'::text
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
        (current_scores.bond_score, not exists (
          select 1 from public.journal_entries j where j.user_id = p.user_id
            and j.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and j.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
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
  (
    current_week.today >=
    public.scoring_date_at(p.user_id, p.created_at) + 7
  ) as baseline_available
from public.user_profile p
cross join lateral (select public.scoring_current_date(p.user_id) as today, date_trunc('week',public.scoring_current_date(p.user_id))::date as week_start) current_week
cross join public.mind_score_model_config mind_model
 cross join public.body_bond_score_model_config body_bond_model
cross join public.activity_score_config score_config
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_rolling(
  p.user_id, current_week.today + 1
) current_scores
cross join lateral public.calculate_dad_score_rolling(
  p.user_id, current_week.today - 6
) previous_scores;

grant select on public.dad_score_view to authenticated;


commit;
