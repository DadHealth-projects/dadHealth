-- Evaluation only. No changes to live selectors, configuration, history or reports.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create function public.calculate_dad_score_rolling_v5(p_user_id uuid, p_end_date date)
returns table (
  mind_score numeric, body_score numeric, bond_score numeric,
  mind_has_data boolean, body_has_data boolean, bond_has_data boolean,
  total_score integer, weakest_pillar text, score_model_version text
)
language plpgsql stable security invoker
set search_path = pg_catalog, public
as $$
begin
  if p_user_id is null or p_end_date is null or not isfinite(p_end_date) then
    raise exception 'Invalid scoring period' using errcode = '22023';
  end if;

  return query
  with days as (
    select p_end_date - n as day from generate_series(1,7) n
  ), daily as (
    select d.day, c.mood_value is not null as mood, c.energy_level is not null as energy,
      c.connection_level is not null as connection,
      -- Existing daily manual winners retain their qualifying rules. One journal
      -- earns half a day, even when several entries are saved on the same date.
      least(4, greatest(a.mind_manual_points, case when exists (
        select 1 from public.mind_reset_sessions r
        where r.user_id = p_user_id and r.activity_date = d.day
      ) then 4 else 0 end, case when exists (
        select 1 from public.journal_entries j where j.user_id = p_user_id
          and coalesce(j.scoring_date, public.scoring_date_at(p_user_id, j.created_at)) = d.day
      ) then 2 else 0 end)) as mind_activity,
      -- V4 reconciles manual, session and wearable minutes before comparing steps.
      m.movement_points + public.calculate_daily_sleep_points(s.hours) as body_activity,
      s.hours is not null or m.movement_points > 0 or exists (
        select 1 from public.body_metrics bm where bm.user_id = p_user_id
          and bm.metric_type in ('steps','active_mins')
          and bm.recorded_at = d.day::timestamp at time zone 'UTC'
          and bm.value >= 0 and bm.value::text not in ('NaN','Infinity')
      ) as measured_body,
      -- A completed session and a manual log of the same contact cannot stack.
      -- Remote contact qualifies through the same manual rules as in-person time.
      least(4, greatest(a.bond_manual_points, case when exists (
        select 1 from public.present_dad_sessions ps where ps.user_id = p_user_id
          and ps.status = 'completed' and ps.completed_at >= boundary.day_start
          and ps.completed_at < boundary.day_end
      ) or exists (
        select 1 from public.bond_logs bl where bl.user_id = p_user_id and bl.quality between 1 and 5
          and bl.created_at >= boundary.day_start and bl.created_at < boundary.day_end
      ) then 4 else 0 end)) as bond_activity
    from days d
    cross join lateral public.calculate_manual_activity_period(p_user_id,d.day,d.day+1) a
    cross join lateral public.calculate_daily_body_movement(p_user_id,d.day) m
    cross join lateral (select public.scoring_display_boundary(p_user_id,d.day) as day_start,
      public.scoring_display_boundary(p_user_id,d.day+1) as day_end) boundary
    left join public.mood_logs c on c.user_id = p_user_id and c.date = d.day
    left join public.sleep_logs s on s.user_id = p_user_id and s.date = d.day and s.hours between 0 and 24
  ), scores as (
    select
      case when bool_or(mood or mind_activity > 0)
        then (10 * count(*) filter (where mood) + 30 * sum(mind_activity) / 28.0) * 0.95 end as mind,
      case when bool_or(energy or measured_body)
        then (10 * count(*) filter (where energy) + 30 * sum(body_activity) / 28.0) * 0.95 end as body,
      case when bool_or(connection or bond_activity > 0)
        then (10 * count(*) filter (where connection) + 30 * sum(bond_activity) / 28.0) * 0.95 end as bond
    from daily
  )
  select mind, body, bond, mind is not null, body is not null, bond is not null,
    round((mind + body + bond) / 3.0)::integer,
    case when mind is null or body is null or bond is null then null
      when mind <= body and mind <= bond then 'mind'
      when body <= bond then 'body' else 'bond' end,
    'daily_health_70_30_95_v5'::text
  from scores;
end;
$$;

revoke all on function public.calculate_dad_score_rolling_v5(uuid,date) from public, anon, authenticated;
grant execute on function public.calculate_dad_score_rolling_v5(uuid,date) to service_role;
commit;
