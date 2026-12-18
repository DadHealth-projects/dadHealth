begin;

-- Weight is informational and does not affect Body scoring.

create table public.weight_logs (
    id uuid primary key default gen_random_uuid(),

    user_id uuid not null
        references auth.users(id) on delete cascade,

    weight_kg numeric
        check (
            weight_kg > 0
            and weight_kg < 'Infinity'::numeric
        ),

    logged_at timestamptz
        check (isfinite(logged_at)),

    source text not null
        check (
            source in (
                'manual',
                'apple_health',
                'health_connect'
            )
        ),

    native_record_id text
        check (
            native_record_id is null
            or length(btrim(native_record_id))
                between 1 and 255
        ),

    revision integer not null default 1
        check (revision > 0),

    apple_health_synced_revision integer not null default 0
        check (
            apple_health_synced_revision >= 0
            and apple_health_synced_revision <= revision
        ),

    health_connect_synced_revision integer not null default 0
        check (
            health_connect_synced_revision >= 0
            and health_connect_synced_revision <= revision
        ),

    deleted_at timestamptz,

    -- Retain identity, not deleted measurement values.
    check (
        (
            deleted_at is null
            and weight_kg is not null
            and logged_at is not null
        )
        or (
            deleted_at is not null
            and source = 'manual'
            and weight_kg is null
            and logged_at is null
        )
    ),

    created_at timestamptz not null
        default statement_timestamp(),

    updated_at timestamptz not null
        default statement_timestamp(),

    check (
        source = 'manual'
        or native_record_id is not null
    )
);

create unique index weight_logs_native_identity_idx
    on public.weight_logs (
        user_id,
        source,
        native_record_id
    )
    where native_record_id is not null;

create index weight_logs_owner_latest_idx
    on public.weight_logs (
        user_id,
        logged_at desc,
        created_at desc,
        id desc
    )
    where deleted_at is null;

alter table public.weight_logs
    enable row level security;

revoke all on public.weight_logs
    from public, anon, authenticated, service_role;

grant select on public.weight_logs
    to authenticated;

create policy weight_logs_owner_read
    on public.weight_logs
    for select
    to authenticated
    using (
        user_id = (select auth.uid())
        and deleted_at is null
        and (
            select public.privacy_current_account_available()
        )
    );

create trigger account_privacy_write
    before insert or update on public.weight_logs
    for each row
    execute function
        public.guard_account_privacy_write('user_id');


-- Serialise weight mutations for each account.
-- Preserve the existing account privacy lock ordering.

create function public.lock_weight_account()
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := auth.uid();
begin
    if owner_id is null then
        raise exception 'Not authorised'
            using errcode = '42501';
    end if;

    perform pg_advisory_xact_lock_shared(
        hashtextextended(
            'account-privacy:' || owner_id::text, 0
        )
    );

    if public.privacy_current_account_available()
        is distinct from true then
        raise exception 'Account unavailable'
            using errcode = '42501';
    end if;

    perform pg_advisory_xact_lock(
        hashtextextended(
            'weight-logs:' || owner_id::text, 0
        )
    );

    return owner_id;
end;
$$;

revoke all on function public.lock_weight_account()
    from public, anon, authenticated, service_role;


-- Validate manual measurement dates using the existing account calendar.

create function public.validate_manual_weight(
    p_owner_id uuid,
    p_weight_kg numeric,
    p_logged_at timestamptz,
    p_check_date boolean
)
returns void
language plpgsql
set search_path = pg_catalog, public
as $$
declare
    today date;
    measurement_date date;
begin
    if p_weight_kg is null
       or not (
           p_weight_kg > 0
           and p_weight_kg < 'Infinity'::numeric
       )
       or p_logged_at is null
       or not isfinite(p_logged_at)
       or p_logged_at > statement_timestamp() then
        raise exception 'Invalid weight entry'
            using errcode = '22023';
    end if;

    if p_check_date then
        today := public.scoring_current_date(p_owner_id);
        measurement_date := public.scoring_date_at(
            p_owner_id, p_logged_at
        );

        if today is null
           or measurement_date is null
           or measurement_date > today
           or measurement_date < today - 7 then
            raise exception 'Invalid weight date'
                using errcode = '22023';
        end if;
    end if;
end;
$$;

revoke all on function public.validate_manual_weight(
    uuid, numeric, timestamptz, boolean
) from public, anon, authenticated, service_role;


-- Create a manual entry with an idempotent client-generated ID.

create function public.create_weight_log(
    p_id uuid,
    p_weight_kg numeric,
    p_logged_at timestamptz
)
returns public.weight_logs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := public.lock_weight_account();
    entry public.weight_logs;
begin
    if p_id is null then
        raise exception 'Invalid weight entry ID'
            using errcode = '22023';
    end if;

    select w.* into entry
    from public.weight_logs w
    where w.id = p_id
      and w.user_id = owner_id;

    if found then
        if entry.source = 'manual'
           and entry.deleted_at is null
           and entry.weight_kg = p_weight_kg
           and entry.logged_at = p_logged_at then
            return entry;
        end if;

        raise exception 'Weight entry conflict'
            using errcode = '22023';
    end if;

    perform public.validate_manual_weight(
        owner_id, p_weight_kg, p_logged_at, true
    );

    insert into public.weight_logs (
        id, user_id, weight_kg, logged_at, source
    )
    values (
        p_id, owner_id, p_weight_kg, p_logged_at, 'manual'
    )
    returning * into entry;

    return entry;
end;
$$;


-- Edit only the latest active manual entry.
-- Preserve an unchanged historical measurement date.

create function public.update_weight_log(
    p_id uuid,
    p_expected_revision integer,
    p_weight_kg numeric,
    p_logged_at timestamptz
)
returns public.weight_logs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := public.lock_weight_account();
    entry public.weight_logs;
begin
    select w.* into entry
    from public.weight_logs w
    where w.user_id = owner_id
      and w.deleted_at is null
    order by w.logged_at desc, w.created_at desc, w.id desc
    limit 1;

    if not found
       or entry.id is distinct from p_id
       or entry.source <> 'manual' then
        raise exception 'Weight entry is not editable'
            using errcode = '22023';
    end if;

    if entry.revision is distinct from p_expected_revision then
        raise exception 'Weight entry has changed'
            using errcode = '40001';
    end if;

    perform public.validate_manual_weight(
        owner_id,
        p_weight_kg,
        p_logged_at,
        p_logged_at is distinct from entry.logged_at
    );

    if entry.weight_kg = p_weight_kg
       and entry.logged_at = p_logged_at then
        return entry;
    end if;

    update public.weight_logs w
    set weight_kg = p_weight_kg,
        logged_at = p_logged_at,
        revision = w.revision + 1,
        updated_at = statement_timestamp()
    where w.id = p_id
      and w.user_id = owner_id
    returning w.* into entry;

    return entry;
end;
$$;


-- Remove the latest manual entry from active history.
-- Retain its identity for native deletion reconciliation.

create function public.delete_weight_log(
    p_id uuid,
    p_expected_revision integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := public.lock_weight_account();
    entry public.weight_logs;
begin
    -- An already completed deletion is safe to retry.
    if exists (
        select 1
        from public.weight_logs w
        where w.id = p_id
          and w.user_id = owner_id
          and w.source = 'manual'
          and w.deleted_at is not null
    ) then
        return true;
    end if;

    select w.* into entry
    from public.weight_logs w
    where w.user_id = owner_id
      and w.deleted_at is null
    order by w.logged_at desc, w.created_at desc, w.id desc
    limit 1;

    if not found
       or entry.id is distinct from p_id
       or entry.source <> 'manual' then
        raise exception 'Weight entry is not deletable'
            using errcode = '22023';
    end if;

    if entry.revision is distinct from p_expected_revision then
        raise exception 'Weight entry has changed'
            using errcode = '40001';
    end if;

    update public.weight_logs w
    set deleted_at = statement_timestamp(),
        weight_kg = null,
        logged_at = null,
        revision = w.revision + 1,
        updated_at = statement_timestamp()
    where w.id = p_id
      and w.user_id = owner_id;

    return true;
end;
$$;


-- Expose only the three controlled manual operations.

revoke all on function
    public.create_weight_log(uuid, numeric, timestamptz),
    public.update_weight_log(uuid, integer, numeric, timestamptz),
    public.delete_weight_log(uuid, integer)
from public, anon, authenticated, service_role;

grant execute on function
    public.create_weight_log(uuid, numeric, timestamptz),
    public.update_weight_log(uuid, integer, numeric, timestamptz),
    public.delete_weight_log(uuid, integer)
to authenticated;



-- Validate the active native integration before weight writeback.

create function public.require_weight_connection(
    p_owner_id uuid,
    p_provider text,
    p_connection_id uuid
)
returns void
language plpgsql
set search_path = pg_catalog, public
as $$
begin
    if p_provider is null
       or p_provider not in (
           'apple_health', 'health_connect'
       ) then
        raise exception 'Invalid weight provider'
            using errcode = '22023';
    end if;

    perform 1
    from public.user_integrations
    where id = p_connection_id
      and user_id = p_owner_id
      and provider = p_provider
    for update;

    if not found then
        raise exception 'integration_not_connected'
            using errcode = '42501';
    end if;
end;
$$;

revoke all on function
    public.require_weight_connection(uuid, text, uuid)
from public, anon, authenticated, service_role;


-- Import external weight measurements without changing scoring.
-- The native adapter must exclude Dad Health-created records.

create function public.sync_imported_weights(
    p_provider text,
    p_connection_id uuid,
    p_weights jsonb
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := public.lock_weight_account();
    written_count integer;
begin
    perform public.require_weight_connection(
        owner_id, p_provider, p_connection_id
    );

    if jsonb_typeof(p_weights) is distinct from 'array' then
        raise exception 'Invalid weight records'
            using errcode = '22023';
    end if;

    if jsonb_array_length(p_weights) > 1000 then
        raise exception 'Too many weight records'
            using errcode = '22023';
    end if;

    if exists (
        select 1
        from jsonb_to_recordset(p_weights) as w(
            native_record_id text,
            native_origin text,
            weight_kg numeric,
            logged_at timestamptz
        )
        where w.native_record_id is null
           or length(btrim(w.native_record_id))
               not between 1 and 255
           or length(w.native_record_id) > 255
           or w.native_origin is null
           or length(btrim(w.native_origin)) = 0
           or w.weight_kg is null
           or not (
               w.weight_kg > 0
               and w.weight_kg < 'Infinity'::numeric
           )
           or w.logged_at is null
           or not isfinite(w.logged_at)
           or w.logged_at >
               statement_timestamp() + interval '5 minutes'
    ) then
        raise exception 'Invalid weight record'
            using errcode = '22023';
    end if;

    insert into public.weight_logs as existing (
        user_id,
        source,
        native_record_id,
        weight_kg,
        logged_at
    )
    select
        owner_id,
        p_provider,
        w.native_record_id,
        w.weight_kg,
        w.logged_at
    from jsonb_to_recordset(p_weights) as w(
        native_record_id text,
        native_origin text,
        weight_kg numeric,
        logged_at timestamptz
    )
    where lower(btrim(w.native_origin))
        <> 'co.uk.dadhealth'
    on conflict (
        user_id, source, native_record_id
    )
    where native_record_id is not null
    do update set
        weight_kg = excluded.weight_kg,
        logged_at = excluded.logged_at,
        revision = existing.revision + 1,
        updated_at = statement_timestamp()
    where existing.deleted_at is null
      and (
          existing.weight_kg,
          existing.logged_at
      ) is distinct from (
          excluded.weight_kg,
          excluded.logged_at
      );

    get diagnostics written_count = row_count;

    return written_count;
end;
$$;

revoke all on function
    public.sync_imported_weights(text, uuid, jsonb)
from public, anon, authenticated, service_role;

grant execute on function
    public.sync_imported_weights(text, uuid, jsonb)
to authenticated;

-- Return pending manual changes for the selected native platform.
-- Deleted entries contain identity but no measurement values.

create function public.get_pending_weight_sync(
    p_provider text,
    p_connection_id uuid
)
returns setof public.weight_logs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := public.lock_weight_account();
begin
    perform public.require_weight_connection(
        owner_id, p_provider, p_connection_id
    );

    return query
    select w.*
    from public.weight_logs w
    where w.user_id = owner_id
      and w.source = 'manual'
      and w.revision > case
          when p_provider = 'apple_health'
              then w.apple_health_synced_revision
          else w.health_connect_synced_revision
      end
    order by
        (w.deleted_at is not null) desc,
        w.updated_at asc,
        w.id asc
    limit 100;
end;
$$;


-- Record native completion only for the current entry revision.

create function public.acknowledge_weight_sync(
    p_provider text,
    p_connection_id uuid,
    p_id uuid,
    p_revision integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    owner_id uuid := public.lock_weight_account();
    entry public.weight_logs;
begin
    perform public.require_weight_connection(
        owner_id, p_provider, p_connection_id
    );

    if p_id is null
       or p_revision is null
       or p_revision < 1 then
        raise exception 'Invalid weight acknowledgement'
            using errcode = '22023';
    end if;

    select w.* into entry
    from public.weight_logs w
    where w.id = p_id
      and w.user_id = owner_id
      and w.source = 'manual';

    if not found then
        return false;
    end if;

    if entry.revision is distinct from p_revision then
        return false;
    end if;

    if p_provider = 'apple_health' then
        if entry.apple_health_synced_revision = p_revision then
            return true;
        end if;

        update public.weight_logs w
        set apple_health_synced_revision = p_revision
        where w.id = p_id
          and w.user_id = owner_id;
    else
        if entry.health_connect_synced_revision = p_revision then
            return true;
        end if;

        update public.weight_logs w
        set health_connect_synced_revision = p_revision
        where w.id = p_id
          and w.user_id = owner_id;
    end if;

    return true;
end;
$$;

revoke all on function
    public.get_pending_weight_sync(text, uuid),
    public.acknowledge_weight_sync(text, uuid, uuid, integer)
from public, anon, authenticated, service_role;

grant execute on function
    public.get_pending_weight_sync(text, uuid),
    public.acknowledge_weight_sync(text, uuid, uuid, integer)
to authenticated;


-- Account-level display preference.
-- All stored weight measurements remain in kilograms.

alter table public.user_profile
    add column weight_unit text not null default 'kg'
    check (weight_unit in ('kg', 'lb', 'st'));


-- Extend account exports without replacing existing sections.

alter function public.account_export_dataset(uuid)
    rename to account_export_dataset_before_weight;

create function public.account_export_dataset(p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
    dataset jsonb;
    weights jsonb;
    preferences jsonb;
begin
    dataset := public.account_export_dataset_before_weight(
        p_user_id
    );

    select coalesce(
        jsonb_agg(
            jsonb_build_object(
                'id', w.id,
                'weight_kg', w.weight_kg,
                'logged_at', w.logged_at,
                'source', w.source,
                'native_record_id', w.native_record_id,
                'created_at', w.created_at,
                'updated_at', w.updated_at
            )
            order by w.logged_at, w.id
        ),
        '[]'::jsonb
    )
    into weights
    from public.weight_logs w
    where w.user_id = p_user_id
      and w.deleted_at is null;

    select coalesce(
        jsonb_agg(
            jsonb_build_object(
                'weight_unit', p.weight_unit
            )
        ),
        '[]'::jsonb
    )
    into preferences
    from public.user_profile p
    where p.user_id = p_user_id;

    dataset := jsonb_set(
        dataset,
        '{sections,weight_logs}',
        weights,
        true
    );

    return jsonb_set(
        dataset,
        '{sections,weight_preferences}',
        preferences,
        true
    );
end;
$$;

revoke all on function
    public.account_export_dataset_before_weight(uuid),
    public.account_export_dataset(uuid)
from public, anon, authenticated, service_role;

commit;
