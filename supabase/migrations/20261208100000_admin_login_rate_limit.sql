-- Independent administrator login rate limiting.
-- Five attempts per IP and fifty globally per fifteen minutes.

begin;

create table public.admin_login_rate_limits (
  bucket_key text primary key
    check (
      bucket_key = 'global'
      or bucket_key ~ '^ip:[0-9a-f]{64}$'
    ),
  window_started_at timestamptz not null,
  request_count integer not null
    check (request_count between 1 and 51),
  updated_at timestamptz not null
);

alter table public.admin_login_rate_limits
  owner to postgres;

alter table public.admin_login_rate_limits
  enable row level security;

revoke all on table public.admin_login_rate_limits
  from public, anon, authenticated, service_role;

create index admin_login_rate_limits_updated_idx
  on public.admin_login_rate_limits (updated_at);

create function public.consume_admin_login_rate_limit(
  p_ip_hash text
)
returns table (
  allowed boolean,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz;
  v_window timestamptz;
  v_count integer;
  v_bucket text;
  v_limit integer;
  v_window_seconds constant integer := 900;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required'
      using errcode = '42501';
  end if;

  if p_ip_hash is null
     or p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid administrator rate-limit bucket'
      using errcode = '22023';
  end if;

  -- Serialize admission decisions across concurrent requests.
  perform pg_catalog.pg_advisory_xact_lock(20261208, 100000);

  v_now := pg_catalog.clock_timestamp();

  -- Check the global allowance before creating another IP bucket.
  select window_started_at, request_count
    into v_window, v_count
  from public.admin_login_rate_limits
  where bucket_key = 'global';

  if found
     and v_window > v_now - interval '15 minutes'
     and v_count >= 50 then
    return query select false,
      greatest(
        1,
        ceil(extract(epoch from (
          v_window + interval '15 minutes' - v_now
        )))::integer
      );
    return;
  end if;

  -- Consume the IP allowance first.
  -- Only admitted IP attempts consume the global allowance.
  foreach v_bucket in array array[
    'ip:' || p_ip_hash,
    'global'
  ]
  loop
    v_limit := case
      when v_bucket = 'global' then 50
      else 5
    end;

    insert into public.admin_login_rate_limits as counters (
      bucket_key,
      window_started_at,
      request_count,
      updated_at
    )
    values (
      v_bucket,
      v_now,
      1,
      v_now
    )
    on conflict (bucket_key) do update set
      window_started_at = case
        when counters.window_started_at
          <= v_now - make_interval(secs => v_window_seconds)
        then v_now
        else counters.window_started_at
      end,
      request_count = case
        when counters.window_started_at
          <= v_now - make_interval(secs => v_window_seconds)
        then 1
        else least(counters.request_count + 1, v_limit + 1)
      end,
      updated_at = v_now
    returning window_started_at, request_count
      into v_window, v_count;

    if v_count > v_limit then
      return query select false,
        greatest(
          1,
          ceil(extract(epoch from (
            v_window
            + make_interval(secs => v_window_seconds)
            - v_now
          )))::integer
        );
      return;
    end if;
  end loop;

  return query select true, 0;
end;
$$;

alter function public.consume_admin_login_rate_limit(text)
  owner to postgres;

revoke all on function
  public.consume_admin_login_rate_limit(text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.consume_admin_login_rate_limit(text)
  to service_role;

-- Schedule bounded cleanup of expired pseudonymous counters.
do $check_cron$
begin
  if not exists (
    select 1
    from pg_extension
    where extname = 'pg_cron'
  ) then
    raise exception 'pg_cron is required';
  end if;
end;
$check_cron$;

select cron.schedule(
  'admin-login-rate-limit-cleanup',
  '17 * * * *',
  $cleanup$
    with stale as (
      select bucket_key
      from public.admin_login_rate_limits
      where updated_at < now() - interval '24 hours'
      order by updated_at
      limit 1000
      for update skip locked
    )
    delete from public.admin_login_rate_limits as counters
    using stale
    where counters.bucket_key = stale.bucket_key;
  $cleanup$
);

commit;
