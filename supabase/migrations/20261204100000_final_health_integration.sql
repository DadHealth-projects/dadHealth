-- Dad Health final milestone: health integration
-- Existing scoring model remains unchanged.
begin;

-- ==================================================
-- 1. Manual sleep correction precedence
-- ==================================================

alter table public.sleep_logs
  add column manual_recorded_at timestamptz;

create function public.save_manual_sleep(
  p_user_id uuid,
  p_date date,
  p_hours numeric,
  p_recorded_at timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, public
as $function$
declare
  v_user_id uuid := auth.uid();
  v_written integer;
begin
  if v_user_id is null
    or p_user_id is distinct from v_user_id
  then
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

  if p_date is null
    or not isfinite(p_date)
    or p_hours is null
    or p_hours < 0
    or p_hours > 12
    or p_recorded_at is null
    or not isfinite(p_recorded_at)
    or p_recorded_at > now() + interval '5 minutes'
  then
    raise exception 'Invalid manual sleep entry'
      using errcode = '22023';
  end if;

  insert into public.sleep_logs (
    user_id,
    date,
    hours,
    source,
    manual_recorded_at
  )
  values (
    v_user_id,
    p_date,
    p_hours,
    'manual',
    p_recorded_at
  )
  on conflict (user_id, date)
  do update set
    hours = excluded.hours,
    source = 'manual',
    manual_recorded_at = excluded.manual_recorded_at
  where
    sleep_logs.source <> 'manual'
    or excluded.manual_recorded_at >
      coalesce(
        sleep_logs.manual_recorded_at,
        sleep_logs.created_at,
        '-infinity'::timestamptz
      );

  get diagnostics v_written = row_count;

  return v_written > 0;
end;
$function$;

revoke all on function public.save_manual_sleep(
  uuid, date, numeric, timestamptz
) from public, anon;

grant execute on function public.save_manual_sleep(
  uuid, date, numeric, timestamptz
) to authenticated;


create function public.guard_manual_sleep_correction()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $function$
begin
  if old.source = 'manual'
    and old.manual_recorded_at is not null
    and (
      new.hours is distinct from old.hours
      or new.source is distinct from old.source
      or new.manual_recorded_at
        is distinct from old.manual_recorded_at
      or new.date is distinct from old.date
      or new.user_id is distinct from old.user_id
    )
  then
    if new.source is distinct from 'manual'
      or new.manual_recorded_at is null
      or new.manual_recorded_at <= old.manual_recorded_at
      or new.date is distinct from old.date
      or new.user_id is distinct from old.user_id
    then
      raise exception 'Newer manual sleep correction required'
        using errcode = '22023';
    end if;
  end if;

  return new;
end;
$function$;

create trigger guard_manual_sleep_correction
before update on public.sleep_logs
for each row
execute function public.guard_manual_sleep_correction();

-- ==================================================
-- 2. Manual steps logging and correction precedence
-- ==================================================

alter table public.body_metrics
  add column manual_recorded_at timestamptz;

create function public.save_manual_steps(
  p_user_id uuid,
  p_date date,
  p_steps integer,
  p_recorded_at timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, public
as $function$
declare
  v_user_id uuid := auth.uid();
  v_today date;
  v_written integer;
begin
  if v_user_id is null
    or p_user_id is distinct from v_user_id
  then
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

  if v_today is null
    or p_date is null
    or not isfinite(p_date)
    or p_date > v_today
    or p_date < v_today - 7
    or p_steps is null
    or p_steps < 0
    or p_steps > 100000
    or p_recorded_at is null
    or not isfinite(p_recorded_at)
    or p_recorded_at > now() + interval '5 minutes'
  then
    raise exception 'Invalid manual steps entry'
      using errcode = '22023';
  end if;

  insert into public.body_metrics (
    user_id,
    metric_type,
    value,
    recorded_at,
    source,
    manual_recorded_at
  )
  values (
    v_user_id,
    'steps',
    p_steps,
    p_date::timestamp at time zone 'UTC',
    'manual',
    p_recorded_at
  )
  on conflict (user_id, metric_type, recorded_at)
  do update set
    value = excluded.value,
    source = 'manual',
    manual_recorded_at = excluded.manual_recorded_at
  where
    body_metrics.source <> 'manual'
    or excluded.manual_recorded_at >
      coalesce(
        body_metrics.manual_recorded_at,
        body_metrics.created_at,
        '-infinity'::timestamptz
      );

  get diagnostics v_written = row_count;

  return v_written > 0;
end;
$function$;

revoke all on function public.save_manual_steps(
  uuid, date, integer, timestamptz
) from public, anon;

grant execute on function public.save_manual_steps(
  uuid, date, integer, timestamptz
) to authenticated;


create function public.guard_manual_steps_correction()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $function$
begin
  if new.metric_type = 'steps' then
    if not isfinite(new.recorded_at)
      or (new.recorded_at at time zone 'UTC')::time
        <> time '00:00:00'
    then
      raise exception 'Steps require a daily timestamp'
        using errcode = '22023';
    end if;

    if new.manual_recorded_at is not null then
      if new.source is distinct from 'manual'
        or not isfinite(new.manual_recorded_at)
        or new.value < 0
        or new.value > 100000
        or new.value <> trunc(new.value)
      then
        raise exception 'Invalid manual steps entry'
          using errcode = '22023';
      end if;

      if tg_op = 'INSERT' then
        if new.manual_recorded_at > now() + interval '5 minutes' then
          raise exception 'Invalid manual steps timestamp'
            using errcode = '22023';
        end if;
      elsif new.manual_recorded_at
        is distinct from old.manual_recorded_at
      then
        if new.manual_recorded_at > now() + interval '5 minutes' then
          raise exception 'Invalid manual steps timestamp'
            using errcode = '22023';
        end if;
      end if;
    end if;
  end if;

  if tg_op = 'UPDATE' then
    if old.metric_type = 'steps'
      and old.source = 'manual'
      and old.manual_recorded_at is not null
      and (
        new.value is distinct from old.value
        or new.source is distinct from old.source
        or new.manual_recorded_at
          is distinct from old.manual_recorded_at
        or new.recorded_at is distinct from old.recorded_at
        or new.user_id is distinct from old.user_id
        or new.metric_type is distinct from old.metric_type
      )
    then
      if new.source is distinct from 'manual'
        or new.manual_recorded_at is null
        or new.manual_recorded_at <= old.manual_recorded_at
        or new.recorded_at is distinct from old.recorded_at
        or new.user_id is distinct from old.user_id
        or new.metric_type is distinct from old.metric_type
      then
        raise exception 'Newer manual steps correction required'
          using errcode = '22023';
      end if;
    end if;
  end if;

  return new;
end;
$function$;

create trigger guard_manual_steps_correction
before insert or update on public.body_metrics
for each row
execute function public.guard_manual_steps_correction();

-- ==================================================
-- 3. Shared daily Body movement calculation
-- ==================================================

-- Shared daily movement calculation for the next scoring model.
-- Existing scoring functions remain unchanged.

create function public.calculate_daily_body_movement(
    p_user_id uuid,
    p_date date
)
returns table (
    steps numeric,
    manual_minutes numeric,
    workout_minutes numeric,
    imported_minutes numeric,
    effective_minutes numeric,
    movement_points numeric
)
language sql
stable
security invoker
set search_path = pg_catalog, public
as $function$
    with daily_totals as (
        select
            coalesce((
                select max(bm.value)
                from public.body_metrics bm
                where bm.user_id = p_user_id
                  and bm.metric_type = 'steps'
                  and bm.recorded_at =
                      p_date::timestamp at time zone 'UTC'
            ), 0)::numeric as steps,

            greatest(
                coalesce((
                select sum(a.duration_minutes)
                from public.activity_logs a
                where a.user_id = p_user_id
                  and a.activity_date = p_date
                  and (
                      a.pillar = 'body'
                      or (
                          a.pillar = 'bond'
                          and a.activity_type = 'mini_partners'
                      )
                  )
                ), 0),
                -- Preserve legacy manual exercise records without
                -- stacking them with separately logged activities.
                coalesce((
                    select sum(bm.value)
                    from public.body_metrics bm
                    where bm.user_id = p_user_id
                      and bm.metric_type = 'active_mins'
                      and bm.source = 'manual'
                      and bm.value >= 0
                      and bm.value::text not in (
                          'NaN', 'Infinity', '-Infinity'
                      )
                      and isfinite(bm.recorded_at)
                      and bm.recorded_at <>
                          date_trunc(
                              'day',
                              bm.recorded_at at time zone 'UTC'
                          ) at time zone 'UTC'
                      and public.scoring_date_at(
                          bm.user_id, bm.recorded_at
                      ) = p_date
                ), 0)
            )::numeric as manual_minutes,

            coalesce((
                select sum(w.duration_minutes)
                from public.workout_sessions w
                where w.user_id = p_user_id
                  and public.scoring_date_at(
                      w.user_id, w.performed_at
                  ) = p_date
            ), 0)::numeric as workout_minutes,

            coalesce((
                select max(bm.value)
                from public.body_metrics bm
                where bm.user_id = p_user_id
                  and bm.metric_type = 'active_mins'
                  and bm.recorded_at =
                      p_date::timestamp at time zone 'UTC'
            ), 0)::numeric as imported_minutes
    ),
    effective_totals as (
        select
            d.*,
            greatest(
                0,
                d.manual_minutes,
                d.workout_minutes,
                d.imported_minutes
            ) as effective_minutes
        from daily_totals d
    )
    select
        e.steps,
        e.manual_minutes,
        e.workout_minutes,
        e.imported_minutes,
        e.effective_minutes,
        2.0 * least(
            1.0,
            greatest(
                0,
                e.steps / 10000.0,
                e.effective_minutes / 30.0
            )
        ) as movement_points
    from effective_totals e;
$function$;

revoke all on function
    public.calculate_daily_body_movement(uuid, date)
from public, anon, authenticated;

grant execute on function
    public.calculate_daily_body_movement(uuid, date)
to service_role;

-- ==================================================
-- 4. Provider-safe health import corrections
-- ==================================================

create or replace function public.write_health_daily_totals(
 p_connection_id uuid,p_metrics jsonb,p_sleep jsonb,p_complete boolean default false
) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare connection public.user_integrations; owner_id uuid; metrics_written int; sleep_written int;
 sleep_cleared int; synced_at timestamptz;
begin
 select user_id into owner_id from public.user_integrations where id=p_connection_id;
 if owner_id is null then raise exception 'integration_not_connected' using errcode='42501'; end if;
 if coalesce(auth.role(),'')<>'service_role' and auth.uid() is distinct from owner_id then
   raise exception 'Not authorised' using errcode='42501';
 end if;
 -- Same lock ordering as account privacy: privacy lock before connection lock.
 perform pg_advisory_xact_lock_shared(hashtextextended('account-privacy:'||owner_id::text,0));
 if not public.privacy_current_account_available() and coalesce(auth.role(),'')<>'service_role' then
   raise exception 'Account unavailable' using errcode='42501';
 end if;
 select * into connection from public.user_integrations where id=p_connection_id and user_id=owner_id for update;
 if not found then raise exception 'integration_not_connected' using errcode='42501'; end if;
 if coalesce(auth.role(),'')<>'service_role' and connection.provider not in ('apple_health','health_connect') then
   raise exception 'Not authorised' using errcode='42501';
 end if;
 if jsonb_typeof(p_metrics) is distinct from 'array' or jsonb_typeof(p_sleep) is distinct from 'array'
   or jsonb_array_length(p_metrics)>100 or jsonb_array_length(p_sleep)>40 then
   raise exception 'Invalid health totals' using errcode='22023';
 end if;
 if exists(select 1 from jsonb_to_recordset(p_metrics) as m(metric_type text,value numeric,recorded_at timestamptz)
   where m.metric_type is null or m.metric_type not in ('steps','active_mins','resting_hr')
   or (m.metric_type='resting_hr' and connection.provider in ('apple_health','health_connect'))
   or m.value is null or m.value<0 or m.value::text in ('NaN','Infinity','-Infinity') or m.recorded_at is null)
 or exists(select 1 from jsonb_to_recordset(p_sleep) as s(date date,hours numeric)
   where s.date is null or s.hours is null or s.hours<0 or s.hours>24 or s.hours::text in ('NaN','Infinity','-Infinity')) then
   raise exception 'Invalid health totals' using errcode='22023';
 end if;
 with written as (
  insert into public.body_metrics(user_id,metric_type,value,recorded_at,source)
  select owner_id,m.metric_type,m.value,m.recorded_at,connection.provider
  from jsonb_to_recordset(p_metrics) as m(metric_type text,value numeric,recorded_at timestamptz)
  where not exists(select 1 from public.body_metrics b where b.user_id=owner_id
    and b.metric_type=m.metric_type and b.recorded_at::date=m.recorded_at::date and b.source='manual')
  on conflict(user_id,metric_type,recorded_at) do update set value=excluded.value,source=excluded.source
  where body_metrics.source<>'manual'
     and (
       excluded.metric_type not in ('steps','active_mins')
       or excluded.value > 0
       or body_metrics.source = excluded.source
     )
   returning 1
 ) select count(*) into metrics_written from written;
 with written as (
  insert into public.sleep_logs(user_id,date,hours,source)
  select owner_id,s.date,s.hours,connection.provider
  from jsonb_to_recordset(p_sleep) as s(date date,hours numeric) where s.hours>0
  on conflict(user_id,date) do update set hours=excluded.hours,source=excluded.source
  where sleep_logs.source<>'manual' returning 1
 ) select count(*) into sleep_written from written;
 with cleared as (
  delete from public.sleep_logs b using jsonb_to_recordset(p_sleep) as s(date date,hours numeric)
  where s.hours=0 and b.user_id=owner_id and b.date=s.date and b.source=connection.provider returning 1
 ) select count(*) into sleep_cleared from cleared;
 if p_complete then
  synced_at:=clock_timestamp();
  update public.user_integrations set last_sync_at=synced_at where id=p_connection_id;
 end if;
 return jsonb_build_object('metrics_written',metrics_written,'sleep_written',sleep_written,
   'sleep_cleared',sleep_cleared,'synced_at',synced_at);
end $$;
revoke all on function public.write_health_daily_totals(uuid,jsonb,jsonb,boolean) from public,anon;
grant execute on function public.write_health_daily_totals(uuid,jsonb,jsonb,boolean) to authenticated,service_role;


-- Daily health breakdown for the next scoring model.
-- Does not modify the currently active Dad Score.

create function public.get_daily_health_breakdown()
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
            2.0 * least(
                1.0,
                greatest(
                    0,
                    coalesce(sl.hours, 0)::numeric / 8.0
                )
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



-- Include only the new health correction timestamps.
-- Preserve the existing export extension chain, owner
-- filtering, snapshot semantics and field allowlists.

create or replace function public.account_export_dataset_before_moderation(p_user_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare spec record; rows jsonb; result jsonb:='{}'; projection text; missing text; ordering text;
begin
 for spec in select * from (values
 ('user_profile',array['id','display_name','timezone','goals','pillar_order','onboarding_complete','push_notifications_enabled','parent_type','pronouns','custody_arrangement','custody_pattern','kids_ages','child_age_band','challenge','current_support','dad_years','notification_times','commitment','created_at','updated_at']),
 ('mood_logs',array['id','date','mood_value','mood_scale_version','stress_level','energy_level','connection_level','created_at']),
 ('sleep_logs',array['id','date','hours','quality','source','created_at','manual_recorded_at']),
 ('journal_entries',array['id','content','mood_value','tag','prompt','created_at']),
 ('activity_logs',array['id','pillar','category','activity_type','other_activity_text','duration_minutes','intensity','contact_day','activity_date','logged_at','backdated_at','notes']),
 ('workout_sessions',array['id','exercise_name','duration_minutes','calories','exercises_completed','performed_at','created_at']),
 ('workout_completions',array['id','workout_id','completed_at']),
 ('workouts',array['id','title','duration_mins','equipment','focus','exercises','source']),
 ('body_metrics',array['id','metric_type','value','weight_kg','recorded_at','source','manual_recorded_at']),
 ('bond_logs',array['id','activity_type','quality','minutes','created_at']),
 ('present_dad_sessions',array['id','started_at','ends_at','status','completed_at','completed_duration_seconds']),
 ('present_dad_preferences',array['user_id','intro_seen_at']),
 ('mind_reset_sessions',array['id','activity_date','active_seconds','completed_at']),
 ('meal_plans',array['id','day','name','kcal','source','plan','grocery_list','preferences','adults','created_at']),
 ('mind_plans',array['id','version','copy_status','variant','actions','created_at','started_on']),
 ('mind_plan_completions',array['action_number','completed_on','completed_at','timezone']),
 ('daily_tasks',array['id','title','category','status','date']),
 ('earned_badges',array['badge_id','earned_at']),
 ('user_saved_recipes',array['recipe_id','saved_at']),
 ('user_streaks',array['streak_count','last_activity_date']),
 ('user_streak_freezes',array['week_start','missed_date']),
 ('weekly_report_snapshots',array['reporting_week_start','delivery_at','captured_at','payload']),
 ('scoring_timezone_history',array['timezone','effective_week_start','effective_at']),
 ('milestones',array['id','date','text','tag','created_at']),
 ('dad_day_searches',array['id','budget','radius','child_age','result_count','searched_at']),
 ('likes',array['id','post_id','created_at']),
 ('comment_likes',array['comment_id','created_at']),
 ('saved_posts',array['id','post_id','created_at']),
 ('user_circles',array['circle_id']),
 ('weekly_challenge_participants',array['challenge_id','joined_at','completed_at']),
 ('notification_preferences',array['notification_type','enabled','send_time']),
 ('notification_inbox_events',array['id','type','created_at','read_at']),
 ('subscription_entitlements',array['provider','product_id','plan','status','current_period_end','trial_end','auto_renews']),
 ('subscription_cancellation_feedback',array['request_id','reason','details','submitted_at']),
 ('user_integrations',array['provider','connected_at'])
 ) as catalogue(table_name,fields)
 loop
  select f into missing from unnest(spec.fields) f where not exists
   (select 1 from information_schema.columns c where c.table_schema='public' and c.table_name=spec.table_name and c.column_name=f) limit 1;
  if missing is not null then raise exception 'Export schema mismatch: %.%',spec.table_name,missing using errcode='42703'; end if;
  select string_agg(format('%L,to_jsonb(t)->%L',f,f),',') into projection from unnest(spec.fields) f;
  -- The actual primary key provides unique ordering, even when projected rows
  -- happen to have identical values. Fail closed if the schema lacks a key.
  select string_agg(format('t.%I',a.attname),',' order by k.ordinality) into ordering
   from pg_index i cross join lateral unnest(i.indkey) with ordinality k(attnum,ordinality)
   join pg_attribute a on a.attrelid=i.indrelid and a.attnum=k.attnum
   where i.indrelid=format('public.%I',spec.table_name)::regclass and i.indisprimary;
  if ordering is null then raise exception 'Export primary key missing: %',spec.table_name; end if;
  execute format('select coalesce(jsonb_agg(jsonb_build_object(%s) order by %s),''[]''::jsonb)
   from public.%I t where t.user_id=$1',projection,ordering,spec.table_name)
   into rows using p_user_id;
  result:=result||jsonb_build_object(spec.table_name,rows);
 end loop;
 -- Export only saved personal suggestions. Shared admin catalogue rows are excluded.
 select coalesce(jsonb_agg(jsonb_build_object('id',d.id,'icon',d.icon,'name',d.name,
  'age_range',d.age_range,'budget',d.budget,'duration_minutes',d.duration_minutes,
  'time_of_day',d.time_of_day,'source',d.source,'booking_url',d.booking_url,
  'address',d.address,'requires_booking',d.requires_booking,'description',d.description,'distance_miles',d.distance_miles) order by d.id),'[]')
 into rows from public.dad_dates d where d.user_id=p_user_id and d.source='ai_search';
 result:=result||jsonb_build_object('dad_dates',rows);
 select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'content',p.content,'tag',p.tag,'anonymous',p.anonymous,'created_at',p.created_at) order by p.created_at,p.id),'[]')
 into rows from public.posts p where p.user_id=p_user_id or exists(select 1 from public.anonymous_post_owners a where a.post_id=p.id and a.user_id=p_user_id);
 result:=result||jsonb_build_object('posts',rows);
 select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'postId',c.post_id,'content',c.content,'createdAt',c.created_at) order by c.created_at,c.id),'[]')
 into rows from public.comments c where c.user_id=p_user_id;
 result:=result||jsonb_build_object('comments',rows);
 -- Shared-calendar notes can belong to the other parent: deliberately excluded.
 select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'role',case when s.user_id=p_user_id then 'owner' else 'invited_parent' end) order by s.id),'[]')
 into rows from public.co_parenting_schedules s where s.user_id=p_user_id or s.co_parent_user_id=p_user_id;
 result:=result||jsonb_build_object('sharedCalendars',rows);
 select coalesce(jsonb_agg(jsonb_build_object('bucket',o.bucket_id,'path',o.name,'createdAt',o.created_at) order by o.bucket_id,o.name,o.id),'[]')
 into rows from storage.objects o where o.owner_id=p_user_id::text
 or (o.bucket_id in ('profile-photos','milestone-photos') and split_part(o.name,'/',1)=p_user_id::text);
 return jsonb_build_object('formatVersion',1,'generatedAt',statement_timestamp(),
 'fieldExplanations',jsonb_build_object('null','No saved value','scores','Saved reports are immutable snapshots; no current scores are recalculated.',
 'photos','Manifest only; image files are not included.','drafts','Unsynced device-only drafts are not included.',
 'sharedCalendars','Only your association is included; shared notes and the other parent''s private information are excluded.'),
 'sections',result||jsonb_build_object('photoManifest',rows));
end $$;

revoke all on function
    public.account_export_dataset_before_moderation(uuid)
from public, anon, authenticated, service_role;

revoke execute on function
    public.guard_manual_sleep_correction(),
    public.guard_manual_steps_correction()
from public, anon, authenticated, service_role;

commit;
