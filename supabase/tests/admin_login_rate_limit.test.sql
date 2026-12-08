-- Execute only against an isolated test database.
-- Synthetic buckets; all fixture changes are rolled back.

begin;

set local statement_timeout = '15s';

do $permissions$
declare
  v_role text;
  v_privilege text;
begin
  foreach v_role in array array[
    'anon', 'authenticated', 'service_role'
  ]
  loop
    foreach v_privilege in array array[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE',
      'TRUNCATE', 'REFERENCES', 'TRIGGER'
    ]
    loop
      if has_table_privilege(
        v_role,
        'public.admin_login_rate_limits',
        v_privilege
      ) then
        raise exception
          'Unexpected table privilege: % %',
          v_role, v_privilege;
      end if;
    end loop;
  end loop;

  foreach v_role in array array['anon', 'authenticated']
  loop
    if has_function_privilege(
      v_role,
      'public.consume_admin_login_rate_limit(text)',
      'EXECUTE'
    ) then
      raise exception 'Unexpected RPC access: %', v_role;
    end if;
  end loop;

  if not has_function_privilege(
    'service_role',
    'public.consume_admin_login_rate_limit(text)',
    'EXECUTE'
  ) then
    raise exception 'Service role cannot execute RPC';
  end if;

  if not exists (
    select 1
    from pg_class
    where oid = 'public.admin_login_rate_limits'::regclass
      and relrowsecurity
  ) then
    raise exception 'RLS is not enabled';
  end if;

  if not exists (
    select 1
    from pg_proc
    where oid =
      'public.consume_admin_login_rate_limit(text)'::regprocedure
      and prosecdef
      and proconfig @> array['search_path=""']
      and proowner = 'postgres'::regrole
  ) then
    raise exception 'Unsafe function configuration';
  end if;

  raise notice 'PASS: RLS, grants and security-definer configuration';
end;
$permissions$;

-- Prevent accidental execution against populated counters.
do $empty$
begin
  if exists (select 1 from public.admin_login_rate_limits) then
    raise exception 'Test requires an empty isolated counter table';
  end if;
end;
$empty$;

-- Actual anonymous-role execution must fail.
set local role anon;

do $anon$
begin
  begin
    perform public.consume_admin_login_rate_limit(repeat('a', 64));
    raise exception 'Anonymous RPC execution unexpectedly succeeded';
  exception
    when insufficient_privilege then
      raise notice 'PASS: Anonymous RPC execution denied';
  end;
end;
$anon$;

reset role;

set local role authenticated;

do $authenticated$
begin
  begin
    perform public.consume_admin_login_rate_limit(repeat('a', 64));
    raise exception 'Authenticated RPC execution unexpectedly succeeded';
  exception
    when insufficient_privilege then
      raise notice 'PASS: Authenticated RPC execution denied';
  end;
end;
$authenticated$;

reset role;

-- Service role without the expected JWT role must fail.
set local role service_role;

select set_config(
  'request.jwt.claim.role', 'authenticated', true
);

select set_config(
  'request.jwt.claims', '{"role":"authenticated"}', true
);

do $claim$
begin
  begin
    perform public.consume_admin_login_rate_limit(repeat('a', 64));
    raise exception 'Incorrect JWT role unexpectedly succeeded';
  exception
    when insufficient_privilege then
      raise notice 'PASS: Incorrect JWT role denied';
  end;
end;
$claim$;

select set_config(
  'request.jwt.claim.role', 'service_role', true
);

select set_config(
  'request.jwt.claims', '{"role":"service_role"}', true
);

do $invalid$
declare
  v_hash text;
begin
  foreach v_hash in array array[
    null::text, '', 'invalid', repeat('A', 64), repeat('a', 65)
  ]
  loop
    begin
      perform public.consume_admin_login_rate_limit(v_hash);
      raise exception 'Invalid bucket unexpectedly accepted';
    exception
      when invalid_parameter_value then
        null;
    end;
  end loop;

  raise notice 'PASS: Invalid bucket inputs rejected';
end;
$invalid$;

do $per_ip$
declare
  v_result record;
  i integer;
begin
  for i in 1..5 loop
    select * into strict v_result
    from public.consume_admin_login_rate_limit(repeat('a', 64));

    if v_result.allowed is distinct from true
       or v_result.retry_after_seconds is distinct from 0 then
      raise exception 'Valid attempt % rejected', i;
    end if;
  end loop;

  for i in 1..10 loop
    select * into strict v_result
    from public.consume_admin_login_rate_limit(repeat('a', 64));

    if v_result.allowed is distinct from false
       or v_result.retry_after_seconds is null
       or v_result.retry_after_seconds not between 1 and 900 then
      raise exception 'Per-IP limit bypassed';
    end if;
  end loop;

  raise notice 'PASS: Five attempts allowed; subsequent attempts denied';
end;
$per_ip$;

reset role;

do $counter$
begin
  if (
    select request_count
    from public.admin_login_rate_limits
    where bucket_key = 'global'
  ) is distinct from 5 then
    raise exception 'Blocked IP attempts consumed global allowance';
  end if;

  if (
    select request_count
    from public.admin_login_rate_limits
    where bucket_key = 'ip:' || repeat('a', 64)
  ) is distinct from 6 then
    raise exception 'IP counter was not capped';
  end if;

  raise notice 'PASS: Blocked IP attempts preserve global allowance';
end;
$counter$;

set local role service_role;

do $global$
declare
  v_result record;
  i integer;
begin
  -- Five attempts already admitted; admit 45 distinct IPs.
  for i in 1..45 loop
    select * into strict v_result
    from public.consume_admin_login_rate_limit(
      lpad(to_hex(i), 64, '0')
    );

    if v_result.allowed is distinct from true then
      raise exception 'Global allowance exhausted early: %', i;
    end if;
  end loop;

  select * into strict v_result
  from public.consume_admin_login_rate_limit(repeat('b', 64));

  if v_result.allowed is distinct from false
     or v_result.retry_after_seconds is null
     or v_result.retry_after_seconds not between 1 and 900 then
    raise exception 'Global limit bypassed';
  end if;

  raise notice 'PASS: Distributed attempts obey global limit of fifty';
end;
$global$;

reset role;

do $global_storage$
begin
  if (
    select request_count
    from public.admin_login_rate_limits
    where bucket_key = 'global'
  ) is distinct from 50 then
    raise exception 'Unexpected global counter';
  end if;

  if exists (
    select 1
    from public.admin_login_rate_limits
    where bucket_key = 'ip:' || repeat('b', 64)
  ) then
    raise exception 'Globally blocked request created an IP bucket';
  end if;

  raise notice 'PASS: Global blocking prevents new IP bucket creation';
end;
$global_storage$;

-- Simulate elapsed time without sleeping for fifteen minutes.
update public.admin_login_rate_limits
set window_started_at = clock_timestamp() - interval '16 minutes'
where bucket_key = 'global'
   or bucket_key = 'ip:' || repeat('a', 64);

set local role service_role;

do $expiry$
declare
  v_result record;
begin
  select * into strict v_result
  from public.consume_admin_login_rate_limit(repeat('a', 64));

  if v_result.allowed is distinct from true
     or v_result.retry_after_seconds is distinct from 0 then
    raise exception 'Expired window did not reopen';
  end if;

  raise notice 'PASS: Expired windows permit new attempts';
end;
$expiry$;

reset role;

do $reset$
begin
  if (
    select count(*)
    from public.admin_login_rate_limits
    where bucket_key in ('global', 'ip:' || repeat('a', 64))
      and request_count = 1
  ) <> 2 then
    raise exception 'Expired counters did not reset correctly';
  end if;

  raise notice 'PASS: Both expired counters reset to one';
end;
$reset$;

do $cleanup$
begin
  if not exists (
    select 1
    from cron.job
    where jobname = 'admin-login-rate-limit-cleanup'
      and schedule = '17 * * * *'
      and active
  ) then
    raise exception 'Cleanup job missing or inactive';
  end if;

  raise notice 'PASS: Cleanup job registered and active';
end;
$cleanup$;

rollback;

select 'PASS: Administrator rate-limit behavioural suite'
  as result;
