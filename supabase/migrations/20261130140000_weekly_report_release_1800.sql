begin;

set local lock_timeout = '5s';

lock table public.weekly_report_snapshots
in access exclusive mode;

create function public.weekly_report_release_at(p_week date)
returns timestamptz
language sql
stable
strict
set search_path = pg_catalog, public
as $$
  select (
    (p_week + 6)::timestamp +
    case
      when p_week >= date '2026-11-30'
        then interval '18 hours'
      else interval '6 hours'
    end
  ) at time zone 'Europe/London';
$$;

revoke all on function public.weekly_report_release_at(date)
from public, anon, authenticated;

grant execute on function public.weekly_report_release_at(date)
to service_role;

-- Preserve all existing snapshots.
do $$
begin
  if exists (
    select 1
    from public.weekly_report_snapshots
    where delivery_at is distinct from
      public.weekly_report_release_at(reporting_week_start)
  ) then
    raise exception 'Existing report release mismatch';
  end if;
end $$;

alter table public.weekly_report_snapshots
drop constraint weekly_report_release;

alter table public.weekly_report_snapshots
add constraint weekly_report_release check (
  delivery_at =
    public.weekly_report_release_at(reporting_week_start)
);

-- Change only release expressions in current definitions.
-- Preserve later fixes, ownership and existing grants.
do $$
declare
  item record;
  definition text;
  updated text;
  matched_expression text;
begin
  for item in
    select * from (values
      (
        'public.validate_weekly_report_observation(uuid,date,timestamptz)',
        $old$((p_week + 6)::timestamp + interval '6 hours')
      at time zone 'Europe/London'$old$,
        'public.weekly_report_release_at(p_week)'
      ),
      (
        'public.build_weekly_report_candidate(uuid,date,timestamptz)',
        $old$((wk+6)::timestamp+interval '6 hours') at time zone 'Europe/London'$old$,
        'public.weekly_report_release_at(wk)'
      ),
      (
        'public.capture_weekly_report_snapshot(uuid,date)',
        $old$((p_week_start+6)::timestamp+interval '6 hours') at time zone 'Europe/London'$old$,
        'public.weekly_report_release_at(p_week_start)'
      ),
      (
        'public.list_item02_due_accounts(date)',
        $old$((latest+6)::timestamp+interval '6 hours') at time zone 'Europe/London'$old$,
        'public.weekly_report_release_at(latest)'
      )
    ) as changes(signature, old_expression, new_expression)
  loop
    definition := pg_get_functiondef(
      item.signature::regprocedure
    );

    matched_expression := case item.signature
      when 'public.validate_weekly_report_observation(uuid,date,timestamptz)'
        then 'p_week'
      when 'public.build_weekly_report_candidate(uuid,date,timestamptz)'
        then 'wk'
      when 'public.capture_weekly_report_snapshot(uuid,date)'
        then 'p_week_start'
      when 'public.list_item02_due_accounts(date)'
        then 'latest'
    end;

    matched_expression :=
      $pattern$\(\([[:space:]]*$pattern$
      || matched_expression ||
      $pattern$[[:space:]]*\+[[:space:]]*6[[:space:]]*\)::timestamp[[:space:]]*\+[[:space:]]*interval[[:space:]]*'(6|18) hours'\)[[:space:]]+at[[:space:]]+time[[:space:]]+zone[[:space:]]+'Europe/London'$pattern$;

    if (
      select count(*)
      from regexp_matches(definition, matched_expression, 'g')
    ) <> 1 then
      raise exception 'Unexpected release definition: %',
        item.signature;
    end if;

    updated := regexp_replace(
      definition,
      matched_expression,
      item.new_expression
    );

    execute updated;
  end loop;
end $$;

-- Verify historical, winter and summer release boundaries.
do $$
begin
  if public.weekly_report_release_at(date '2026-11-23')
       is distinct from timestamptz '2026-11-29 06:00:00+00'
    or public.weekly_report_release_at(date '2026-11-30')
       is distinct from timestamptz '2026-12-06 18:00:00+00'
    or public.weekly_report_release_at(date '2027-03-22')
       is distinct from timestamptz '2027-03-28 17:00:00+00'
    or public.weekly_report_release_at(date '2027-10-25')
       is distinct from timestamptz '2027-10-31 18:00:00+00'
  then
    raise exception 'Weekly report release boundary mismatch';
  end if;
end $$;

commit;
