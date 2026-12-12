-- BUG-10 / SEC-05: Atomically reserve Free Dad Days searches.
-- Successful history remains in dad_day_searches.
-- The separate hourly limit remains in the API route.

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table public.dad_day_search_quotas (
  user_id uuid not null references auth.users(id) on delete cascade,
  month_start date not null,
  used_count integer not null check (used_count >= 0),
  primary key (user_id, month_start),
  check (extract(day from month_start) = 1)
);

create table public.dad_day_search_reservations (
  user_id uuid not null,
  month_start date not null,
  reservation_id uuid not null,
  status text not null
    check (status in ('reserved', 'completed', 'released')),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (user_id, month_start, reservation_id),
  foreign key (user_id, month_start)
    references public.dad_day_search_quotas(user_id, month_start)
    on delete cascade,
  check (expires_at > created_at)
);

alter table public.dad_day_search_quotas owner to postgres;
alter table public.dad_day_search_reservations owner to postgres;

alter table public.dad_day_search_quotas enable row level security;
alter table public.dad_day_search_reservations enable row level security;

revoke all on public.dad_day_search_quotas
  from public, anon, authenticated, service_role;
revoke all on public.dad_day_search_reservations
  from public, anon, authenticated, service_role;

create function public.reserve_dad_day_search(
  p_user_id uuid,
  p_month_start date,
  p_reservation_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz;
  v_used integer;
  v_expired integer;
  v_status text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  if p_user_id is null or p_reservation_id is null
     or p_month_start is null
     or p_month_start <>
       date_trunc('month', clock_timestamp() at time zone 'UTC')::date
  then
    raise exception 'Invalid reservation input' using errcode = '22023';
  end if;

  -- Initialize from existing successful usage, preserving current allowance.
  insert into public.dad_day_search_quotas (
    user_id, month_start, used_count
  )
  select p_user_id, p_month_start, count(*)::integer
  from public.dad_day_searches
  where user_id = p_user_id
    and searched_at >=
      (p_month_start::timestamp at time zone 'UTC')
  on conflict (user_id, month_start) do nothing;

  -- Serialize reservations, completion and refunds for this dad/month.
  perform 1
  from public.dad_day_search_quotas
  where user_id = p_user_id and month_start = p_month_start
  for update;

  v_now := clock_timestamp();

  -- Recover reservations abandoned by a terminated request.
  with expired as (
    update public.dad_day_search_reservations
    set status = 'released'
    where user_id = p_user_id
      and month_start = p_month_start
      and status = 'reserved'
      and expires_at <= v_now
    returning 1
  )
  select count(*)::integer into v_expired from expired;

  if v_expired > 0 then
    update public.dad_day_search_quotas
    set used_count = used_count - v_expired
    where user_id = p_user_id and month_start = p_month_start;
  end if;

  select status into v_status
  from public.dad_day_search_reservations
  where user_id = p_user_id
    and month_start = p_month_start
    and reservation_id = p_reservation_id;

  if found then
    select used_count into v_used
    from public.dad_day_search_quotas
    where user_id = p_user_id and month_start = p_month_start;

    return jsonb_build_object(
      'status', v_status,
      'searchesUsed', v_used
    );
  end if;

  -- Preserve existing monthly usage, including successful Pro searches.
  -- Count successful history plus outstanding reservations.
  update public.dad_day_search_quotas
  set used_count = (
    select count(*)::integer
    from public.dad_day_searches
    where user_id = p_user_id
      and searched_at >=
        (p_month_start::timestamp at time zone 'UTC')
  ) + (
    select count(*)::integer
    from public.dad_day_search_reservations
    where user_id = p_user_id
      and month_start = p_month_start
      and status = 'reserved'
  )
  where user_id = p_user_id
    and month_start = p_month_start;

  -- Mohammad's prescribed atomic conditional increment.
  update public.dad_day_search_quotas
  set used_count = used_count + 1
  where user_id = p_user_id
    and month_start = p_month_start
    and used_count < 3
  returning used_count into v_used;

  if not found then
    select used_count into v_used
    from public.dad_day_search_quotas
    where user_id = p_user_id and month_start = p_month_start;

    return jsonb_build_object(
      'status', 'search_limit_reached',
      'searchesUsed', v_used
    );
  end if;

  insert into public.dad_day_search_reservations (
    user_id, month_start, reservation_id,
    status, created_at, expires_at
  )
  values (
    p_user_id, p_month_start, p_reservation_id,
    'reserved', v_now, v_now + interval '2 minutes'
  );

  return jsonb_build_object(
    'status', 'reserved',
    'searchesUsed', v_used
  );
end;
$$;

create function public.settle_dad_day_search(
  p_user_id uuid,
  p_month_start date,
  p_reservation_id uuid,
  p_success boolean,
  p_budget text default null,
  p_radius integer default null,
  p_child_age text default null,
  p_result_count integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reservation public.dad_day_search_reservations%rowtype;
  v_used integer;
  v_expired boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  if p_success is null then
    raise exception 'Success flag required' using errcode = '22023';
  end if;

  select used_count into v_used
  from public.dad_day_search_quotas
  where user_id = p_user_id and month_start = p_month_start
  for update;

  if not found then
    return jsonb_build_object('status', 'reservation_missing');
  end if;

  select * into v_reservation
  from public.dad_day_search_reservations
  where user_id = p_user_id
    and month_start = p_month_start
    and reservation_id = p_reservation_id
  for update;

  if not found then
    return jsonb_build_object('status', 'reservation_missing');
  end if;

  -- Repeated settlement cannot duplicate history or refund twice.
  if v_reservation.status <> 'reserved' then
    return jsonb_build_object(
      'status', v_reservation.status,
      'searchesUsed', v_used
    );
  end if;

  v_expired := v_reservation.expires_at <= clock_timestamp();

  if p_success and not v_expired then
    if p_budget is null or p_radius is null
       or p_child_age is null
       or p_result_count is null or p_result_count < 0
    then
      raise exception 'Invalid completion input' using errcode = '22023';
    end if;

    insert into public.dad_day_searches (
      id, user_id, budget, radius, child_age,
      result_count, searched_at
    )
    values (
      p_reservation_id, p_user_id, p_budget, p_radius,
      p_child_age, p_result_count, v_reservation.created_at
    );

    update public.dad_day_search_reservations
    set status = 'completed'
    where user_id = p_user_id
      and month_start = p_month_start
      and reservation_id = p_reservation_id;

    return jsonb_build_object(
      'status', 'completed',
      'searchesUsed', v_used
    );
  end if;

  update public.dad_day_search_reservations
  set status = 'released'
  where user_id = p_user_id
    and month_start = p_month_start
    and reservation_id = p_reservation_id;

  update public.dad_day_search_quotas
  set used_count = used_count - 1
  where user_id = p_user_id and month_start = p_month_start
  returning used_count into v_used;

  return jsonb_build_object(
    'status', case when v_expired then 'expired' else 'released' end,
    'searchesUsed', v_used
  );
end;
$$;

alter function public.reserve_dad_day_search(uuid,date,uuid)
  owner to postgres;
alter function public.settle_dad_day_search(
  uuid,date,uuid,boolean,text,integer,text,integer
) owner to postgres;

revoke all on function public.reserve_dad_day_search(uuid,date,uuid)
  from public, anon, authenticated;
revoke all on function public.settle_dad_day_search(
  uuid,date,uuid,boolean,text,integer,text,integer
) from public, anon, authenticated;

grant execute on function public.reserve_dad_day_search(uuid,date,uuid)
  to service_role;
grant execute on function public.settle_dad_day_search(
  uuid,date,uuid,boolean,text,integer,text,integer
) to service_role;

commit;
