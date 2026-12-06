begin;

set local lock_timeout = '5s';

-- 1. V4 scoring engine and daily health calculations

-- Version 4: daily health scoring and 95-point scale.
-- Existing live and historical models remain active.

-- Shared daily sleep contribution.
create function public.calculate_daily_sleep_points(
    p_hours numeric
)
returns numeric
language sql
immutable
set search_path = pg_catalog, public
as $$
    select case
        when p_hours is null
          or p_hours::text in (
              'NaN', 'Infinity', '-Infinity'
          )
          or p_hours < 0
          or p_hours > 24
        then 0::numeric
        else 2.0 * least(1.0, p_hours / 8.0)
    end;
$$;

revoke all on function
    public.calculate_daily_sleep_points(numeric)
from public, anon, authenticated;

grant execute on function
    public.calculate_daily_sleep_points(numeric)
to service_role;

create or replace function public.calculate_dad_score_period_v4(
    p_user_id uuid,
    p_start_date date,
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
    start_day date := p_start_date;
    manual record;
    prior record;
    mind_days integer;
    body_days integer;
    bond_days integer;
    mind_activity numeric;
    body_activity numeric;
    body_health_has_data boolean;
begin
    if auth.role() is distinct from 'service_role'
       and auth.uid() is distinct from p_user_id then
        raise exception using
            errcode = '42501',
            message = 'score_user_mismatch';
    end if;

    if p_user_id is null
       or p_start_date is null
       or not isfinite(p_start_date)
       or p_end_date is null
       or not isfinite(p_end_date)
       or p_end_date - p_start_date not between 1 and 7 then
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

    select
        coalesce(sum(
            m.movement_points
            + public.calculate_daily_sleep_points(sl.hours)
        ), 0),
        coalesce(bool_or(
            m.movement_points > 0
            or sl.hours is not null
            or exists (
                select 1
                from public.body_metrics bm
                where bm.user_id = p_user_id
                  and bm.metric_type in ('steps', 'active_mins')
                  and bm.recorded_at =
                      d.day::timestamp at time zone 'UTC'
                  and bm.value >= 0
                  and bm.value::text not in (
                      'NaN', 'Infinity', '-Infinity'
                  )
            )
        ), false)
    into body_activity, body_health_has_data
    from (
        select start_day + n as day
        from generate_series(0, p_end_date - start_day - 1) as n
    ) d
    cross join lateral
        public.calculate_daily_body_movement(
            p_user_id, d.day
        ) m
    left join public.sleep_logs sl
        on sl.user_id = p_user_id
        and sl.date = d.day
        and sl.hours between 0 and 24
        and sl.hours::text not in (
            'NaN', 'Infinity', '-Infinity'
        );

    body_score :=
        least(body_days, 7) * 10
        + least(1, body_activity / 28.0) * 30;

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
        or body_health_has_data;

    bond_has_data :=
        bond_days > 0
        or coalesce(manual.bond_manual_has_data, false)
        or coalesce(prior.bond_has_data, false);

    -- Scale calculated scores, rather than clipping at 95.
    mind_score := mind_score * 0.95;
    body_score := body_score * 0.95;
    bond_score := bond_score * 0.95;

    return next;
end;
$$;

revoke all on function
    public.calculate_dad_score_period_v4(uuid,date,date)
    from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_period_v4(uuid,date,date)
    to service_role;


-- Preserve the existing rolling seven-day scoring contract.
create or replace function public.calculate_dad_score_rolling_v4(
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
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
    select *
    from public.calculate_dad_score_period_v4(
        p_user_id,
        p_end_date - 7,
        p_end_date
    );
$$;

revoke all on function
    public.calculate_dad_score_rolling_v4(uuid,date)
    from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_rolling_v4(uuid,date)
    to service_role;

create or replace function public.get_daily_health_breakdown()
returns table (
    activity_date date,
    steps numeric,
    steps_source text,
    sleep_hours numeric,
    sleep_source text,
    imported_minutes numeric,
    imported_source text,
    manual_minutes numeric,
    workout_minutes numeric,
    effective_minutes numeric,
    movement_points numeric,
    sleep_points numeric,
    activity_points numeric
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
    v_user_id uuid := auth.uid();
    v_today date;
begin
    if v_user_id is null then
        raise exception 'Not authorised'
            using errcode = '42501';
    end if;

    perform pg_advisory_xact_lock_shared(
        hashtextextended(
            'account-privacy:' || v_user_id::text, 0
        )
    );

    if not public.privacy_current_account_available() then
        raise exception 'Account unavailable'
            using errcode = '42501';
    end if;

    v_today := public.scoring_current_date(v_user_id);

    if v_today is null or not isfinite(v_today) then
        raise exception 'Account calendar unavailable'
            using errcode = '22023';
    end if;

    return query
    select
        d.day,
        st.value::numeric,
        st.source::text,
        sl.hours::numeric,
        sl.source::text,
        im.value::numeric,
        im.source::text,
        m.manual_minutes,
        m.workout_minutes,
        m.effective_minutes,
        m.movement_points,
        sp.points,
        m.movement_points + sp.points
    from (
        select v_today - n as day
        from generate_series(0, 6) as n
    ) d

    cross join lateral
        public.calculate_daily_body_movement(
            v_user_id, d.day
        ) m

    left join public.body_metrics st
        on st.user_id = v_user_id
        and st.metric_type = 'steps'
        and st.recorded_at =
            d.day::timestamp at time zone 'UTC'

    left join public.body_metrics im
        on im.user_id = v_user_id
        and im.metric_type = 'active_mins'
        and im.recorded_at =
            d.day::timestamp at time zone 'UTC'

    -- Ignore invalid legacy sleep values without modifying
    -- the original records or breaking the seven-day response.
    left join public.sleep_logs sl
        on sl.user_id = v_user_id
        and sl.date = d.day
        and sl.hours between 0 and 24
        and sl.hours::text not in (
            'NaN', 'Infinity', '-Infinity'
        )

    cross join lateral (
        select
            public.calculate_daily_sleep_points(
                sl.hours
            ) as points
    ) sp

    order by d.day desc;
end;
$function$;

revoke all on function
    public.get_daily_health_breakdown()
from public, anon, authenticated;

grant execute on function
    public.get_daily_health_breakdown()
to authenticated;

-- 2. Model activation and live scoring

-- Independent V4 configuration.
-- NULL means the new model is not yet active.

create table public.daily_health_score_model_config (
    model_version text primary key
        check (model_version = 'daily_health_70_30_95_v4'),

    effective_week_start date
        check (extract(isodow from effective_week_start) = 1),

    activity_target numeric not null default 28
        check (activity_target = 28),

    score_scale numeric not null default 0.95
        check (score_scale = 0.95)
);

insert into public.daily_health_score_model_config (
    model_version,
    effective_week_start
)
values (
    'daily_health_70_30_95_v4',
    null
);

alter table public.daily_health_score_model_config
    enable row level security;

revoke all on public.daily_health_score_model_config
    from public, anon, authenticated;

grant select on public.daily_health_score_model_config
    to authenticated;

grant select, update on public.daily_health_score_model_config
    to service_role;

create policy daily_health_score_model_read
    on public.daily_health_score_model_config
    for select to authenticated
    using (true);


create function public.calculate_dad_score_rolling_active(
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
    effective date;
begin
    if p_user_id is null
       or p_end_date is null
       or not isfinite(p_end_date) then
        raise exception 'Invalid scoring period'
            using errcode = '22023';
    end if;

    if auth.role() is distinct from 'service_role' then
        if auth.uid() is distinct from p_user_id then
            raise exception 'Not authorised'
                using errcode = '42501';
        end if;

        if not public.privacy_current_account_available() then
            raise exception 'Account unavailable'
                using errcode = '42501';
        end if;
    end if;

    select effective_week_start into strict effective
    from public.daily_health_score_model_config
    where model_version = 'daily_health_70_30_95_v4';

    if effective is not null
       and p_end_date - 1 >= effective then
        return query
        select *
        from public.calculate_dad_score_rolling_v4(
            p_user_id, p_end_date
        );
    else
        return query
        select *
        from public.calculate_dad_score_rolling(
            p_user_id, p_end_date
        );
    end if;
end;
$$;

revoke all on function
    public.calculate_dad_score_rolling_active(uuid,date)
from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_rolling_active(uuid,date)
to authenticated, service_role;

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
  end as score_model_version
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

grant select on public.dad_score_view to authenticated;

revoke select on public.dad_score_view
from public, anon;

grant select on public.dad_score_view
to authenticated, service_role;

-- 3. Historical scoring and weekly reports

set local lock_timeout = '5s';

-- Preserve the existing historical calculation exactly.
-- Copy rather than rename, retaining existing dependencies.

do $$
declare
    definition text;
begin
    definition := pg_get_functiondef(
        'public.calculate_dad_score_period(uuid,date,date,timestamptz,timestamptz)'::regprocedure
    );

    if position(
        'FUNCTION public.calculate_dad_score_period('
        in definition
    ) = 0 then
        raise exception 'Unexpected historical scoring definition';
    end if;

    execute replace(
        definition,
        'FUNCTION public.calculate_dad_score_period(',
        'FUNCTION public.calculate_dad_score_period_pre_v4('
    );
end $$;

revoke all on function
    public.calculate_dad_score_period_pre_v4(
        uuid,date,date,timestamptz,timestamptz
    )
from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_period_pre_v4(
        uuid,date,date,timestamptz,timestamptz
    )
to service_role;

-- Select the historical model by calendar period.

create or replace function public.calculate_dad_score_period(
    p_user_id uuid,
    p_start_date date,
    p_end_date date,
    p_start_time timestamptz,
    p_end_time timestamptz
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
    effective date;
begin
    if auth.role() is distinct from 'service_role' then
        if auth.uid() is distinct from p_user_id then
            raise exception 'Not authorised'
                using errcode = '42501';
        end if;

        if not public.privacy_current_account_available() then
            raise exception 'Account unavailable'
                using errcode = '42501';
        end if;
    end if;

    select effective_week_start into strict effective
    from public.daily_health_score_model_config
    where model_version = 'daily_health_70_30_95_v4';

    if effective is not null
       and p_start_date >= effective then

        if p_end_date is null
           or p_end_date - p_start_date <> 7 then
            raise exception 'Invalid V4 scoring period'
                using errcode = '22023';
        end if;

        return query
        select *
        from public.calculate_dad_score_rolling_v4(
            p_user_id, p_end_date
        );
    else
        return query
        select *
        from public.calculate_dad_score_period_pre_v4(
            p_user_id,
            p_start_date,
            p_end_date,
            p_start_time,
            p_end_time
        );
    end if;
end;
$$;

-- Central model identification for calendar weeks.

create function public.daily_health_scoring_v4_applies(
    p_week date
)
returns boolean
language sql
stable
set search_path = pg_catalog, public
as $$
    select coalesce(
        p_week >= effective_week_start,
        false
    )
    from public.daily_health_score_model_config
    where model_version = 'daily_health_70_30_95_v4';
$$;

revoke all on function
    public.daily_health_scoring_v4_applies(date)
from public, anon, authenticated;

grant execute on function
    public.daily_health_scoring_v4_applies(date)
to authenticated, service_role;

-- Preserve the existing report observation and release logic.
-- Add V4 configuration only to V4 report periods.
-- Legacy report model identities must remain unchanged.

do $$
declare
    definition text;
    updated text;
    anchor text := $old$'bodyBond',to_jsonb(body_model),'legacy',to_jsonb(legacy_model))$old$;
begin
    definition := pg_get_functiondef(
        'public.validate_weekly_report_observation(uuid,date,timestamptz)'::regprocedure
    );

    if (
        length(definition)
        - length(replace(definition, anchor, ''))
    ) / length(anchor) <> 1 then
        raise exception 'Unexpected report configuration definition';
    end if;

    updated := replace(
        definition,
        anchor,
        $new$'bodyBond',to_jsonb(body_model),'legacy',to_jsonb(legacy_model))
        || case
            when public.daily_health_scoring_v4_applies(p_week)
            then jsonb_build_object(
                'dailyHealth',
                (
                    select to_jsonb(c)
                    from public.daily_health_score_model_config c
                    where c.model_version = 'daily_health_70_30_95_v4'
                )
            )
            else '{}'::jsonb
        end$new$
    );

    execute updated;
end $$;

-- The candidate already compares complete model identities.
-- Prefix V4 reports explicitly while retaining the legacy
-- identity for all earlier report periods.

do $$
declare
    definition text;
    updated text;
    anchor text := $old$else 'body_bond_70_30_v3'$old$;
begin
    definition := pg_get_functiondef(
        'public.build_weekly_report_candidate(uuid,date,timestamptz)'::regprocedure
    );

    if (
        length(definition)
        - length(replace(definition, anchor, ''))
    ) / length(anchor) <> 1 then
        raise exception 'Unexpected report model identity';
    end if;

    updated := replace(
        definition,
        anchor,
        $new$when public.daily_health_scoring_v4_applies(wk)
            then 'daily_health_70_30_95_v4'
        else 'body_bond_70_30_v3'$new$
    );

    execute updated;
end $$;


-- 4. Historical trend labels and activation protection.

-- Preserve the existing historical view definition.
-- Change only the model identification expression.

create or replace view public.dad_score_history_view
  with (security_invoker = true)
as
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
  where public.daily_health_scoring_v4_applies(weeks.week_start)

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
  where not public.daily_health_scoring_v4_applies(weeks.week_start)
) scores;

revoke all on public.dad_score_history_view
from public, anon, authenticated;

grant select on public.dad_score_history_view
to service_role;

-- Prevent retroactive activation and historical model changes.

create function public.guard_daily_health_model_activation()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
    if tg_op = 'DELETE' then
        raise exception 'Scoring model cannot be deleted'
            using errcode = '23514';
    end if;

    if new is not distinct from old then
        return new;
    end if;

    if old.effective_week_start is not null
       and (
           old.effective_week_start::timestamp
           at time zone 'UTC'
       ) <= now() + interval '14 hours'
    then
        raise exception 'Scoring activation is immutable'
            using errcode = '23514';
    end if;

    if new.model_version is distinct from old.model_version
       or new.activity_target is distinct from old.activity_target
       or new.score_scale is distinct from old.score_scale
    then
        raise exception 'Scoring model parameters are immutable'
            using errcode = '23514';
    end if;

    if new.effective_week_start is null
       or new.effective_week_start < (
           select effective_week_start
           from public.mind_score_model_config
           where model_version = 'mind_70_30_v2'
       )
       or new.effective_week_start < (
           select effective_week_start
           from public.body_bond_score_model_config
           where model_version = 'body_bond_70_30_v3'
       )
       or new.effective_week_start <
          (
            date_trunc(
                'week',
                now() at time zone 'UTC'
            )::date + 7
          )
       or (
           new.effective_week_start::timestamp
           at time zone 'UTC'
       ) <= now() + interval '14 hours'
    then
        raise exception 'Activation must be a future Monday'
            using errcode = '23514';
    end if;

    return new;
end;
$$;

create trigger guard_daily_health_model_activation
before update or delete
on public.daily_health_score_model_config
for each row
execute function public.guard_daily_health_model_activation();

revoke all on function
    public.guard_daily_health_model_activation()
from public, anon, authenticated, service_role;



-- 5. Report cutoff and legacy access protection.

-- Keep the original rolling calculation internal.
-- Authenticated callers use the protected active wrapper.

revoke all on function
    public.calculate_dad_score_rolling(uuid,date)
from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_rolling(uuid,date)
to service_role;

-- Preserve the existing report observation checks.
-- V4 health metrics use canonical UTC dates, rather than
-- measurement timestamps in the account timezone.

do $$
declare
    definition text;
    anchor text := $old$union all select recorded_at from public.body_metrics where user_id=p_user_id and metric_type in ('steps','active_mins')$old$;
    date_anchor text := $old$select date as day from public.mood_logs where user_id=p_user_id$old$;
begin
    definition := pg_get_functiondef(
        'public.validate_weekly_report_observation(uuid,date,timestamptz)'::regprocedure
    );

    if (
        length(definition)
        - length(replace(definition, anchor, ''))
    ) / length(anchor) <> 1 then
        raise exception 'Unexpected report health timestamp definition';
    end if;

    definition := replace(
        definition,
        anchor,
        $new$union all select recorded_at
        from public.body_metrics
        where user_id=p_user_id
          and metric_type in ('steps','active_mins')
          and not (
              public.daily_health_scoring_v4_applies(p_week)
              and recorded_at = (
                  date_trunc('day', recorded_at at time zone 'UTC')
                  at time zone 'UTC'
              )
          )$new$
    );

    if (
        length(definition)
        - length(replace(definition, date_anchor, ''))
    ) / length(date_anchor) <> 1 then
        raise exception 'Unexpected report health date definition';
    end if;

    definition := replace(
        definition,
        date_anchor,
        $new$select date as day from public.mood_logs where user_id=p_user_id
        union all
        select (recorded_at at time zone 'UTC')::date
        from public.body_metrics
        where user_id=p_user_id
          and metric_type in ('steps','active_mins')
          and public.daily_health_scoring_v4_applies(p_week)
          and recorded_at = (
              date_trunc('day', recorded_at at time zone 'UTC')
              at time zone 'UTC'
          )$new$
    );

    execute definition;
end $$;



-- 6. Model-aware daily health breakdown.
-- Preserve the original RPC for existing mobile builds.

create function public.get_daily_health_breakdown_v2()
returns table (
    activity_date date,
    steps numeric,
    steps_source text,
    sleep_hours numeric,
    sleep_source text,
    imported_minutes numeric,
    imported_source text,
    manual_minutes numeric,
    workout_minutes numeric,
    effective_minutes numeric,
    movement_points numeric,
    sleep_points numeric,
    activity_points numeric,
    score_model_version text
)
language sql
security invoker
set search_path = pg_catalog, public
as $function$
    select
        breakdown.*,
        case
            when config.effective_week_start is not null
                and public.scoring_current_date(auth.uid())
                    >= config.effective_week_start
            then config.model_version
            else 'body_bond_70_30_v3'
        end
    from public.get_daily_health_breakdown() breakdown
    cross join public.daily_health_score_model_config config
    order by breakdown.activity_date desc;
$function$;

revoke all on function
    public.get_daily_health_breakdown_v2()
from public, anon, authenticated;

grant execute on function
    public.get_daily_health_breakdown_v2()
to authenticated;


commit;
