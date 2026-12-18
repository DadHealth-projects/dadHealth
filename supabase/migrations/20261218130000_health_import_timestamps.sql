-- H04: Independent native health import timestamps.
-- Preserve existing scoring, permissions and RPC contracts.

begin;

alter table public.user_integrations
    add column steps_synced_at timestamptz,
    add column sleep_synced_at timestamptz,
    add column workouts_synced_at timestamptz;

create or replace function public.write_health_daily_totals(
 p_connection_id uuid,p_metrics jsonb,p_sleep jsonb,p_complete boolean default false
) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare connection public.user_integrations; owner_id uuid; metrics_written int; sleep_written int;
 sleep_cleared int; synced_at timestamptz;
 steps_written int;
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
   returning metric_type
 ) select count(*),
          count(*) filter (where metric_type = 'steps')
   into metrics_written, steps_written
   from written;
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
 -- Record successful native imports independently.
 if connection.provider in ('apple_health','health_connect')
    and (steps_written > 0 or sleep_written > 0 or sleep_cleared > 0) then
   update public.user_integrations
   set steps_synced_at = case
         when steps_written > 0 then clock_timestamp()
         else steps_synced_at
       end,
       sleep_synced_at = case
         when sleep_written > 0 or sleep_cleared > 0
           then clock_timestamp()
         else sleep_synced_at
       end
   where id = p_connection_id;
 end if;

 if p_complete then
  synced_at:=clock_timestamp();
  update public.user_integrations set last_sync_at=synced_at where id=p_connection_id;
 end if;
 return jsonb_build_object('metrics_written',metrics_written,'sleep_written',sleep_written,
   'sleep_cleared',sleep_cleared,'synced_at',synced_at);
end $$;

create or replace function public.sync_imported_workouts(
    p_provider text,
    p_connection_id uuid,
    p_workouts jsonb
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := auth.uid();
    written_count integer;
begin
    if owner_id is null
       or p_provider is null
       or p_provider not in ('apple_health', 'health_connect') then
        raise exception 'Not authorised' using errcode = '42501';
    end if;

    -- Preserve existing account privacy lock ordering.
    perform pg_advisory_xact_lock_shared(
        hashtextextended('account-privacy:' || owner_id::text, 0)
    );

    if public.privacy_current_account_available() is distinct from true then
        raise exception 'Account unavailable' using errcode = '42501';
    end if;

    perform 1
    from public.user_integrations
    where id = p_connection_id
      and user_id = owner_id
      and provider = p_provider
    for update;

    if not found then
        raise exception 'integration_not_connected'
            using errcode = '42501';
    end if;

    if jsonb_typeof(p_workouts) is distinct from 'array' then
        raise exception 'Invalid workouts' using errcode = '22023';
    end if;

    if jsonb_array_length(p_workouts) > 1000 then
        raise exception 'Too many workouts' using errcode = '22023';
    end if;

    if exists (
        select 1
        from jsonb_to_recordset(p_workouts) as w(
            native_record_id text,
            activity_type text,
            started_at timestamptz,
            ended_at timestamptz,
            duration_seconds integer
        )
        where w.native_record_id is null
           or length(btrim(w.native_record_id)) not between 1 and 255
           or length(w.native_record_id) > 255
           or w.activity_type is null
           or length(btrim(w.activity_type)) not between 1 and 100
           or length(w.activity_type) > 100
           or w.started_at is null
           or w.ended_at is null
           or not isfinite(w.started_at)
           or not isfinite(w.ended_at)
           or w.ended_at <= w.started_at
           or w.ended_at > statement_timestamp() + interval '5 minutes'
           or w.duration_seconds is null
           or w.duration_seconds <= 0
           or w.duration_seconds >
               ceil(extract(epoch from w.ended_at - w.started_at))
    ) then
        raise exception 'Invalid workout record'
            using errcode = '22023';
    end if;

    insert into public.imported_workouts as existing (
        user_id,
        provider,
        native_record_id,
        activity_type,
        started_at,
        ended_at,
        duration_seconds
    )
    select
        owner_id,
        p_provider,
        w.native_record_id,
        w.activity_type,
        w.started_at,
        w.ended_at,
        w.duration_seconds
    from jsonb_to_recordset(p_workouts) as w(
        native_record_id text,
        activity_type text,
        started_at timestamptz,
        ended_at timestamptz,
        duration_seconds integer
    )
    on conflict (user_id, provider, native_record_id)
    do update set
        activity_type = excluded.activity_type,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        duration_seconds = excluded.duration_seconds,
        updated_at = statement_timestamp()
    where (
        existing.activity_type,
        existing.started_at,
        existing.ended_at,
        existing.duration_seconds
    ) is distinct from (
        excluded.activity_type,
        excluded.started_at,
        excluded.ended_at,
        excluded.duration_seconds
    );

    get diagnostics written_count = row_count;
    -- A non-empty, validated batch was successfully accepted.
    -- Identical existing workouts also count as a successful import.
    if jsonb_array_length(p_workouts) > 0 then
        update public.user_integrations
        set workouts_synced_at = clock_timestamp()
        where id = p_connection_id
          and user_id = owner_id
          and provider = p_provider;
    end if;

    return written_count;
end;
$$;

commit;
