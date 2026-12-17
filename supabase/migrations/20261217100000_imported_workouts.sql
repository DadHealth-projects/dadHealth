begin;

-- Supplementary native workout records.
-- Existing active_mins remains the only native workout scoring path.

create table public.imported_workouts (
    user_id uuid not null
        references auth.users(id) on delete cascade,

    provider text not null
        check (provider in ('apple_health', 'health_connect')),

    native_record_id text not null
        check (length(native_record_id) between 1 and 255),

    activity_type text not null
        check (length(activity_type) between 1 and 100),

    started_at timestamptz not null,
    ended_at timestamptz not null,

    duration_seconds integer not null
        check (duration_seconds > 0),

    updated_at timestamptz not null
        default statement_timestamp(),

    primary key (user_id, provider, native_record_id),

    check (
        isfinite(started_at)
        and isfinite(ended_at)
        and ended_at > started_at
    ),

    check (
        duration_seconds <=
        ceil(extract(epoch from ended_at - started_at))
    )
);

create index imported_workouts_owner_started_idx
    on public.imported_workouts (user_id, started_at desc);

alter table public.imported_workouts
    enable row level security;

revoke all on public.imported_workouts
    from public, anon, authenticated, service_role;

grant select on public.imported_workouts
    to authenticated;

create policy imported_workouts_owner_read
    on public.imported_workouts
    for select
    to authenticated
    using (
        user_id = (select auth.uid())
        and (select public.privacy_current_account_available())
    );


-- Import supplementary workout details without changing scoring.
create function public.sync_imported_workouts(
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
    return written_count;
end;
$$;

revoke all on function
    public.sync_imported_workouts(text, uuid, jsonb)
    from public, anon, authenticated, service_role;

grant execute on function
    public.sync_imported_workouts(text, uuid, jsonb)
    to authenticated;

-- Extend the current export without replacing existing sections.

alter function public.account_export_dataset(uuid)
    rename to account_export_dataset_before_imported_workouts;

create function public.account_export_dataset(p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
    dataset jsonb;
    workouts jsonb;
begin
    dataset := public.account_export_dataset_before_imported_workouts(
        p_user_id
    );

    select coalesce(
        jsonb_agg(
            jsonb_build_object(
                'provider', w.provider,
                'native_record_id', w.native_record_id,
                'activity_type', w.activity_type,
                'started_at', w.started_at,
                'ended_at', w.ended_at,
                'duration_seconds', w.duration_seconds,
                'updated_at', w.updated_at
            )
            order by w.provider, w.native_record_id
        ),
        '[]'::jsonb
    )
    into workouts
    from public.imported_workouts w
    where w.user_id = p_user_id;

    return jsonb_set(
        dataset,
        '{sections,imported_workouts}',
        workouts,
        true
    );
end;
$$;

revoke all on function
    public.account_export_dataset_before_imported_workouts(uuid),
    public.account_export_dataset(uuid)
    from public, anon, authenticated, service_role;

commit;
