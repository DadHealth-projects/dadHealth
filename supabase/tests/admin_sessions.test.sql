-- SEC-04 / BUG-09: Administrator session security.
-- Execute only against an isolated test database.
-- The session migration must already be available.
-- All synthetic fixture changes are rolled back.

begin;

set local statement_timeout = '15s';

do $test$
declare
  r text;
  p text;
  f text;
begin
  if exists (select 1 from public.admin_sessions) then
    raise exception 'Test requires an empty session table';
  end if;

  if not exists (
    select 1 from pg_class
    where oid = 'public.admin_sessions'::regclass
      and relrowsecurity
  ) then
    raise exception 'Session RLS disabled';
  end if;

  foreach r in array array[
    'anon', 'authenticated', 'service_role'
  ] loop
    foreach p in array array[
      'SELECT', 'INSERT', 'UPDATE', 'DELETE',
      'TRUNCATE', 'REFERENCES', 'TRIGGER'
    ] loop
      if has_table_privilege(
        r, 'public.admin_sessions', p
      ) then
        raise exception 'Unexpected privilege: % %', r, p;
      end if;
    end loop;
  end loop;

  raise notice 'PASS: RLS and all 21 direct privileges';

  foreach f in array array[
    'public.create_admin_session(text,text)',
    'public.verify_admin_session(text,text)',
    'public.revoke_admin_session(text)'
  ] loop
    if has_function_privilege('anon', f, 'EXECUTE')
       or has_function_privilege(
         'authenticated', f, 'EXECUTE'
       )
       or not has_function_privilege(
         'service_role', f, 'EXECUTE'
       )
    then
      raise exception 'Incorrect RPC permissions: %', f;
    end if;

    if not exists (
      select 1 from pg_proc
      where oid = f::regprocedure
        and prosecdef
        and proowner = 'postgres'::regrole
        and proconfig @> array['search_path=""']
    ) then
      raise exception 'Unsafe function configuration: %', f;
    end if;
  end loop;

  raise notice 'PASS: RPC grants and security-definer configuration';
end;
$test$;

set local role service_role;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claims = '{"role":"authenticated"}';

do $test$
begin
  begin
    perform public.create_admin_session(
      repeat('a',64), repeat('d',64)
    );
    raise exception 'Incorrect JWT role accepted';
  exception when insufficient_privilege then
    raise notice 'PASS: Incorrect JWT role cannot create sessions';
  end;

  begin
    perform public.verify_admin_session(
      repeat('a',64), repeat('d',64)
    );
    raise exception 'Incorrect JWT role accepted';
  exception when insufficient_privilege then
    raise notice 'PASS: Incorrect JWT role cannot verify sessions';
  end;

  begin
    perform public.revoke_admin_session(repeat('a',64));
    raise exception 'Incorrect JWT role accepted';
  exception when insufficient_privilege then
    raise notice 'PASS: Incorrect JWT role cannot revoke sessions';
  end;
end;
$test$;

set local request.jwt.claim.role = 'service_role';
set local request.jwt.claims = '{"role":"service_role"}';

do $test$
declare
  a text := repeat('a',64);
  b text := repeat('b',64);
  c text := repeat('c',64);
  fp text := repeat('d',64);
begin
  if public.verify_admin_session(a,fp)
     is distinct from false then
    raise exception 'Unknown session accepted';
  end if;

  raise notice 'PASS: Unknown session rejected';

  if public.create_admin_session(a,fp)
       is distinct from true
     or public.verify_admin_session(a,fp)
       is distinct from true
  then
    raise exception 'Session lifecycle failed';
  end if;

  raise notice 'PASS: Valid session created and verified';

  if public.verify_admin_session(a,repeat('e',64))
     is distinct from false then
    raise exception 'Incorrect fingerprint accepted';
  end if;

  raise notice 'PASS: Credential rotation protection';

  if public.verify_admin_session(null,fp)
       is distinct from false
     or public.verify_admin_session('invalid',fp)
       is distinct from false
     or public.verify_admin_session(a,null)
       is distinct from false
  then
    raise exception 'Malformed session accepted';
  end if;

  raise notice 'PASS: Malformed sessions rejected';

  begin
    perform public.create_admin_session(a,fp);
    raise exception 'Duplicate token accepted';
  exception when unique_violation then
    raise notice 'PASS: Duplicate token rejected';
  end;

  begin
    perform public.create_admin_session('invalid',fp);
    raise exception 'Invalid token hash accepted';
  exception when invalid_parameter_value then
    raise notice 'PASS: Invalid hash rejected';
  end;

  if public.create_admin_session(b,fp)
     is distinct from true then
    raise exception 'Independent session creation failed';
  end if;

  if public.revoke_admin_session(a)
     is distinct from true then
    raise exception 'Revocation failed';
  end if;

  if public.verify_admin_session(a,fp)
     is distinct from false then
    raise exception 'Revoked token replay accepted';
  end if;

  raise notice 'PASS: Copied token replay rejected';

  if public.verify_admin_session(b,fp)
     is distinct from true then
    raise exception 'Independent session revoked';
  end if;

  raise notice 'PASS: Independent session preserved';

  if public.revoke_admin_session(a)
     is distinct from true then
    raise exception 'Repeated logout failed';
  end if;

  raise notice 'PASS: Repeated logout safe';

  if public.create_admin_session(c,fp)
     is distinct from true then
    raise exception 'Expiry fixture creation failed';
  end if;
end;
$test$;

reset role;

do $test$
begin
  if (select count(*) from public.admin_sessions) <> 2
     or exists (
       select 1 from public.admin_sessions
       where expires_at <> created_at + interval '8 hours'
     )
  then
    raise exception 'Incorrect session storage or lifetime';
  end if;

  raise notice 'PASS: Eight-hour session lifetime';
end;
$test$;

update public.admin_sessions
set created_at = now() - interval '9 hours',
    expires_at = now() - interval '1 hour'
where token_hash = repeat('c',64);

set local role service_role;

do $test$
begin
  if public.verify_admin_session(
    repeat('c',64), repeat('d',64)
  ) is distinct from false then
    raise exception 'Expired session accepted';
  end if;

  raise notice 'PASS: Expired session rejected';
end;
$test$;

reset role;

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claims = '{"role":"authenticated"}';

do $test$
begin
  begin
    perform public.create_admin_session(
      repeat('f',64),repeat('d',64)
    );
    raise exception 'Unauthorized creation';
  exception when insufficient_privilege then
    raise notice 'PASS: Authenticated creation denied';
  end;

  begin
    perform public.verify_admin_session(
      repeat('b',64),repeat('d',64)
    );
    raise exception 'Unauthorized verification';
  exception when insufficient_privilege then
    raise notice 'PASS: Authenticated verification denied';
  end;

  begin
    perform public.revoke_admin_session(repeat('b',64));
    raise exception 'Unauthorized revocation';
  exception when insufficient_privilege then
    raise notice 'PASS: Authenticated revocation denied';
  end;
end;
$test$;

reset role;

set local role anon;

do $test$
begin
  begin
    perform public.verify_admin_session(
      repeat('b',64),repeat('d',64)
    );
    raise exception 'Anonymous verification accepted';
  exception when insufficient_privilege then
    raise notice 'PASS: Anonymous verification denied';
  end;
end;
$test$;

reset role;

do $test$
declare
  cleanup_sql text;
begin
  select command into cleanup_sql
  from cron.job
  where jobname = 'admin-session-cleanup'
    and schedule = '27 * * * *'
    and active;

  if cleanup_sql is null then
    raise exception 'Cleanup job missing or inactive';
  end if;

  raise notice 'PASS: Cleanup schedule active';

  execute cleanup_sql;

  if exists (
    select 1 from public.admin_sessions
    where token_hash = repeat('c',64)
  ) then
    raise exception 'Expired session not removed';
  end if;

  if not exists (
    select 1 from public.admin_sessions
    where token_hash = repeat('b',64)
  ) then
    raise exception 'Active session removed';
  end if;

  raise notice 'PASS: Cleanup preserves active sessions';
end;
$test$;

rollback;

select 'PASS: Administrator session behavioural suite'
  as result;
