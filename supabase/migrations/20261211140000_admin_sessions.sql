-- SEC-04 / BUG-09: Revocable administrator sessions.
-- Store token hashes only; never store raw session tokens.

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table public.admin_sessions (
  token_hash text primary key
    check (token_hash ~ '^[0-9a-f]{64}$'),
  credential_fingerprint text not null
    check (credential_fingerprint ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  check (
    expires_at = created_at + interval '8 hours'
  )
);

alter table public.admin_sessions owner to postgres;

alter table public.admin_sessions
  enable row level security;

revoke all on table public.admin_sessions
  from public, anon, authenticated, service_role;

create index admin_sessions_expiry_idx
  on public.admin_sessions (expires_at);

create function public.create_admin_session(
  p_token_hash text,
  p_credential_fingerprint text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required'
      using errcode = '42501';
  end if;

  if p_token_hash is null
     or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_credential_fingerprint is null
     or p_credential_fingerprint !~ '^[0-9a-f]{64}$'
  then
    raise exception 'Invalid administrator session'
      using errcode = '22023';
  end if;

  v_now := pg_catalog.clock_timestamp();

  insert into public.admin_sessions (
    token_hash,
    credential_fingerprint,
    created_at,
    expires_at
  )
  values (
    p_token_hash,
    p_credential_fingerprint,
    v_now,
    v_now + interval '8 hours'
  );

  return true;
end;
$$;

create function public.verify_admin_session(
  p_token_hash text,
  p_credential_fingerprint text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required'
      using errcode = '42501';
  end if;

  if p_token_hash is null
     or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_credential_fingerprint is null
     or p_credential_fingerprint !~ '^[0-9a-f]{64}$'
  then
    return false;
  end if;

  return exists (
    select 1
    from public.admin_sessions
    where token_hash = p_token_hash
      and credential_fingerprint = p_credential_fingerprint
      and expires_at > pg_catalog.clock_timestamp()
  );
end;
$$;

create function public.revoke_admin_session(
  p_token_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required'
      using errcode = '42501';
  end if;

  if p_token_hash is null
     or p_token_hash !~ '^[0-9a-f]{64}$'
  then
    return false;
  end if;

  delete from public.admin_sessions
  where token_hash = p_token_hash;

  -- Repeated logout is safe.
  return true;
end;
$$;

alter function public.create_admin_session(text, text)
  owner to postgres;

alter function public.verify_admin_session(text, text)
  owner to postgres;

alter function public.revoke_admin_session(text)
  owner to postgres;

revoke all on function
  public.create_admin_session(text, text),
  public.verify_admin_session(text, text),
  public.revoke_admin_session(text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.create_admin_session(text, text),
  public.verify_admin_session(text, text),
  public.revoke_admin_session(text)
  to service_role;

-- Bounded hourly cleanup.
-- Expired sessions are rejected even before cleanup runs.

select cron.schedule(
  'admin-session-cleanup',
  '27 * * * *',
  $cleanup$
    with expired as (
      select token_hash
      from public.admin_sessions
      where expires_at <= now()
      order by expires_at
      limit 1000
      for update skip locked
    )
    delete from public.admin_sessions as sessions
    using expired
    where sessions.token_hash = expired.token_hash;
  $cleanup$
);

commit;
