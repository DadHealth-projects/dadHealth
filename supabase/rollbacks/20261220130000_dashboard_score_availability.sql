-- Restore previous score behaviour without dropping view columns.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
begin
  if current_setting('dadhealth.score_rollback_approved', true)
     is distinct from 'yes' then
    raise exception 'Score rollback requires explicit approval';
  end if;
end $$;

create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when (
    v4_model.effective_week_start is null
    or current_week.today < v4_model.effective_week_start
    or current_week.today >= v4_model.effective_week_start + 13
  ) and previous_scores.mind_has_data and (current_week.today >= public.scoring_date_at_owned(p.user_id, p.created_at) + 13) then previous_scores.mind_score end as previous_mind_score,
  case when (
    v4_model.effective_week_start is null
    or current_week.today < v4_model.effective_week_start
    or current_week.today >= v4_model.effective_week_start + 13
  ) and previous_scores.body_has_data and (current_week.today >= public.scoring_date_at_owned(p.user_id, p.created_at) + 13) then previous_scores.body_score end as previous_body_score,
  case when (
    v4_model.effective_week_start is null
    or current_week.today < v4_model.effective_week_start
    or current_week.today >= v4_model.effective_week_start + 13
  ) and previous_scores.bond_has_data and (current_week.today >= public.scoring_date_at_owned(p.user_id, p.created_at) + 13) then previous_scores.bond_score end as previous_bond_score,
  case when (
    v4_model.effective_week_start is null
    or current_week.today < v4_model.effective_week_start
    or current_week.today >= v4_model.effective_week_start + 13
  ) and previous_scores.mind_has_data and (current_week.today >= public.scoring_date_at_owned(p.user_id, p.created_at) + 13)
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when (
    v4_model.effective_week_start is null
    or current_week.today < v4_model.effective_week_start
    or current_week.today >= v4_model.effective_week_start + 13
  ) and previous_scores.body_has_data and (current_week.today >= public.scoring_date_at_owned(p.user_id, p.created_at) + 13)
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when (
    v4_model.effective_week_start is null
    or current_week.today < v4_model.effective_week_start
    or current_week.today >= v4_model.effective_week_start + 13
  ) and previous_scores.bond_has_data and (current_week.today >= public.scoring_date_at_owned(p.user_id, p.created_at) + 13)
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
    public.scoring_date_at_owned(p.user_id, p.created_at) + 7
  ) as baseline_available,
  case
    when v4_model.effective_week_start is not null
      and current_week.today >= v4_model.effective_week_start
      then v4_model.model_version
    else 'body_bond_70_30_v3'
  end as score_model_version,
  null::boolean as mind_has_data,
  null::boolean as body_has_data,
  null::boolean as bond_has_data
from public.user_profile p
cross join lateral (select public.scoring_current_date(p.user_id) as today, date_trunc('week',public.scoring_current_date(p.user_id))::date as week_start) current_week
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
) previous_scores;

commit;
