-- SEC-01 / BUG-02: database setup limitation
-- This legacy SQL file is not a complete production schema.
-- Catalogue security requires the existing Dad Dates ownership
-- definitions, account privacy foundation and hardened complete_task RPC.
-- See migrations/20261211130000_catalogue_least_privilege.sql.
-- Do not use this file alone to provision a production database.

-- DadHealth Supabase schema (run in Supabase SQL Editor if tables don't exist)

-- =========================
-- EXTENSIONS
-- =========================
create extension if not exists "pgcrypto";
create extension if not exists "pg_cron";
create extension if not exists "pg_net";

-- =========================
-- TABLES
-- =========================

-- mood_logs
create table if not exists mood_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  date date not null,
  mood_value int not null check (mood_value between 0 and 4),
  stress_level smallint check (stress_level between 1 and 5),
  energy_level smallint,
  connection_level smallint,
  created_at timestamptz default now(),
  unique(user_id, date)
);

alter table public.mood_logs add column if not exists stress_level smallint;
alter table public.mood_logs add column if not exists energy_level smallint;
alter table public.mood_logs add column if not exists connection_level smallint;
alter table public.mood_logs drop constraint if exists mood_logs_stress_level_chk;
alter table public.mood_logs add constraint mood_logs_stress_level_chk
check (stress_level between 1 and 5);

alter table public.mood_logs drop constraint if exists mood_logs_energy_level_chk;
alter table public.mood_logs add constraint mood_logs_energy_level_chk
check (energy_level between 1 and 5);
alter table public.mood_logs drop constraint if exists mood_logs_connection_level_chk;
alter table public.mood_logs add constraint mood_logs_connection_level_chk
check (connection_level between 1 and 5);

create or replace function public.preserve_mood_checkin_optional_values()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.stress_level is null then new.stress_level := old.stress_level; end if;
  if new.energy_level is null then new.energy_level := old.energy_level; end if;
  if new.connection_level is null then new.connection_level := old.connection_level; end if;
  return new;
end;
$$;

drop trigger if exists mood_logs_preserve_checkin_optional_values on public.mood_logs;
create trigger mood_logs_preserve_checkin_optional_values
before update on public.mood_logs
for each row execute function public.preserve_mood_checkin_optional_values();

-- sleep_logs
create table if not exists sleep_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  date date not null,
  hours numeric not null,
  quality int check (quality between 1 and 5),
  source text default 'manual',
  created_at timestamptz default now(),
  unique(user_id, date)
);


-- workout_sessions
create table if not exists workout_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  exercise_name text not null,
  duration_minutes int not null,
  calories int not null,
  exercises_completed int,
  performed_at timestamptz not null,
  created_at timestamptz default now()
);

-- workouts (library + AI generated)
create table if not exists workouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  title text not null,
  duration_mins int not null check (duration_mins in (10, 20, 30, 45)),
  equipment text not null check (equipment in ('none', 'dumbbells', 'full_gym')),
  focus text not null check (focus in ('full_body', 'upper', 'lower', 'core')),
  exercises jsonb not null default '[]'::jsonb,
  source text not null check (source in ('admin', 'ai_generated')),
  created_at timestamptz default now()
);

-- One Admin-selected Free workout per Monday-starting calendar week.
create table if not exists free_weekly_workout_assignments (
  week_start date primary key check (extract(isodow from week_start) = 1),
  workout_id uuid not null references workouts(id) on delete restrict,
  created_at timestamptz not null default now()
);

-- Server-only monthly allowance claims for AI workout generation.
create table if not exists ai_workout_generation_claims (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_month date not null,
  request_key text not null check (char_length(request_key) between 8 and 128),
  status text not null default 'pending' check (status in ('pending', 'completed', 'failed')),
  workout_id uuid references workouts(id) on delete set null,
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (user_id, usage_month, request_key),
  check (
    (status = 'completed' and workout_id is not null and completed_at is not null)
    or (status <> 'completed' and completed_at is null)
  )
);

create index if not exists idx_ai_workout_generation_claims_user_month_status
on ai_workout_generation_claims(user_id, usage_month, status);

alter table ai_workout_generation_claims enable row level security;
revoke all on table ai_workout_generation_claims from public, anon, authenticated;
grant select, insert, update, delete on table ai_workout_generation_claims to service_role;

create or replace function public.claim_ai_workout_generation(
  p_user_id uuid,
  p_request_key text
)
returns table (
  claim_id uuid,
  outcome text,
  workout_id uuid,
  used_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_month date := date_trunc('month', now() at time zone 'UTC')::date;
  v_request_key text := btrim(p_request_key);
  v_existing public.ai_workout_generation_claims%rowtype;
  v_used integer;
begin
  if p_user_id is null then
    raise exception 'user_id is required';
  end if;

  if char_length(v_request_key) < 8 or char_length(v_request_key) > 128 then
    raise exception 'request_key must be between 8 and 128 characters';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(p_user_id::text || ':' || v_month::text, 0)
  );

  update public.ai_workout_generation_claims
  set status = 'failed'
  where user_id = p_user_id
    and usage_month = v_month
    and status = 'pending'
    and claimed_at < now() - interval '10 minutes';

  select c.*
  into v_existing
  from public.ai_workout_generation_claims c
  where c.user_id = p_user_id
    and c.usage_month = v_month
    and c.request_key = v_request_key;

  select count(*)::integer
  into v_used
  from public.ai_workout_generation_claims c
  where c.user_id = p_user_id
    and c.usage_month = v_month
    and c.status in ('pending', 'completed');

  if v_existing.id is not null and v_existing.status = 'completed' then
    return query select v_existing.id, 'duplicate'::text, v_existing.workout_id, v_used;
    return;
  end if;

  if v_existing.id is not null and v_existing.status = 'pending' then
    return query select v_existing.id, 'in_progress'::text, null::uuid, v_used;
    return;
  end if;

  if v_used >= 3 then
    return query select null::uuid, 'limit_reached'::text, null::uuid, v_used;
    return;
  end if;

  if v_existing.id is not null then
    update public.ai_workout_generation_claims
    set status = 'pending', claimed_at = now(), workout_id = null, completed_at = null
    where id = v_existing.id;

    return query select v_existing.id, 'claimed'::text, null::uuid, v_used + 1;
    return;
  end if;

  insert into public.ai_workout_generation_claims (
    user_id,
    usage_month,
    request_key
  ) values (
    p_user_id,
    v_month,
    v_request_key
  )
  returning id into claim_id;

  outcome := 'claimed';
  workout_id := null;
  used_count := v_used + 1;
  return next;
end;
$$;

create or replace function public.complete_ai_workout_generation(
  p_claim_id uuid,
  p_title text,
  p_duration_mins integer,
  p_equipment text,
  p_focus text,
  p_exercises jsonb
)
returns public.workouts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claim public.ai_workout_generation_claims%rowtype;
  v_workout public.workouts%rowtype;
begin
  select c.*
  into v_claim
  from public.ai_workout_generation_claims c
  where c.id = p_claim_id
  for update;

  if v_claim.id is null then
    raise exception 'AI workout generation claim was not found';
  end if;

  if v_claim.status = 'completed' and v_claim.workout_id is not null then
    select w.* into v_workout from public.workouts w where w.id = v_claim.workout_id;
    return v_workout;
  end if;

  if v_claim.status <> 'pending' then
    raise exception 'AI workout generation claim is not pending';
  end if;

  insert into public.workouts (
    user_id,
    title,
    duration_mins,
    equipment,
    focus,
    exercises,
    source
  ) values (
    v_claim.user_id,
    p_title,
    p_duration_mins,
    p_equipment,
    p_focus,
    p_exercises,
    'ai_generated'
  )
  returning * into v_workout;

  update public.ai_workout_generation_claims
  set status = 'completed', workout_id = v_workout.id, completed_at = now()
  where id = v_claim.id;

  return v_workout;
end;
$$;

create or replace function public.fail_ai_workout_generation(p_claim_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.ai_workout_generation_claims
  set status = 'failed'
  where id = p_claim_id
    and status = 'pending';

  return found;
end;
$$;

revoke all on function public.claim_ai_workout_generation(uuid, text) from public, anon, authenticated;
revoke all on function public.complete_ai_workout_generation(uuid, text, integer, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.fail_ai_workout_generation(uuid) from public, anon, authenticated;

grant execute on function public.claim_ai_workout_generation(uuid, text) to service_role;
grant execute on function public.complete_ai_workout_generation(uuid, text, integer, text, text, jsonb) to service_role;
grant execute on function public.fail_ai_workout_generation(uuid) to service_role;

create table if not exists workout_completions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  workout_id uuid references workouts(id) on delete cascade not null,
  completed_at timestamptz not null default now(),
  duration_actual_seconds int not null default 0 check (duration_actual_seconds >= 0)
);

-- clients (brand config per organization) - must exist before user_profile
create table if not exists clients (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  name text not null,
  -- Brand colours as HSL values (same format as CSS vars: "H S% L%")
  brand_config jsonb default '{
    "primary": "78 89% 65%",
    "primaryForeground": "0 0% 4%",
    "accent": "78 89% 65%",
    "lime": "78 89% 65%",
    "ring": "78 89% 65%",
    "sidebarPrimary": "78 89% 65%",
    "sidebarRing": "78 89% 65%"
  }'::jsonb,
  created_at timestamptz default now()
);

-- Seed default Dad Health client
insert into clients (id, slug, name, brand_config) values (
  '00000000-0000-0000-0000-000000000001'::uuid,
  'dadhealth',
  'Dad Health',
  '{"primary":"78 89% 65%","primaryForeground":"0 0% 4%","accent":"78 89% 65%","lime":"78 89% 65%","ring":"78 89% 65%","sidebarPrimary":"78 89% 65%","sidebarRing":"78 89% 65%"}'
) on conflict (id) do nothing;

-- Add optional branding fields for white-label clients
alter table clients add column if not exists logo_url text;
alter table clients add column if not exists primary_colour text;
alter table clients add column if not exists welcome_message text;
alter table clients add column if not exists active boolean default true;
alter table clients add column if not exists subdomain text;
create unique index if not exists idx_clients_subdomain on clients(subdomain) where subdomain is not null;

-- user_profile
create table if not exists user_profile (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null unique,
  client_id uuid references clients(id) on delete set null,
  -- IANA timezone name (e.g. "Europe/London"). Used for scheduled notifications.
  timezone text default 'UTC',
  -- Master opt-in gate for all push notifications (client-controlled).
  push_notifications_enabled boolean not null default false,
  goals jsonb default '[]',
  pillar_order jsonb default '[]',
  onboarding_complete boolean default false,
  display_name text,
  avatar_url text,
  is_pro boolean not null default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- For existing DBs: add client_id if missing, backfill
alter table user_profile add column if not exists client_id uuid references clients(id) on delete set null;
update user_profile set client_id = '00000000-0000-0000-0000-000000000001'::uuid where client_id is null;

-- For existing DBs: add timezone if missing
alter table user_profile add column if not exists timezone text default 'UTC';
alter table user_profile add column if not exists push_notifications_enabled boolean not null default false;
alter table user_profile add column if not exists avatar_url text;

-- Stripe Billing (synced from webhooks)
alter table user_profile add column if not exists stripe_customer_id text;
alter table user_profile add column if not exists stripe_subscription_id text;
alter table user_profile add column if not exists subscription_status text;
-- Live production already has this compatibility/manual entitlement column.
-- Keep the committed schema safe to reapply without removing it.
alter table public.user_profile
  add column if not exists is_pro boolean not null default false;
alter table public.user_profile
  add column if not exists manual_pro_grant boolean not null default false;

-- Profile owners still need to update their normal profile fields, but billing
-- and entitlement fields must only be changed by trusted server code.
create or replace function public.protect_user_profile_subscription_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      if new.is_pro is distinct from false
        or new.manual_pro_grant is distinct from false
        or new.stripe_customer_id is not null
        or new.stripe_subscription_id is not null
        or new.subscription_status is not null then
        raise exception 'Subscription fields are server managed' using errcode = '42501';
      end if;
    elsif new.is_pro is distinct from old.is_pro
      or new.manual_pro_grant is distinct from old.manual_pro_grant
      or new.stripe_customer_id is distinct from old.stripe_customer_id
      or new.stripe_subscription_id is distinct from old.stripe_subscription_id
      or new.subscription_status is distinct from old.subscription_status then
      raise exception 'Subscription fields are server managed' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists protect_user_profile_subscription_fields on public.user_profile;
create trigger protect_user_profile_subscription_fields
before insert or update on public.user_profile
for each row execute function public.protect_user_profile_subscription_fields();

create table if not exists public.subscription_entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in ('stripe', 'apple', 'google')),
  provider_subscription_id text not null,
  provider_account_id text,
  latest_transaction_id text,
  product_id text,
  plan text check (plan is null or plan in ('monthly', 'annual')),
  status text not null check (status in (
    'pending', 'trialing', 'active', 'grace_period', 'past_due', 'paused',
    'canceled', 'expired', 'revoked', 'unpaid', 'incomplete',
    'incomplete_expired', 'unknown'
  )),
  current_period_end timestamptz,
  trial_end timestamptz,
  auto_renews boolean,
  environment text not null default 'production'
    check (environment in ('production', 'sandbox', 'test', 'legacy')),
  last_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, provider_subscription_id)
);

create index if not exists idx_subscription_entitlements_user
  on public.subscription_entitlements(user_id, updated_at desc);

create index if not exists idx_subscription_entitlements_access
  on public.subscription_entitlements(user_id, status, current_period_end);

alter table public.subscription_entitlements enable row level security;
revoke all on table public.subscription_entitlements from anon, authenticated;
grant select, insert, update, delete on table public.subscription_entitlements to service_role;

-- Google returns the obfuscated account reference in purchase verification and
-- RTDN data. Persist the one-way reference before launching Billing so an RTDN
-- arriving before the mobile verification request can still be attributed.
create table if not exists public.subscription_account_links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider = 'google'),
  account_reference text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, provider),
  unique (provider, account_reference)
);

alter table public.subscription_account_links enable row level security;
revoke all on table public.subscription_account_links from anon, authenticated;
grant select, insert, update, delete on table public.subscription_account_links to service_role;

-- Apple and Google lifecycle notifications can be retried. Store identifiers
-- and processing state only; never persist webhook payloads or credentials.
create table if not exists public.subscription_provider_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('apple', 'google')),
  event_id text not null,
  event_type text not null,
  environment text not null default 'production'
    check (environment in ('production', 'sandbox', 'test', 'legacy')),
  processing_status text not null default 'processing'
    check (processing_status in ('processing', 'completed', 'failed')),
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, event_id)
);

alter table public.subscription_provider_events enable row level security;
revoke all on table public.subscription_provider_events from anon, authenticated;
grant select, insert, update, delete on table public.subscription_provider_events to service_role;

-- Authenticated verification routes are rate limited before they call Apple or
-- Google. Buckets use server-generated hashes and are not client-readable.
create table if not exists public.subscription_verification_rate_limits (
  bucket_hash text primary key,
  window_started_at timestamptz not null default now(),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  updated_at timestamptz not null default now()
);

alter table public.subscription_verification_rate_limits enable row level security;
revoke all on table public.subscription_verification_rate_limits from anon, authenticated;
grant select, insert, update, delete on table public.subscription_verification_rate_limits to service_role;

create or replace function public.consume_subscription_verification_rate_limit(
  p_bucket_hash text,
  p_limit integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  next_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if coalesce(p_bucket_hash, '') = '' or p_limit <= 0 or p_window_seconds <= 0 then
    raise exception 'Invalid rate-limit configuration';
  end if;

  insert into public.subscription_verification_rate_limits (
    bucket_hash, window_started_at, attempt_count, updated_at
  ) values (
    p_bucket_hash, now(), 1, now()
  )
  on conflict (bucket_hash) do update set
    window_started_at = case
      when subscription_verification_rate_limits.window_started_at
        <= now() - make_interval(secs => p_window_seconds) then now()
      else subscription_verification_rate_limits.window_started_at
    end,
    attempt_count = case
      when subscription_verification_rate_limits.window_started_at
        <= now() - make_interval(secs => p_window_seconds) then 1
      else subscription_verification_rate_limits.attempt_count + 1
    end,
    updated_at = now()
  returning attempt_count into next_count;

  return next_count <= p_limit;
end;
$$;

revoke all on function public.consume_subscription_verification_rate_limit(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.consume_subscription_verification_rate_limit(text, integer, integer)
  to service_role;

create or replace function public.refresh_effective_subscription_profile(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  provider_status text;
  compatibility_status text;
  v_stripe_customer_id text;
  v_stripe_subscription_id text;
  has_stripe_snapshot boolean := false;
begin
  perform pg_advisory_xact_lock(hashtextextended('subscription:' || p_user_id::text, 0));

  select e.status
    into provider_status
  from public.subscription_entitlements e
  where e.user_id = p_user_id
    and e.status in ('active', 'trialing', 'grace_period')
    and e.current_period_end is not null
    and e.current_period_end > now()
  order by
    case e.status when 'trialing' then 0 when 'grace_period' then 1 else 2 end,
    e.current_period_end desc,
    e.last_verified_at desc nulls last,
    e.updated_at desc
  limit 1;

  if provider_status is null then
    select case
      when e.status in ('active', 'trialing', 'grace_period')
        and e.current_period_end is null then 'unknown'
      when e.status in ('active', 'trialing', 'grace_period')
        and e.current_period_end <= now() then 'expired'
      else e.status
    end
      into provider_status
    from public.subscription_entitlements e
    where e.user_id = p_user_id
    order by e.last_verified_at desc nulls last, e.updated_at desc
    limit 1;
  end if;

  compatibility_status := case
    when provider_status = 'trialing' then 'trialing'
    when provider_status in ('active', 'grace_period') then 'active'
    else provider_status
  end;

  select e.provider_account_id, e.provider_subscription_id
    into v_stripe_customer_id, v_stripe_subscription_id
  from public.subscription_entitlements e
  where e.user_id = p_user_id
    and e.provider = 'stripe'
  order by e.last_verified_at desc nulls last,
           e.updated_at desc,
           e.created_at desc
  limit 1;
  has_stripe_snapshot := found;

  update public.user_profile
  set subscription_status = compatibility_status,
      stripe_customer_id = case
        when has_stripe_snapshot then coalesce(v_stripe_customer_id, stripe_customer_id)
        else stripe_customer_id
      end,
      stripe_subscription_id = case
        when has_stripe_snapshot then v_stripe_subscription_id
        else stripe_subscription_id
      end,
      updated_at = now()
  where user_id = p_user_id
    and (
      subscription_status is distinct from compatibility_status
      or (has_stripe_snapshot and stripe_customer_id is distinct from coalesce(v_stripe_customer_id, stripe_customer_id))
      or (has_stripe_snapshot and stripe_subscription_id is distinct from v_stripe_subscription_id)
    );
end;
$$;

revoke all on function public.refresh_effective_subscription_profile(uuid)
  from public, anon, authenticated;
grant execute on function public.refresh_effective_subscription_profile(uuid) to service_role;

create or replace function public.refresh_subscription_profile_after_entitlement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  affected_user uuid;
begin
  affected_user := case when tg_op = 'DELETE' then old.user_id else new.user_id end;
  perform public.refresh_effective_subscription_profile(affected_user);

  if tg_op = 'UPDATE' and old.user_id is distinct from new.user_id then
    perform public.refresh_effective_subscription_profile(old.user_id);
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists refresh_subscription_profile_after_entitlement
  on public.subscription_entitlements;
create trigger refresh_subscription_profile_after_entitlement
after insert or update or delete on public.subscription_entitlements
for each row execute function public.refresh_subscription_profile_after_entitlement();

create or replace function public.upsert_subscription_entitlement(
  p_user_id uuid,
  p_provider text,
  p_provider_subscription_id text,
  p_provider_account_id text,
  p_latest_transaction_id text,
  p_product_id text,
  p_plan text,
  p_status text,
  p_current_period_end timestamptz,
  p_trial_end timestamptz,
  p_auto_renews boolean,
  p_environment text,
  p_last_verified_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  entitlement_id uuid;
  existing_user uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_status in ('active', 'trialing', 'grace_period') and p_current_period_end is null then
    raise exception 'Verified subscription expiry is required for Pro access' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('subscription:' || p_user_id::text, 0));

  select user_id into existing_user
  from public.subscription_entitlements
  where provider = p_provider
    and provider_subscription_id = p_provider_subscription_id;

  if existing_user is not null and existing_user <> p_user_id then
    raise exception 'Subscription already belongs to another user' using errcode = '23505';
  end if;

  insert into public.subscription_entitlements as current_entitlement (
    user_id, provider, provider_subscription_id, provider_account_id,
    latest_transaction_id, product_id, plan, status, current_period_end,
    trial_end, auto_renews, environment, last_verified_at, updated_at
  ) values (
    p_user_id, p_provider, p_provider_subscription_id, p_provider_account_id,
    p_latest_transaction_id, p_product_id, p_plan, p_status,
    p_current_period_end, p_trial_end, p_auto_renews, p_environment,
    p_last_verified_at, now()
  )
  on conflict (provider, provider_subscription_id) do update set
    provider_account_id = excluded.provider_account_id,
    latest_transaction_id = excluded.latest_transaction_id,
    product_id = excluded.product_id,
    plan = excluded.plan,
    status = excluded.status,
    current_period_end = excluded.current_period_end,
    trial_end = excluded.trial_end,
    auto_renews = excluded.auto_renews,
    environment = excluded.environment,
    last_verified_at = excluded.last_verified_at,
    updated_at = now()
  -- Equal timestamps are ambiguous at millisecond precision; reject them so
  -- a concurrent tie cannot replace the first persisted snapshot.
  where current_entitlement.last_verified_at is null
     or excluded.last_verified_at > current_entitlement.last_verified_at
  returning id into entitlement_id;

  if entitlement_id is null then
    select id into entitlement_id
    from public.subscription_entitlements
    where provider = p_provider
      and provider_subscription_id = p_provider_subscription_id;
  end if;

  return entitlement_id;
end;
$$;

revoke all on function public.upsert_subscription_entitlement(
  uuid, text, text, text, text, text, text, text, timestamptz,
  timestamptz, boolean, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.upsert_subscription_entitlement(
  uuid, text, text, text, text, text, text, text, timestamptz,
  timestamptz, boolean, text, timestamptz
) to service_role;

create or replace function public.register_subscription_account_link(
  p_user_id uuid,
  p_provider text,
  p_account_reference text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  link_id uuid;
  existing_user uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_provider <> 'google' or coalesce(p_account_reference, '') = '' then
    raise exception 'Invalid account link';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('subscription:' || p_user_id::text, 0));

  select user_id into existing_user
  from public.subscription_account_links
  where provider = p_provider and account_reference = p_account_reference;

  if existing_user is not null and existing_user <> p_user_id then
    raise exception 'Account reference already belongs to another user' using errcode = '23505';
  end if;

  insert into public.subscription_account_links (
    user_id, provider, account_reference, updated_at
  ) values (
    p_user_id, p_provider, p_account_reference, now()
  )
  on conflict (user_id, provider) do update set
    account_reference = excluded.account_reference,
    updated_at = now()
  returning id into link_id;

  return link_id;
end;
$$;

revoke all on function public.register_subscription_account_link(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.register_subscription_account_link(uuid, text, text)
  to service_role;

create or replace function public.claim_subscription_provider_event(
  p_provider text,
  p_event_id text,
  p_event_type text,
  p_environment text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  claim_id uuid;
  current_status text;
  current_claimed_at timestamptz;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('subscription-event:' || p_provider || ':' || p_event_id, 0)
  );

  insert into public.subscription_provider_events (
    provider, event_id, event_type, environment
  ) values (
    p_provider, p_event_id, p_event_type, p_environment
  )
  on conflict (provider, event_id) do nothing
  returning id into claim_id;

  if claim_id is not null then
    return claim_id;
  end if;

  select id, processing_status, claimed_at
    into claim_id, current_status, current_claimed_at
  from public.subscription_provider_events
  where provider = p_provider and event_id = p_event_id;

  if current_status = 'completed' then
    return null;
  end if;
  if current_status = 'processing'
    and current_claimed_at > now() - interval '10 minutes' then
    return null;
  end if;

  update public.subscription_provider_events
  set processing_status = 'processing',
      claimed_at = now(),
      completed_at = null,
      error_code = null,
      updated_at = now()
  where id = claim_id;

  return claim_id;
end;
$$;

revoke all on function public.claim_subscription_provider_event(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.claim_subscription_provider_event(text, text, text, text)
  to service_role;

create or replace function public.complete_subscription_provider_event(p_claim_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  update public.subscription_provider_events
  set processing_status = 'completed',
      completed_at = now(),
      error_code = null,
      updated_at = now()
  where id = p_claim_id;
end;
$$;

revoke all on function public.complete_subscription_provider_event(uuid)
  from public, anon, authenticated;
grant execute on function public.complete_subscription_provider_event(uuid) to service_role;

create or replace function public.fail_subscription_provider_event(
  p_claim_id uuid,
  p_error_code text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  update public.subscription_provider_events
  set processing_status = 'failed',
      error_code = left(coalesce(p_error_code, 'processing_failed'), 100),
      updated_at = now()
  where id = p_claim_id;
end;
$$;

revoke all on function public.fail_subscription_provider_event(uuid, text)
  from public, anon, authenticated;
grant execute on function public.fail_subscription_provider_event(uuid, text) to service_role;

-- Preserve all existing Stripe-backed access. Rows without a persisted Stripe
-- subscription ID remain as legacy profile state until Stripe next reconciles.
insert into public.subscription_entitlements (
  user_id, provider, provider_subscription_id, provider_account_id,
  status, environment, last_verified_at, updated_at
)
select
  user_id,
  'stripe',
  stripe_subscription_id,
  stripe_customer_id,
  case
    when subscription_status in (
      'pending', 'trialing', 'active', 'grace_period', 'past_due', 'paused',
      'canceled', 'expired', 'revoked', 'unpaid', 'incomplete',
      'incomplete_expired', 'unknown'
    ) then subscription_status
    else 'unknown'
  end,
  'legacy',
  now(),
  now()
from public.user_profile
where stripe_subscription_id is not null
on conflict (provider, provider_subscription_id) do update set
  provider_account_id = excluded.provider_account_id,
  status = excluded.status,
  last_verified_at = excluded.last_verified_at,
  updated_at = now();

-- Biometric device credentials are independent of Supabase sessions so a
-- genuine sign-out does not revoke an explicitly enrolled device. The raw
-- credential never reaches this table: the server stores an HMAC digest only.
create table if not exists biometric_device_credentials (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  credential_digest text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists idx_biometric_device_credentials_user
on biometric_device_credentials(user_id);

alter table biometric_device_credentials enable row level security;
revoke all on table biometric_device_credentials from anon, authenticated;
grant select, insert, update, delete on table biometric_device_credentials to service_role;

-- Fixed-window rate-limit buckets. Both device identifiers and request IPs are
-- HMACed by the server before they are stored here.
create table if not exists biometric_auth_rate_limits (
  bucket_hash text primary key,
  window_started_at timestamptz not null default now(),
  attempt_count int not null default 0 check (attempt_count >= 0),
  updated_at timestamptz not null default now()
);

alter table biometric_auth_rate_limits enable row level security;
revoke all on table biometric_auth_rate_limits from anon, authenticated;
grant select, insert, update, delete on table biometric_auth_rate_limits to service_role;

-- Atomically consumes one attempt from a fixed-window bucket. Only the service
-- role used by the Dad Health backend may execute this function.
create or replace function public.consume_biometric_auth_rate_limit(
  p_bucket_hash text,
  p_limit int,
  p_window_seconds int
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  next_count int;
begin
  if p_bucket_hash is null or length(p_bucket_hash) = 0 then
    raise exception 'Rate-limit bucket is required';
  end if;
  if p_limit < 1 or p_window_seconds < 1 then
    raise exception 'Invalid rate-limit configuration';
  end if;

  insert into biometric_auth_rate_limits (
    bucket_hash,
    window_started_at,
    attempt_count,
    updated_at
  )
  values (p_bucket_hash, now(), 1, now())
  on conflict (bucket_hash) do update
  set
    window_started_at = case
      when biometric_auth_rate_limits.window_started_at <= now() - make_interval(secs => p_window_seconds)
        then now()
      else biometric_auth_rate_limits.window_started_at
    end,
    attempt_count = case
      when biometric_auth_rate_limits.window_started_at <= now() - make_interval(secs => p_window_seconds)
        then 1
      else biometric_auth_rate_limits.attempt_count + 1
    end,
    updated_at = now()
  returning attempt_count into next_count;

  return next_count <= p_limit;
end;
$$;

revoke all on function public.consume_biometric_auth_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.consume_biometric_auth_rate_limit(text, int, int) to service_role;

-- =========================
-- ONBOARDING QUESTIONNAIRE FIELDS (Phase 1-3)
-- =========================

-- Phase 1
alter table user_profile add column if not exists parent_type text;
alter table user_profile add column if not exists pronouns text;
alter table user_profile add column if not exists custody_arrangement text;
-- M2.1: new 4-option custody pattern (daily / split / weekends / varies) from the
-- mobile onboarding flow. The web Phase 1 flow keeps using custody_arrangement;
-- mobile writes BOTH (this column + a legacy-mapped value) so the two stay in sync.
alter table user_profile add column if not exists custody_pattern text;

-- arrays kept as jsonb (repo currently uses jsonb for goals/pillar_order)
alter table user_profile add column if not exists kids_ages jsonb default '[]'::jsonb;
alter table user_profile add column if not exists goals jsonb default '[]'::jsonb;

-- Phase 2
alter table user_profile add column if not exists challenge text;
alter table user_profile add column if not exists current_support text;
alter table user_profile add column if not exists dad_years text;

-- Pillars order already exists as jsonb in this repo
alter table user_profile add column if not exists pillar_order jsonb default '[]'::jsonb;

-- Phase 3
alter table user_profile add column if not exists notification_times jsonb default '[]'::jsonb;
alter table user_profile add column if not exists commitment text;

alter table user_profile add column if not exists phase2_complete boolean default false;
alter table user_profile add column if not exists phase3_complete boolean default false;

-- already exists but keep idempotent
alter table user_profile add column if not exists onboarding_complete boolean default false;

-- Day 30 callback
alter table user_profile add column if not exists day30_prompt_sent boolean default false;


-- user_streaks
create table if not exists user_streaks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null unique,
  streak_count int default 0,
  last_activity_date date,
  updated_at timestamptz default now()
);

-- daily_tasks
create table if not exists daily_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  title text not null,
  category text,
  status text default 'open',
  date date not null,
  created_at timestamptz default now(),
  unique(user_id, title, date)
);

-- weekly_challenges
create table if not exists weekly_challenges (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  participants_count int default 0,
  active boolean not null default false,
  created_at timestamptz default now()
);

update public.weekly_challenges
set active = false
where active is null;

alter table public.weekly_challenges
  alter column active set default false,
  alter column active set not null;

insert into weekly_challenges (title, description, participants_count, active) 
select 'Screen-free Sunday', 'Put the phone down for a full Sunday. Be fully present with your kids.', 0, true 
where not exists (select 1 from weekly_challenges);

-- Fix stale seed data if description was left as the hardcoded marketing copy
update weekly_challenges
set description = 'Put the phone down for a full Sunday. Be fully present with your kids.',
    participants_count = 0
where title = 'Screen-free Sunday'
  and description = '847 dads taking part';

with ranked_active as (
  select
    id,
    row_number() over (
      order by created_at desc nulls last, id desc
    ) as active_position
  from public.weekly_challenges
  where active is true
)
update public.weekly_challenges as challenge
set active = false
from ranked_active
where challenge.id = ranked_active.id
  and ranked_active.active_position > 1;

create unique index if not exists weekly_challenges_single_active_idx
on public.weekly_challenges ((1))
where active is true;

create or replace function public.set_active_weekly_challenge(
  p_challenge_id uuid,
  p_active boolean
)
returns setof public.weekly_challenges
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(
    hashtextextended('public.weekly_challenges.single_active', 0)
  );

  if not exists (
    select 1
    from public.weekly_challenges
    where id = p_challenge_id
  ) then
    return;
  end if;

  if p_active then
    update public.weekly_challenges
    set active = false
    where active is true
      and id <> p_challenge_id;
  end if;

  return query
  update public.weekly_challenges
  set active = p_active
  where id = p_challenge_id
  returning *;
end;
$$;

revoke all
on function public.set_active_weekly_challenge(uuid, boolean)
from public, anon, authenticated;

grant execute
on function public.set_active_weekly_challenge(uuid, boolean)
to service_role;

create table if not exists public.weekly_challenge_participants (
  challenge_id uuid not null references public.weekly_challenges(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  completed_at timestamptz,
  primary key (challenge_id, user_id)
);

alter table public.weekly_challenge_participants
  add column if not exists completed_at timestamptz;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'weekly_challenge_completion_after_join'
      and conrelid = 'public.weekly_challenge_participants'::regclass
  ) then
    alter table public.weekly_challenge_participants
      add constraint weekly_challenge_completion_after_join
      check (completed_at is null or completed_at >= joined_at);
  end if;
end;
$$;

create or replace function public.complete_weekly_challenge(
  p_challenge_id uuid
)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_completed_at timestamptz;
begin
  if v_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'authentication_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('public.weekly_challenges.single_active', 0)
  );

  select participant.completed_at
  into v_completed_at
  from public.weekly_challenge_participants as participant
  where participant.challenge_id = p_challenge_id
    and participant.user_id = v_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'challenge_not_joined';
  end if;

  if v_completed_at is not null then
    return v_completed_at;
  end if;

  if not exists (
    select 1
    from public.weekly_challenges as challenge
    where challenge.id = p_challenge_id
      and challenge.active is true
  ) then
    raise exception using
      errcode = 'P0001',
      message = 'challenge_not_active';
  end if;

  update public.weekly_challenge_participants
  set completed_at = now()
  where challenge_id = p_challenge_id
    and user_id = v_user_id
    and completed_at is null
  returning completed_at into v_completed_at;

  return v_completed_at;
end;
$$;

revoke all
on function public.complete_weekly_challenge(uuid)
from public, anon, authenticated, service_role;

grant execute
on function public.complete_weekly_challenge(uuid)
to authenticated;

update public.weekly_challenges as challenge
set participants_count = (
  select count(*)::integer
  from public.weekly_challenge_participants as participant
  where participant.challenge_id = challenge.id
);

alter table public.weekly_challenges
  alter column participants_count set default 0,
  alter column participants_count set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'weekly_challenges_participants_count_nonnegative'
      and conrelid = 'public.weekly_challenges'::regclass
  ) then
    alter table public.weekly_challenges
      add constraint weekly_challenges_participants_count_nonnegative
      check (participants_count >= 0);
  end if;
end;
$$;

create or replace function public.sync_weekly_challenge_participant_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    update public.weekly_challenges
    set participants_count = participants_count + 1
    where id = new.challenge_id;
    return new;
  end if;

  if tg_op = 'DELETE' then
    update public.weekly_challenges
    set participants_count = greatest(participants_count - 1, 0)
    where id = old.challenge_id;
    return old;
  end if;

  if old.challenge_id is distinct from new.challenge_id then
    update public.weekly_challenges
    set participants_count = greatest(participants_count - 1, 0)
    where id = old.challenge_id;

    update public.weekly_challenges
    set participants_count = participants_count + 1
    where id = new.challenge_id;
  end if;

  return new;
end;
$$;

revoke all
on function public.sync_weekly_challenge_participant_count()
from public, anon, authenticated;

drop trigger if exists sync_weekly_challenge_participant_count_on_membership
on public.weekly_challenge_participants;

create trigger sync_weekly_challenge_participant_count_on_membership
after insert or delete or update of challenge_id
on public.weekly_challenge_participants
for each row
execute function public.sync_weekly_challenge_participant_count();

alter table public.weekly_challenges enable row level security;

revoke all privileges
on table public.weekly_challenges
from anon, authenticated;

grant select
on table public.weekly_challenges
to anon, authenticated;

do $$
declare
  existing_policy record;
begin
  for existing_policy in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'weekly_challenges'
  loop
    execute format(
      'drop policy %I on public.weekly_challenges',
      existing_policy.policyname
    );
  end loop;
end;
$$;

create policy "Clients can read active weekly challenge"
on public.weekly_challenges
for select
to anon, authenticated
using (active is true);

alter table public.weekly_challenge_participants enable row level security;

revoke all privileges
on table public.weekly_challenge_participants
from anon, authenticated;

grant select, delete
on table public.weekly_challenge_participants
to authenticated;

grant insert (challenge_id, user_id)
on table public.weekly_challenge_participants
to authenticated;

drop policy if exists "Users can read own weekly challenge participation"
on public.weekly_challenge_participants;

create policy "Users can read own weekly challenge participation"
on public.weekly_challenge_participants
for select
to authenticated
using (auth.uid() = user_id);

drop policy if exists "Users can join active weekly challenge"
on public.weekly_challenge_participants;

create policy "Users can join active weekly challenge"
on public.weekly_challenge_participants
for insert
to authenticated
with check (
  auth.uid() = user_id
  and exists (
    select 1
    from public.weekly_challenges as challenge
    where challenge.id = weekly_challenge_participants.challenge_id
      and challenge.active is true
  )
);

drop policy if exists "Users can leave own weekly challenge"
on public.weekly_challenge_participants;

create policy "Users can leave own weekly challenge"
on public.weekly_challenge_participants
for delete
to authenticated
using (
  auth.uid() = user_id
  and completed_at is null
  and exists (
    select 1
    from public.weekly_challenges as challenge
    where challenge.id = weekly_challenge_participants.challenge_id
      and challenge.active is true
  )
);

-- meal_plans
create table if not exists meal_plans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  day text,
  name text,
  kcal int,
  created_at timestamptz default now(),
  unique(user_id, day)
);

alter table meal_plans
  add column if not exists source text default 'user_custom',
  add column if not exists grocery_list jsonb,
  add column if not exists preferences jsonb,
  add column if not exists adults int default 1,
  add column if not exists plan jsonb;

alter table meal_plans
  alter column day drop not null,
  alter column name drop not null,
  alter column kcal drop not null;

-- body_metrics
create table if not exists body_metrics (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  metric_type text not null,
  value numeric not null,
  weight_kg numeric not null,
  recorded_at timestamptz not null,
  created_at timestamptz default now()
);

-- Allow non-weight activity metrics such as active_mins.
alter table body_metrics
  alter column weight_kg drop not null;

-- source of the metric (manual entry vs wearable sync)
alter table body_metrics
  add column if not exists source text not null default 'manual';

-- journal_entries
create table if not exists journal_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  content text not null,
  mood_value int not null,
  tag text,
  created_at timestamptz default now()
);

alter table journal_entries add column if not exists prompt text;

-- therapists
create table if not exists therapists (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  spec text,
  availability text,
  price_per_hour numeric not null
);

-- milestones
create table if not exists milestones (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  date date not null,
  text text not null,
  tag text not null,
  photo_url text,
  created_at timestamptz default now()
);

alter table milestones add column if not exists photo_url text;

-- dad_dates
create table if not exists dad_dates (
  id uuid primary key default gen_random_uuid(),
  icon text not null,
  name text not null,
  age_range text not null,
  budget text not null,
  duration_minutes int not null,
  time_of_day text
);

alter table dad_dates
add column if not exists source text default 'admin';

alter table dad_dates
add column if not exists booking_url text;

alter table dad_dates
add column if not exists address text;

alter table dad_dates
add column if not exists requires_booking boolean default false;


-- dad_day_searches 
create table if not exists dad_day_searches (
  id uuid primary key default gen_random_uuid(),

  user_id uuid references auth.users(id) on delete cascade not null,

  budget text not null check (
    budget in ('free', 'under_20', 'over_20')
  ),

  radius int not null default 20,

  child_age text not null check (
    child_age in ('toddler', 'primary', 'teen')
  ),

  result_count int default 0,

  searched_at timestamptz default now()
);

-- cook together recipes
create table if not exists recipes (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  difficulty text not null check (difficulty in ('easy', 'medium')),
  age_min int not null check (age_min >= 0),
  prep_mins int not null check (prep_mins > 0),
  ingredients jsonb not null default '[]'::jsonb,
  steps jsonb not null default '[]'::jsonb,
  cook_together boolean not null default true,
  image_url text,
  created_at timestamptz default now()
);

-- One Admin-selected Free Cook Together recipe per Monday-starting week.
create table if not exists free_weekly_recipe_assignments (
  week_start date primary key check (extract(isodow from week_start) = 1),
  recipe_id uuid not null references recipes(id) on delete restrict,
  created_at timestamptz not null default now()
);

create table if not exists user_saved_recipes (
  user_id uuid references auth.users(id) on delete cascade not null,
  recipe_id uuid references recipes(id) on delete cascade not null,
  saved_at timestamptz not null default now(),
  primary key (user_id, recipe_id)
);

create table if not exists bond_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  recipe_id uuid references recipes(id) on delete set null,
  activity_type text not null,
  quality int not null check (quality between 1 and 5),
  minutes int,
  created_at timestamptz default now()
);

-- posts
create table if not exists posts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  content text not null,
  tag text not null,
  anonymous boolean default false,
  author_initials text,
  author_name text,
  author_meta text,
  created_at timestamptz default now()
);

create table if not exists anonymous_post_owners (
  post_id uuid primary key references posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table anonymous_post_owners enable row level security;

drop policy if exists "Users can read own anonymous post ownership" on anonymous_post_owners;
create policy "Users can read own anonymous post ownership"
on anonymous_post_owners for select to authenticated
using (auth.uid() = user_id);

create or replace function public.capture_anonymous_post_owner()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.anonymous is true and new.user_id is null and auth.uid() is not null then
    insert into public.anonymous_post_owners (post_id, user_id)
    values (new.id, auth.uid()) on conflict (post_id) do nothing;
  end if;
  return new;
end;
$$;

drop trigger if exists capture_anonymous_post_owner_on_insert on posts;
create trigger capture_anonymous_post_owner_on_insert
after insert on posts for each row execute function public.capture_anonymous_post_owner();

create or replace function public.delete_own_community_post(p_post_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare deleted_count integer;
begin
  if auth.uid() is null then return false; end if;
  delete from public.posts p where p.id = p_post_id and (
    p.user_id = auth.uid() or exists (
      select 1 from public.anonymous_post_owners apo
      where apo.post_id = p.id and apo.user_id = auth.uid()
    )
  );
  get diagnostics deleted_count = row_count;
  return deleted_count > 0;
end;
$$;

-- likes
create table if not exists likes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  post_id uuid references posts(id) on delete cascade not null,
  created_at timestamptz default now(),
  unique(user_id, post_id)
);

-- comments (parent_id null = top-level; parent_id = comment.id = one-level reply)
create table if not exists comments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  post_id uuid references posts(id) on delete cascade not null,
  parent_id uuid references comments(id) on delete cascade,
  content text not null,
  anonymous boolean default false,
  created_at timestamptz default now()
);

-- saved posts (bookmarks)
create table if not exists saved_posts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  post_id uuid references posts(id) on delete cascade not null,
  created_at timestamptz default now(),
  unique(user_id, post_id)
);

-- circles
create table if not exists circles (
  id uuid primary key default gen_random_uuid(),
  icon text not null,
  name text not null,
  members_count int default 0,
  description text
);

-- user_circles
create table if not exists user_circles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  circle_id uuid references circles(id) on delete cascade not null,
  joined_at timestamptz default now(),
  unique(user_id, circle_id)
);

create or replace function public.sync_circle_member_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    update public.circles
    set members_count = coalesce(members_count, 0) + 1
    where id = new.circle_id;
    return new;
  end if;

  if tg_op = 'DELETE' then
    update public.circles
    set members_count = greatest(coalesce(members_count, 0) - 1, 0)
    where id = old.circle_id;
    return old;
  end if;

  if old.circle_id is distinct from new.circle_id then
    update public.circles
    set members_count = greatest(coalesce(members_count, 0) - 1, 0)
    where id = old.circle_id;

    update public.circles
    set members_count = coalesce(members_count, 0) + 1
    where id = new.circle_id;
  end if;

  return new;
end;
$$;

drop trigger if exists sync_circle_member_count_on_membership on public.user_circles;

create trigger sync_circle_member_count_on_membership
after insert or delete or update of circle_id
on public.user_circles
for each row
execute function public.sync_circle_member_count();

alter table public.circles enable row level security;

revoke all privileges
on table public.circles
from anon, authenticated;

grant select
on table public.circles
to anon, authenticated;

drop policy if exists "Anyone can read circles"
on public.circles;

create policy "Anyone can read circles"
on public.circles
for select
to anon, authenticated
using (true);

-- badges
create table if not exists badges (
  id uuid primary key default gen_random_uuid(),
  icon text not null,
  name text not null
);

-- earned_badges
create table if not exists earned_badges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  badge_id uuid references badges(id) on delete cascade not null,
  earned_at timestamptz default now(),
  unique(user_id, badge_id)
);

-- =========================
-- NOTIFICATIONS (OneSignal)
-- =========================

-- Supported notification types
-- (kept as text for flexibility; constrained to known values)
-- - morning_checkin
-- - bedtime_story
-- - workout_window
-- - weekly_score
-- - streak_at_risk
-- - weekly_challenge
-- - journal_prompt
-- - milestone_anniversary
-- - community_reply
-- - co_parent_event_added
-- - present_dad_mode_complete

create table if not exists notification_preferences (
  user_id uuid references auth.users(id) on delete cascade not null,
  notification_type text not null,
  enabled boolean not null default false,
  -- Local time in the dad's timezone. Only used for user-set time notifications.
  send_time time,
  created_at timestamptz default now(),
  primary key (user_id, notification_type),
  constraint notification_preferences_type_chk check (notification_type in (
    'morning_checkin',
    'bedtime_story',
    'workout_window',
    'weekly_score',
    'streak_at_risk',
    'weekly_challenge',
    'journal_prompt',
    'milestone_anniversary',
    'community_reply',
    'co_parent_event_added',
    'present_dad_mode_complete'
  ))
);

create table if not exists notification_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  type text not null,
  sent_at timestamptz not null default now(),
  opened boolean not null default false,
  constraint notification_log_type_chk check (type in (
    'morning_checkin',
    'bedtime_story',
    'workout_window',
    'weekly_score',
    'streak_at_risk',
    'weekly_challenge',
    'journal_prompt',
    'milestone_anniversary',
    'community_reply',
    'co_parent_event_added',
    'present_dad_mode_complete'
  ))
);

-- Existing environments need their original constraints replaced; CREATE TABLE IF
-- NOT EXISTS does not update a check constraint on an already-created table.
alter table notification_preferences drop constraint if exists notification_preferences_type_chk;
alter table notification_preferences add constraint notification_preferences_type_chk check (notification_type in (
  'morning_checkin', 'bedtime_story', 'workout_window', 'weekly_score',
  'streak_at_risk', 'weekly_challenge', 'journal_prompt', 'milestone_anniversary',
  'community_reply', 'co_parent_event_added', 'present_dad_mode_complete'
));
alter table notification_log drop constraint if exists notification_log_type_chk;
alter table notification_log add constraint notification_log_type_chk check (type in (
  'morning_checkin', 'bedtime_story', 'workout_window', 'weekly_score',
  'streak_at_risk', 'weekly_challenge', 'journal_prompt', 'milestone_anniversary',
  'community_reply', 'co_parent_event_added', 'present_dad_mode_complete'
));

create table if not exists present_dad_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  started_at timestamptz not null default now(),
  ends_at timestamptz not null,
  status text not null default 'active' check (status in ('active', 'cancelled', 'completed')),
  completed_at timestamptz,
  completed_duration_seconds integer,
  completion_acknowledged_at timestamptz,
  notification_attempted_at timestamptz,
  notification_sent_at timestamptz,
  constraint present_dad_duration_valid check (completed_duration_seconds is null or completed_duration_seconds between 0 and 3600)
);

create table if not exists public.present_dad_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  intro_seen_at timestamptz not null default now()
);
alter table public.present_dad_preferences enable row level security;
drop policy if exists present_dad_preferences_select_own on public.present_dad_preferences;
create policy present_dad_preferences_select_own on public.present_dad_preferences
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists present_dad_preferences_insert_own on public.present_dad_preferences;
create policy present_dad_preferences_insert_own on public.present_dad_preferences
  for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists present_dad_preferences_update_own on public.present_dad_preferences;
create policy present_dad_preferences_update_own on public.present_dad_preferences
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

create unique index if not exists idx_present_dad_one_active_per_user
on present_dad_sessions(user_id) where status = 'active';
create index if not exists idx_present_dad_due
on present_dad_sessions(status, ends_at);
create index if not exists idx_present_dad_unacknowledged
  on public.present_dad_sessions(user_id, completed_at desc)
  where status = 'completed' and completion_acknowledged_at is null;

create or replace function public.present_dad_session_counts_toward_score(p_duration_seconds integer)
returns boolean language sql immutable parallel safe
as $$ select coalesce(p_duration_seconds >= 300, false) $$;

create or replace function public.enforce_present_dad_session_timing()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.started_at := statement_timestamp();
    new.ends_at := new.started_at + interval '60 minutes';
    new.status := 'active';
    new.completed_at := null;
    new.completed_duration_seconds := null;
    new.completion_acknowledged_at := null;
    new.notification_attempted_at := null;
    new.notification_sent_at := null;
    return new;
  end if;

  if new.user_id is distinct from old.user_id
    or new.started_at is distinct from old.started_at
    or new.ends_at is distinct from old.ends_at then
    raise exception 'Present Dad session identity and timing cannot be changed';
  end if;

  if old.status <> 'active' then
    if new.status is distinct from old.status
      or new.completed_at is distinct from old.completed_at
      or new.completed_duration_seconds is distinct from old.completed_duration_seconds then
      raise exception 'Finished Present Dad session results cannot be changed';
    end if;
    return new;
  end if;

  if new.status = 'active' then
    if new.completed_at is not null or new.completed_duration_seconds is not null then
      raise exception 'Active Present Dad sessions cannot have completion data';
    end if;
    return new;
  end if;
  if new.status not in ('cancelled', 'completed') then raise exception 'Invalid Present Dad session status transition'; end if;
  new.completed_duration_seconds := greatest(0, least(3600, floor(extract(epoch from (statement_timestamp() - old.started_at)))::integer));
  if new.status = 'completed' and public.present_dad_session_counts_toward_score(new.completed_duration_seconds) then
    new.completed_at := statement_timestamp();
  else
    new.status := 'cancelled';
    new.completed_at := null;
    new.notification_attempted_at := null;
    new.notification_sent_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists enforce_present_dad_session_timing on present_dad_sessions;
create trigger enforce_present_dad_session_timing
before insert or update on present_dad_sessions
for each row execute function public.enforce_present_dad_session_timing();

alter table present_dad_sessions enable row level security;
drop policy if exists "Users can CRUD own present_dad_sessions" on present_dad_sessions;
drop policy if exists "Users can cancel own present_dad_sessions" on present_dad_sessions;
drop policy if exists "Users can read own present_dad_sessions" on present_dad_sessions;
create policy "Users can read own present_dad_sessions"
on present_dad_sessions for select
using (auth.uid() = user_id);
drop policy if exists "Users can start own present_dad_sessions" on present_dad_sessions;
create policy "Users can start own present_dad_sessions"
on present_dad_sessions for insert
with check (
  auth.uid() = user_id
  and status = 'active'
  and completed_at is null
  and notification_attempted_at is null
  and notification_sent_at is null
);
revoke all on public.present_dad_preferences from public, anon, authenticated;
grant select, insert, update on public.present_dad_preferences to authenticated;
grant all on public.present_dad_preferences to service_role;
revoke all on public.present_dad_sessions from public, anon, authenticated;
grant select, insert on public.present_dad_sessions to authenticated;
grant all on public.present_dad_sessions to service_role;

create or replace function public.finish_present_dad_session(p_session_id uuid)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare v_user_id uuid := auth.uid(); v_session public.present_dad_sessions%rowtype;
begin
  if v_user_id is null then raise exception using errcode = '42501', message = 'Not authenticated'; end if;
  update public.present_dad_sessions set status = 'completed'
  where id = p_session_id and user_id = v_user_id and status = 'active'
  returning * into v_session;
  if not found then
    select * into v_session from public.present_dad_sessions
    where id = p_session_id and user_id = v_user_id and status in ('completed', 'cancelled');
    if not found then raise exception using errcode = 'P0002', message = 'Present Dad session not found'; end if;
  end if;
  return to_jsonb(v_session);
end;
$$;
revoke all on function public.finish_present_dad_session(uuid) from public, anon;
grant execute on function public.finish_present_dad_session(uuid) to authenticated, service_role;

create or replace function public.acknowledge_present_dad_completion(p_session_id uuid)
returns boolean language plpgsql security definer set search_path = public
as $$
declare v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception using errcode = '42501', message = 'Not authenticated'; end if;
  update public.present_dad_sessions set completion_acknowledged_at = coalesce(completion_acknowledged_at, statement_timestamp())
  where id = p_session_id and user_id = v_user_id and status = 'completed';
  return found;
end;
$$;
revoke all on function public.acknowledge_present_dad_completion(uuid) from public, anon;
grant execute on function public.acknowledge_present_dad_completion(uuid) to authenticated;

create table if not exists notification_delivery_claims (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  type text not null,
  local_day date not null,
  event_key text not null default 'scheduled',
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  provider_message_id text,
  constraint notification_delivery_claims_type_chk check (type in (
    'morning_checkin', 'bedtime_story', 'workout_window', 'weekly_score',
    'streak_at_risk', 'weekly_challenge', 'journal_prompt', 'milestone_anniversary',
    'community_reply', 'co_parent_event_added', 'present_dad_mode_complete'
  ))
);

alter table notification_delivery_claims drop constraint if exists notification_delivery_claims_type_chk;
alter table notification_delivery_claims add constraint notification_delivery_claims_type_chk check (type in (
  'morning_checkin', 'bedtime_story', 'workout_window', 'weekly_score',
  'streak_at_risk', 'weekly_challenge', 'journal_prompt', 'milestone_anniversary',
  'community_reply', 'co_parent_event_added', 'present_dad_mode_complete'
));

-- Event-driven notifications need one claim per source record, while scheduled
-- notifications retain their existing one-per-type/day identity.
alter table notification_delivery_claims add column if not exists event_key text;
update notification_delivery_claims
set event_key = 'scheduled'
where event_key is null or btrim(event_key) = '';
alter table notification_delivery_claims alter column event_key set default 'scheduled';
alter table notification_delivery_claims alter column event_key set not null;
alter table notification_delivery_claims
drop constraint if exists notification_delivery_claims_user_id_type_local_day_key;
create unique index if not exists idx_notification_delivery_claims_identity
on notification_delivery_claims(user_id, type, local_day, event_key);

alter table notification_log
add column if not exists delivery_claim_id uuid references notification_delivery_claims(id) on delete set null;

create index if not exists idx_notification_delivery_claims_user_day
on notification_delivery_claims(user_id, local_day);
create unique index if not exists idx_notification_log_delivery_claim_unique
on notification_log(delivery_claim_id) where delivery_claim_id is not null;

create index if not exists idx_notification_log_user_sent_at on notification_log(user_id, sent_at desc);
create index if not exists idx_notification_log_user_type_sent_at on notification_log(user_id, type, sent_at desc);

alter table notification_preferences enable row level security;
alter table notification_log enable row level security;
alter table notification_delivery_claims enable row level security;

-- Users can manage their own preferences (opt-in, configurable settings)
drop policy if exists "Users can CRUD own notification_preferences" on notification_preferences;
create policy "Users can CRUD own notification_preferences"
on notification_preferences
for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

-- Intentionally no client policies for notification_log.
-- Writes should happen server-side using the service role key.

revoke all on table notification_log from public, anon, authenticated;
revoke all on table notification_delivery_claims from public, anon, authenticated;
grant select, insert, update, delete on table notification_log to service_role;
grant select, insert, update, delete on table notification_delivery_claims to service_role;

-- Atomically reserve a notification slot. The per-user advisory lock makes the
-- daily cap and per-type suppression safe across concurrent cron/webhook runs.
-- The UUID is also used as OneSignal's idempotency key.
create or replace function public.claim_notification_delivery(
  p_user_id uuid,
  p_type text,
  p_timezone text,
  p_event_key text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  time_zone text := coalesce(nullif(p_timezone, ''), 'UTC');
  claim_event_key text := coalesce(nullif(btrim(p_event_key), ''), 'scheduled');
  claim_local_day date;
  existing_claim record;
  reserved_today int;
  legacy_sent_today int;
  claim_id uuid;
begin
  begin
    claim_local_day := (now() at time zone time_zone)::date;
  exception when invalid_parameter_value then
    time_zone := 'UTC';
    claim_local_day := (now() at time zone time_zone)::date;
  end;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  select id, completed_at into existing_claim
  from public.notification_delivery_claims
  where user_id = p_user_id
    and type = p_type
    and notification_delivery_claims.local_day = claim_local_day
    and notification_delivery_claims.event_key = claim_event_key;

  if found then
    if existing_claim.completed_at is not null then return null; end if;
    return existing_claim.id;
  end if;

  select count(*) into reserved_today
  from public.notification_delivery_claims c
  where c.user_id = p_user_id and c.local_day = claim_local_day;

  select count(*) into legacy_sent_today
  from public.notification_log l
  where l.user_id = p_user_id
    and l.delivery_claim_id is null
    and (l.sent_at at time zone time_zone)::date = claim_local_day;

  if reserved_today + legacy_sent_today >= 3 then return null; end if;

  insert into public.notification_delivery_claims (user_id, type, local_day, event_key)
  values (p_user_id, p_type, claim_local_day, claim_event_key)
  returning id into claim_id;

  return claim_id;
end;
$$;

-- Backward-compatible scheduled wrapper. Existing server instances can keep
-- calling the original three-argument RPC during deployment.
create or replace function public.claim_notification_delivery(
  p_user_id uuid,
  p_type text,
  p_timezone text
)
returns uuid
language sql
security definer
set search_path = public
as $$
  select public.claim_notification_delivery(
    p_user_id,
    p_type,
    p_timezone,
    'scheduled'
  );
$$;

-- A notification is recorded as sent only after OneSignal returns a message ID.
create or replace function public.complete_notification_delivery(
  p_claim_id uuid,
  p_provider_message_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed record;
begin
  select id, user_id, type, completed_at into claimed
  from public.notification_delivery_claims
  where id = p_claim_id
  for update;

  if not found then return false; end if;
  if claimed.completed_at is not null then return true; end if;
  if nullif(p_provider_message_id, '') is null then return false; end if;

  insert into public.notification_log (user_id, type, sent_at, opened, delivery_claim_id)
  values (claimed.user_id, claimed.type, now(), false, claimed.id)
  on conflict do nothing;

  update public.notification_delivery_claims
  set completed_at = now(), provider_message_id = p_provider_message_id
  where id = claimed.id;

  return true;
end;
$$;

drop function if exists public.log_notification_if_allowed(uuid, text, text);
revoke all on function public.claim_notification_delivery(uuid, text, text) from public, anon, authenticated;
revoke all on function public.claim_notification_delivery(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.complete_notification_delivery(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_notification_delivery(uuid, text, text) to service_role;
grant execute on function public.claim_notification_delivery(uuid, text, text, text) to service_role;
grant execute on function public.complete_notification_delivery(uuid, text) to service_role;

-- =========================
-- FUNCTIONS
-- =========================

-- streak logic
create or replace function update_streak(p_user_id uuid)
returns void
language plpgsql
as $$
declare
  last_date date;
begin
  select last_activity_date into last_date
  from user_streaks
  where user_id = p_user_id;

  if last_date = current_date then return; end if;

  if last_date = current_date - interval '1 day' then
    update user_streaks
    set streak_count = streak_count + 1,
        last_activity_date = current_date,
        updated_at = now()
    where user_id = p_user_id;
  else
    update user_streaks
    set streak_count = 1,
        last_activity_date = current_date,
        updated_at = now()
    where user_id = p_user_id;
  end if;
end;
$$;

-- check-in logic
create or replace function handle_daily_checkin(
  p_user_id uuid,
  p_mood int,
  p_sleep numeric
)
returns void
language plpgsql
as $$
begin
  insert into mood_logs (user_id, date, mood_value)
  values (p_user_id, current_date, p_mood)
  on conflict (user_id, date)
  do update set mood_value = excluded.mood_value;

  insert into sleep_logs (user_id, date, hours)
  values (p_user_id, current_date, p_sleep)
  on conflict (user_id, date)
  do update set hours = excluded.hours;

  perform update_streak(p_user_id);
end;
$$;

-- complete task
create or replace function complete_task(
  p_user_id uuid,
  p_title text
)
returns void
language plpgsql
as $$
begin
  insert into daily_tasks (user_id, title, date, status)
  values (p_user_id, p_title, current_date, 'done')
  on conflict (user_id, title, date)
  do update set status = 'done';
end;
$$;

-- =========================
-- CO-PARENTING (shared custody calendar)
-- Defined before VIEWS because dad_score_view references co_parenting_schedules.
-- =========================

-- A dad's custody schedule, optionally linked to an invited co-parent account.
-- user_id            = the Dad Health user (owner) who controls the schedule
-- co_parent_user_id  = the invited co-parent's auth user (null until they accept)
-- custody_dates      = the set of dates the dad has custody
create table if not exists co_parenting_schedules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  co_parent_user_id uuid references auth.users(id) on delete set null,
  custody_dates date[] not null default '{}',
  created_at timestamptz default now()
);

-- Calendar events attached to a schedule (custody / handover / school).
-- notes is the short handover/event note visible to both parties.
create table if not exists co_parenting_events (
  id uuid primary key default gen_random_uuid(),
  schedule_id uuid references co_parenting_schedules(id) on delete cascade not null,
  event_date date not null,
  event_type text not null check (event_type in ('custody', 'handover', 'school')),
  notes text,
  created_at timestamptz default now()
);

-- Event-driven push bridge. Configure the deployed database with the full
-- backend endpoint and the same secret as NOTIFICATION_WEBHOOK_SECRET:
-- alter database postgres set app.settings.notification_webhook_url =
--   'https://www.dadhealth.co.uk/api/notifications/events';
-- alter database postgres set app.settings.notification_webhook_secret = '...';
create or replace function public.invoke_notification_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  webhook_url text := nullif(current_setting('app.settings.notification_webhook_url', true), '');
  webhook_secret text := nullif(current_setting('app.settings.notification_webhook_secret', true), '');
  notification_type text;
  request_id bigint;
begin
  if webhook_url is null or webhook_secret is null then
    raise warning 'Skipping notification event: webhook URL or secret is not configured';
    return new;
  end if;

  notification_type := case tg_table_name
    when 'comments' then 'community_reply'
    when 'co_parenting_events' then 'co_parent_event_added'
    else null
  end;
  if notification_type is null then return new; end if;

  select net.http_post(
    url := webhook_url,
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || webhook_secret
    ),
    body := jsonb_build_object(
      'type', notification_type,
      'record_id', new.id,
      'actor_user_id', auth.uid()
    )
  ) into request_id;
  raise log 'Queued notification event type %, record %, pg_net request %', notification_type, new.id, request_id;
  return new;
end;
$$;

drop trigger if exists notify_community_reply_on_insert on comments;
create trigger notify_community_reply_on_insert
after insert on comments for each row execute function public.invoke_notification_event();

drop trigger if exists notify_co_parent_event_on_insert on co_parenting_events;
create trigger notify_co_parent_event_on_insert
after insert on co_parenting_events for each row execute function public.invoke_notification_event();

-- user_profile: link to an invited co-parent account (nullable FK to users.id).
alter table user_profile add column if not exists co_parent_id uuid references auth.users(id) on delete set null;

create index if not exists idx_co_parenting_schedules_user on co_parenting_schedules(user_id);
create index if not exists idx_co_parenting_schedules_co_parent on co_parenting_schedules(co_parent_user_id);
create index if not exists idx_co_parenting_events_schedule on co_parenting_events(schedule_id, event_date);

alter table co_parenting_schedules enable row level security;
alter table co_parenting_events enable row level security;

-- =========================
-- VIEWS
-- =========================

-- Canonical pillar score calculation for a non-overlapping time period. The
-- caller supplies both date bounds (daily logs) and timestamp bounds (events).
create or replace function public.calculate_dad_score_period(
  p_user_id uuid,
  p_start_date date,
  p_end_date date,
  p_start_time timestamptz,
  p_end_time timestamptz
)
returns table (
  mind_score numeric,
  body_score numeric,
  bond_score numeric,
  mind_has_data boolean,
  body_has_data boolean,
  bond_has_data boolean
)
language sql
stable
security invoker
set search_path = public
as $$
  select
    coalesce((
      select avg(
        case
          when m.stress_level is null then m.mood_value * 25.0
          else ((m.mood_value * 25.0) + ((5 - m.stress_level) * 25.0)) / 2.0
        end
      )
      from public.mood_logs m
      where m.user_id = p_user_id
        and m.date >= p_start_date
        and m.date < p_end_date
    ), 0) as mind_score,

    least(
      coalesce((
        select count(*) * 8
        from public.workout_sessions w
        where w.user_id = p_user_id
          and w.performed_at >= p_start_time
          and w.performed_at < p_end_time
      ), 0)
      +
      coalesce((
        select least(avg(s.hours) / 8 * 30, 30)
        from public.sleep_logs s
        where s.user_id = p_user_id
          and s.date >= p_start_date
          and s.date < p_end_date
      ), 0)
      +
      coalesce((
        select least(avg(bm.value) / 10000 * 20, 20)
        from public.body_metrics bm
        where bm.user_id = p_user_id
          and bm.metric_type = 'steps'
          and bm.recorded_at >= p_start_time
          and bm.recorded_at < p_end_time
      ), 0)
      +
      coalesce((
        select least(avg(bm.value) / 30 * 10, 10)
        from public.body_metrics bm
        where bm.user_id = p_user_id
          and bm.metric_type = 'active_mins'
          and bm.recorded_at >= p_start_time
          and bm.recorded_at < p_end_time
      ), 0),
      100
    ) as body_score,

    least(
      coalesce((
        select count(*) * 15
        from public.journal_entries j
        where j.user_id = p_user_id
          and j.created_at >= p_start_time
          and j.created_at < p_end_time
      ), 0)
      +
      coalesce((
        select sum(
          case
            when not exists (
              select 1
              from public.co_parenting_schedules s
              where s.user_id = p_user_id
            ) then bl.quality * 5
            when bl.created_at::date = any (
              select unnest(s.custody_dates)
              from public.co_parenting_schedules s
              where s.user_id = p_user_id
            ) then bl.quality * 5
            else bl.quality * 2
          end
        )
        from public.bond_logs bl
        where bl.user_id = p_user_id
          and bl.created_at >= p_start_time
          and bl.created_at < p_end_time
      ), 0)
      +
      coalesce((
        select count(*) * 15
        from public.present_dad_sessions pds
        where pds.user_id = p_user_id
          and pds.status = 'completed'
          and pds.completed_at >= p_start_time
          and pds.completed_at < p_end_time
      ), 0),
      100
    ) as bond_score,

    exists (
      select 1
      from public.mood_logs m
      where m.user_id = p_user_id
        and m.date >= p_start_date
        and m.date < p_end_date
    ) as mind_has_data,

    exists (
      select 1
      from public.workout_sessions w
      where w.user_id = p_user_id
        and w.performed_at >= p_start_time
        and w.performed_at < p_end_time
    ) or exists (
      select 1
      from public.sleep_logs s
      where s.user_id = p_user_id
        and s.date >= p_start_date
        and s.date < p_end_date
    ) or exists (
      select 1
      from public.body_metrics bm
      where bm.user_id = p_user_id
        and bm.metric_type in ('steps', 'active_mins')
        and bm.recorded_at >= p_start_time
        and bm.recorded_at < p_end_time
    ) as body_has_data,

    exists (
      select 1
      from public.journal_entries j
      where j.user_id = p_user_id
        and j.created_at >= p_start_time
        and j.created_at < p_end_time
    ) or exists (
      select 1
      from public.bond_logs bl
      where bl.user_id = p_user_id
        and bl.created_at >= p_start_time
        and bl.created_at < p_end_time
    ) or exists (
      select 1
      from public.present_dad_sessions pds
      where pds.user_id = p_user_id
        and pds.status = 'completed'
        and pds.completed_at >= p_start_time
        and pds.completed_at < p_end_time
    ) as bond_has_data;
$$;

revoke all on function public.calculate_dad_score_period(uuid, date, date, timestamptz, timestamptz) from public;
grant execute on function public.calculate_dad_score_period(uuid, date, date, timestamptz, timestamptz) to authenticated, service_role;

-- This intentionally replaces the old inclusive `current_date - 7` Mind window,
-- which could span eight calendar dates. The current and previous windows are
-- exact, adjacent, non-overlapping seven-day periods.
-- Base on public.user_profile (not auth.users) and use SECURITY INVOKER so RLS of the
-- querying authenticated user applies. Exposed to authenticated clients and service-role reads.
create or replace function public.is_dad_score_baseline_available(
  p_created_at timestamptz,
  p_effective_week_start date,
  p_current_week_start date
)
returns boolean
language sql
stable
set search_path = pg_catalog, public
as $$
  select p_current_week_start > greatest(
    p_effective_week_start,
    coalesce(
      date_trunc('week', p_created_at)::date
        + case when extract(isodow from p_created_at) = 1 then 0 else 7 end,
      p_effective_week_start
    )
  );
$$;

revoke all on function public.is_dad_score_baseline_available(timestamptz, date, date) from public, anon;
grant execute on function public.is_dad_score_baseline_available(timestamptz, date, date) to authenticated, service_role;

create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when previous_scores.mind_has_data then previous_scores.mind_score end as previous_mind_score,
  case when previous_scores.body_has_data then previous_scores.body_score end as previous_body_score,
  case when previous_scores.bond_has_data then previous_scores.bond_score end as previous_bond_score,
  case when previous_scores.mind_has_data then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when previous_scores.body_has_data then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when previous_scores.bond_has_data then current_scores.bond_score - previous_scores.bond_score end as bond_week_change
from public.user_profile p
cross join lateral public.calculate_dad_score_period(
  p.user_id,
  current_date - 6,
  current_date + 1,
  now() - interval '7 days',
  now()
) current_scores
cross join lateral public.calculate_dad_score_period(
  p.user_id,
  current_date - 13,
  current_date - 6,
  now() - interval '14 days',
  now() - interval '7 days'
) previous_scores;

create or replace view dashboard_view
  with (security_invoker = true)
as
select 
  p.user_id,
  m.mood_value,
  s.hours as sleep_hours,
  st.streak_count,
  (
    select count(*) 
    from workout_sessions w 
    where w.user_id = p.user_id 
    and w.performed_at::date = current_date
  ) as today_workouts
from public.user_profile p
left join mood_logs m on m.user_id = p.user_id and m.date = current_date
left join sleep_logs s on s.user_id = p.user_id and s.date = current_date
left join user_streaks st on st.user_id = p.user_id;

-- =========================
-- TRIGGERS
-- =========================

create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
as $$
declare
  default_client_id uuid := '00000000-0000-0000-0000-000000000001'::uuid;
  signup_client_id uuid;
  final_client_id uuid;
begin
  -- Resolve client_id: from signup metadata, or default if it exists, else null
  signup_client_id := (new.raw_user_meta_data->>'client_id')::uuid;
  if signup_client_id is not null then
    final_client_id := signup_client_id;
  else
    select id into final_client_id from public.clients where id = default_client_id limit 1;
  end if;

  insert into public.user_profile (user_id, client_id) values (new.id, final_client_id);
  insert into public.user_streaks (user_id, streak_count) values (new.id, 0);
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function handle_new_user();

-- =========================
-- INDEXES
-- =========================

create index if not exists idx_mood_user_date on mood_logs(user_id, date);
create index if not exists idx_sleep_user_date on sleep_logs(user_id, date);
create index if not exists idx_workout_user on workout_sessions(user_id);
create index if not exists idx_workouts_source_created on workouts(source, created_at desc);
create index if not exists idx_workouts_user_created on workouts(user_id, created_at desc);
create index if not exists free_weekly_workout_assignments_workout_id_idx on free_weekly_workout_assignments(workout_id);
create index if not exists free_weekly_recipe_assignments_recipe_id_idx on free_weekly_recipe_assignments(recipe_id);
create index if not exists idx_workout_completions_user_completed on workout_completions(user_id, completed_at desc);
create index if not exists idx_tasks_user_date on daily_tasks(user_id, date);
create index if not exists idx_recipes_cook_together on recipes(cook_together);
create index if not exists idx_recipes_filters on recipes(difficulty, age_min, prep_mins);
create index if not exists idx_user_saved_recipes_user on user_saved_recipes(user_id);
create index if not exists idx_bond_logs_user_created on bond_logs(user_id, created_at desc);

-- Milestone photos
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'milestone-photos',
  'milestone-photos',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users can view own milestone photos" on storage.objects;
create policy "Users can view own milestone photos"
on storage.objects
for select
using (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

drop policy if exists "Users can insert own milestone photos" on storage.objects;
create policy "Users can insert own milestone photos"
on storage.objects
for insert
with check (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

drop policy if exists "Users can update own milestone photos" on storage.objects;
create policy "Users can update own milestone photos"
on storage.objects
for update
using (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
)
with check (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

drop policy if exists "Users can delete own milestone photos" on storage.objects;
create policy "Users can delete own milestone photos"
on storage.objects
for delete
using (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

-- Recipe images (admin-uploaded via service role; publicly readable)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'recipe-images',
  'recipe-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

-- Anyone can read recipe images. Writes happen server-side with the service
-- role key (which bypasses RLS), so no client insert/update/delete policies.
drop policy if exists "Public can view recipe images" on storage.objects;
create policy "Public can view recipe images"
on storage.objects
for select
using (bucket_id = 'recipe-images');

create unique index if not exists limit_posts_per_hour
on posts(user_id, date_trunc('hour', created_at AT TIME ZONE 'UTC'));

-- =========================
-- LEGACY REPAIR (idempotent — run if signup failed before clients existed)
-- =========================
create table if not exists clients (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  name text not null,
  brand_config jsonb default '{}',
  created_at timestamptz default now()
);

alter table user_profile add column if not exists client_id uuid references clients(id) on delete set null;

insert into clients (id, slug, name, brand_config) values (
  '00000000-0000-0000-0000-000000000001'::uuid,
  'dadhealth',
  'Dad Health',
  '{"primary":"78 89% 65%","primaryForeground":"0 0% 4%","accent":"78 89% 65%","lime":"78 89% 65%","ring":"78 89% 65%","sidebarPrimary":"78 89% 65%","sidebarRing":"78 89% 65%"}'
) on conflict (id) do nothing;

update user_profile set client_id = '00000000-0000-0000-0000-000000000001'::uuid where client_id is null;

create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
as $$
declare
  default_client_id uuid := '00000000-0000-0000-0000-000000000001'::uuid;
  signup_client_id uuid;
  final_client_id uuid;
begin
  signup_client_id := (new.raw_user_meta_data->>'client_id')::uuid;
  if signup_client_id is not null then
    final_client_id := signup_client_id;
  else
    select id into final_client_id from public.clients where id = default_client_id limit 1;
  end if;

  insert into public.user_profile (user_id, client_id) values (new.id, final_client_id);
  insert into public.user_streaks (user_id, streak_count) values (new.id, 0);
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function handle_new_user();

-- =========================
-- COMMUNITY: trending tags (RPC for GROUP BY over all posts)
-- =========================
create or replace function public.trending_post_tags(limit_n int default 5)
returns table(tag text, count bigint)
language sql
stable
security invoker
as $$
  select p.tag, count(*)::bigint
  from public.posts p
  group by p.tag
  order by count(*) desc
  limit greatest(1, coalesce(limit_n, 5));
$$;

grant execute on function public.trending_post_tags(int) to anon, authenticated;

-- =========================
-- MIGRATION: comment threading (existing DBs)
-- =========================
alter table comments add column if not exists parent_id uuid references comments(id) on delete cascade;
create index if not exists idx_comments_post_parent on comments(post_id, parent_id);

-- =========================
-- EXPERT Q&A EVENTS (Feature 10 — Admin Dashboard)
-- =========================
create table if not exists expert_events (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  expert_name text not null,
  event_date timestamptz not null,
  booking_url text,
  active boolean not null default true,
  created_at timestamptz default now()
);

alter table expert_events enable row level security;

-- =========================
-- WEARABLE INTEGRATIONS
-- =========================

create table if not exists user_integrations (
  id uuid primary key default gen_random_uuid(),

  user_id uuid references auth.users(id) on delete cascade not null,

  provider text not null,

  access_token text,
  refresh_token text,

  connected_at timestamptz default now(),
  last_sync_at timestamptz,

  device_name text,

  unique(user_id, provider)
);

alter table user_integrations enable row level security;

drop policy if exists "Users can view own integrations" on user_integrations;
create policy "Users can view own integrations"
on user_integrations
for select
using (auth.uid() = user_id);

drop policy if exists "Users can insert own integrations" on user_integrations;
create policy "Users can insert own integrations"
on user_integrations
for insert
with check (auth.uid() = user_id);

drop policy if exists "Users can update own integrations" on user_integrations;
create policy "Users can update own integrations"
on user_integrations
for update
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Users can delete own integrations" on user_integrations;
create policy "Users can delete own integrations"
on user_integrations
for delete
using (auth.uid() = user_id);

-- body_metrics wearable source
alter table body_metrics
add column if not exists source text
default 'manual';

-- sleep logs wearable source
alter table sleep_logs
add column if not exists source text
default 'manual';

update body_metrics set source = 'manual' where source is null;
update sleep_logs set source = 'manual' where source is null;
alter table body_metrics alter column source set default 'manual', alter column source set not null;
alter table sleep_logs alter column source set default 'manual', alter column source set not null;

-- Normalize wearable constraints for existing databases as well as fresh installs.
alter table body_metrics
drop constraint if exists body_metrics_source_check;
alter table body_metrics
add constraint body_metrics_source_check
check (source in ('manual', 'garmin', 'fitbit', 'apple_health', 'health_connect'));

alter table sleep_logs
drop constraint if exists sleep_logs_source_check;
alter table sleep_logs
add constraint sleep_logs_source_check
check (source in ('manual', 'garmin', 'fitbit', 'apple_health', 'health_connect'));

alter table user_integrations
drop constraint if exists user_integrations_provider_check;
alter table user_integrations
add constraint user_integrations_provider_check
check (provider in ('garmin', 'fitbit', 'apple_health', 'health_connect'));

alter table user_integrations
alter column access_token drop not null,
alter column refresh_token drop not null;

alter table user_integrations
drop constraint if exists user_integrations_tokens_check;
alter table user_integrations
add constraint user_integrations_tokens_check check (
  (provider in ('garmin', 'fitbit') and access_token is not null and refresh_token is not null)
  or
  (provider in ('apple_health', 'health_connect') and access_token is null and refresh_token is null)
);

-- Atomically import Apple Health daily aggregates without replacing a user's
-- manual value for the same day. Other wearable rows keep the existing
-- last-successful-sync behaviour.
create or replace function public.upsert_apple_health_daily_data(
  p_metrics jsonb default '[]'::jsonb,
  p_sleep jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
  metrics_written int := 0;
  sleep_written int := 0;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  with written as (
    insert into body_metrics (user_id, metric_type, value, recorded_at, source)
    select
      current_user_id,
      metric.metric_type,
      metric.value,
      metric.recorded_at,
      'apple_health'
    from jsonb_to_recordset(coalesce(p_metrics, '[]'::jsonb))
      as metric(metric_type text, value numeric, recorded_at timestamptz)
    where metric.metric_type in ('steps', 'active_mins', 'resting_hr')
      and metric.value >= 0
      and not exists (
        select 1
        from body_metrics existing
        where existing.user_id = current_user_id
          and existing.metric_type = metric.metric_type
          and existing.recorded_at::date = metric.recorded_at::date
          and existing.source = 'manual'
      )
    on conflict (user_id, metric_type, recorded_at)
    do update set
      value = excluded.value,
      source = excluded.source
    where body_metrics.source <> 'manual'
    returning 1
  )
  select count(*) into metrics_written from written;

  with written as (
    insert into sleep_logs (user_id, date, hours, source)
    select
      current_user_id,
      sleep.date,
      sleep.hours,
      'apple_health'
    from jsonb_to_recordset(coalesce(p_sleep, '[]'::jsonb))
      as sleep(date date, hours numeric)
    where sleep.hours > 0
      and sleep.hours <= 24
    on conflict (user_id, date)
    do update set
      hours = excluded.hours,
      source = excluded.source
    where sleep_logs.source <> 'manual'
    returning 1
  )
  select count(*) into sleep_written from written;

  return jsonb_build_object(
    'metrics_written', metrics_written,
    'sleep_written', sleep_written
  );
end;
$$;

revoke execute on function public.upsert_apple_health_daily_data(jsonb, jsonb) from public;
grant execute on function public.upsert_apple_health_daily_data(jsonb, jsonb) to authenticated;

-- Atomically import Health Connect daily aggregates without replacing a user's
-- manual value for the same day. Non-manual rows keep the existing
-- last-successful-sync behaviour.
create or replace function public.upsert_health_connect_daily_data(
  p_metrics jsonb default '[]'::jsonb,
  p_sleep jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
  metrics_written int := 0;
  sleep_written int := 0;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  with written as (
    insert into public.body_metrics (user_id, metric_type, value, recorded_at, source)
    select
      current_user_id,
      metric.metric_type,
      metric.value,
      metric.recorded_at,
      'health_connect'
    from jsonb_to_recordset(coalesce(p_metrics, '[]'::jsonb))
      as metric(metric_type text, value numeric, recorded_at timestamptz)
    where metric.metric_type in ('steps', 'active_mins', 'resting_hr')
      and metric.value >= 0
      and not exists (
        select 1
        from public.body_metrics existing
        where existing.user_id = current_user_id
          and existing.metric_type = metric.metric_type
          and existing.recorded_at::date = metric.recorded_at::date
          and existing.source = 'manual'
      )
    on conflict (user_id, metric_type, recorded_at)
    do update set
      value = excluded.value,
      source = excluded.source
    where body_metrics.source <> 'manual'
    returning 1
  )
  select count(*) into metrics_written from written;

  with written as (
    insert into public.sleep_logs (user_id, date, hours, source)
    select
      current_user_id,
      sleep.date,
      sleep.hours,
      'health_connect'
    from jsonb_to_recordset(coalesce(p_sleep, '[]'::jsonb))
      as sleep(date date, hours numeric)
    where sleep.hours > 0
      and sleep.hours <= 24
    on conflict (user_id, date)
    do update set
      hours = excluded.hours,
      source = excluded.source
    where sleep_logs.source <> 'manual'
    returning 1
  )
  select count(*) into sleep_written from written;

  return jsonb_build_object(
    'metrics_written', metrics_written,
    'sleep_written', sleep_written
  );
end;
$$;

revoke execute on function public.upsert_health_connect_daily_data(jsonb, jsonb) from public;
grant execute on function public.upsert_health_connect_daily_data(jsonb, jsonb) to authenticated;

-- resting heart rate metric index
create index if not exists idx_body_metrics_user_metric_date
on body_metrics(user_id, metric_type, recorded_at desc);

create unique index if not exists idx_body_metrics_user_metric_recorded_at_unique
on body_metrics(user_id, metric_type, recorded_at);

create index if not exists idx_user_integrations_user
on user_integrations(user_id);

-- Supabase Edge Function cron. Set these DB settings before enabling in production:
-- alter database postgres set app.settings.supabase_url = 'https://YOUR_PROJECT.supabase.co';
-- alter database postgres set app.settings.wearable_sync_secret = 'same value as WEARABLE_SYNC_SECRET';
create or replace function public.invoke_wearable_sync()
returns void
language plpgsql
security definer
as $$
declare
  function_url text := nullif(current_setting('app.settings.supabase_url', true), '') || '/functions/v1/wearable-sync';
  sync_secret text := nullif(current_setting('app.settings.wearable_sync_secret', true), '');
begin
  if function_url is null then
    raise notice 'Skipping wearable sync: app.settings.supabase_url is not set';
    return;
  end if;

  perform net.http_post(
    url := function_url,
    headers := case
      when sync_secret is null then '{"content-type":"application/json"}'::jsonb
      else jsonb_build_object('content-type', 'application/json', 'authorization', 'Bearer ' || sync_secret)
    end,
    body := '{}'::jsonb
  );
end;
$$;

select cron.unschedule('wearable-sync-daily-3am')
where exists (select 1 from cron.job where jobname = 'wearable-sync-daily-3am');

select cron.schedule(
  'wearable-sync-daily-3am',
  '0 3 * * *',
  $$select public.invoke_wearable_sync();$$
);

-- Push notification dispatcher cron. Supabase Cron is used because Vercel
-- Hobby only permits one cron invocation per day, while notifications need a
-- 15-minute scheduling window. Set these DB settings in production:
-- alter database postgres set app.settings.notification_dispatch_url =
--   'https://www.dadhealth.co.uk/api/notifications/dispatch';
-- alter database postgres set app.settings.cron_secret = 'same value as CRON_SECRET';
create or replace function public.invoke_notification_dispatch()
returns void
language plpgsql
security definer
as $$
declare
  dispatch_url text := nullif(current_setting('app.settings.notification_dispatch_url', true), '');
  dispatch_secret text := nullif(current_setting('app.settings.cron_secret', true), '');
  request_id bigint;
begin
  if dispatch_url is null or dispatch_secret is null then
    raise warning 'Skipping notification dispatch: URL or cron secret is not configured';
    return;
  end if;

  select net.http_get(
    url := dispatch_url,
    headers := jsonb_build_object('authorization', 'Bearer ' || dispatch_secret),
    timeout_milliseconds := 10000
  ) into request_id;
  raise log 'Queued notification dispatch pg_net request %', request_id;
end;
$$;

select cron.unschedule('notification-dispatch-every-15-min')
where exists (select 1 from cron.job where jobname = 'notification-dispatch-every-15-min');

select cron.schedule(
  'notification-dispatch-every-15-min',
  '*/15 * * * *',
  $$select public.invoke_notification_dispatch();$$
);
-- Change 05 authoritative streaks and Pro-derived insights
-- Keep Pro access decisions shared between the server resolver and database
-- triggers, then make streak writes authoritative and weekly-freeze safe.
begin;

create or replace function public.user_has_pro_access(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select profile.manual_pro_grant
    from public.user_profile profile
    where profile.user_id = p_user_id
  ), false)
  or exists (
    select 1
    from public.subscription_entitlements entitlement
    where entitlement.user_id = p_user_id
      and entitlement.status in ('active', 'trialing', 'grace_period')
      and entitlement.current_period_end is not null
      and entitlement.current_period_end > now()
  );
$$;

revoke all on function public.user_has_pro_access(uuid) from public, anon, authenticated;
grant execute on function public.user_has_pro_access(uuid) to service_role;

create or replace function public.current_user_has_pro_workout_access()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select auth.uid() is not null and public.user_has_pro_access(auth.uid());
$$;

revoke all on function public.current_user_has_pro_workout_access() from public;
grant execute on function public.current_user_has_pro_workout_access() to anon, authenticated, service_role;

create or replace function public.current_user_has_pro_access()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select auth.uid() is not null and public.user_has_pro_access(auth.uid());
$$;
revoke all on function public.current_user_has_pro_access() from public, anon;
grant execute on function public.current_user_has_pro_access() to authenticated, service_role;

alter table public.workouts enable row level security;
grant select on table public.workouts to anon, authenticated;
drop policy if exists "Read eligible workouts" on public.workouts;
drop policy if exists "Restrict workout reads to Pro or weekly assignment" on public.workouts;
create policy "Read eligible workouts"
on public.workouts for select to anon, authenticated
using (
  (source = 'admin' and (
    public.current_user_has_pro_workout_access()
    or exists (
      select 1 from public.free_weekly_workout_assignments assignment
      where assignment.workout_id = workouts.id
        and assignment.week_start = date_trunc('week', current_date::timestamp)::date
    )
  ))
  or (source = 'ai_generated' and auth.uid() is not null and auth.uid() = user_id and public.current_user_has_pro_access())
);
create policy "Restrict workout reads to Pro or weekly assignment"
on public.workouts as restrictive for select to anon, authenticated
using (
  (source = 'admin' and (
    public.current_user_has_pro_workout_access()
    or exists (
      select 1 from public.free_weekly_workout_assignments assignment
      where assignment.workout_id = workouts.id
        and assignment.week_start = date_trunc('week', current_date::timestamp)::date
    )
  ))
  or (source = 'ai_generated' and auth.uid() is not null and auth.uid() = user_id and public.current_user_has_pro_access())
);

alter table public.meal_plans enable row level security;
drop policy if exists "Users can CRUD own meal_plans" on public.meal_plans;
drop policy if exists "Users can read accessible own meal plans" on public.meal_plans;
drop policy if exists "Restrict meal plan reads to Pro" on public.meal_plans;
drop policy if exists "Users can insert own meal plans" on public.meal_plans;
drop policy if exists "Restrict meal plan inserts to Pro for AI plans" on public.meal_plans;
drop policy if exists "Users can update accessible own meal plans" on public.meal_plans;
drop policy if exists "Restrict meal plan updates to Pro for AI plans" on public.meal_plans;
drop policy if exists "Users can delete own meal plans" on public.meal_plans;
drop policy if exists "Restrict meal plan deletes to owner" on public.meal_plans;
create policy "Users can read accessible own meal plans"
on public.meal_plans for select to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Restrict meal plan reads to Pro"
on public.meal_plans as restrictive for select to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Users can insert own meal plans"
on public.meal_plans for insert to authenticated
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Restrict meal plan inserts to Pro for AI plans"
on public.meal_plans as restrictive for insert to authenticated
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Users can update accessible own meal plans"
on public.meal_plans for update to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()))
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Restrict meal plan updates to Pro for AI plans"
on public.meal_plans as restrictive for update to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()))
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Users can delete own meal plans"
on public.meal_plans for delete to authenticated using (auth.uid() = user_id);
create policy "Restrict meal plan deletes to owner"
on public.meal_plans as restrictive for delete to authenticated using (auth.uid() = user_id);
create or replace function public.prevent_ai_meal_plan_source_change()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if old.source = 'ai_generated' and new.source is distinct from old.source then
    raise exception 'Generated meal plan source cannot be changed.' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.prevent_ai_meal_plan_source_change() from public, anon, authenticated;
drop trigger if exists prevent_ai_meal_plan_source_change on public.meal_plans;
create trigger prevent_ai_meal_plan_source_change
before update of source on public.meal_plans
for each row execute function public.prevent_ai_meal_plan_source_change();

create or replace function public.admin_set_free_weekly_workout(
  p_week_start date,
  p_workout_id uuid
)
returns public.free_weekly_workout_assignments
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  saved_assignment public.free_weekly_workout_assignments;
  current_week_start date := date_trunc('week', current_date::timestamp)::date;
begin
  if p_week_start is null or extract(isodow from p_week_start) <> 1 then
    raise exception 'Week start must be a Monday.' using errcode = '22023';
  end if;
  if p_week_start < current_week_start then
    raise exception 'Past weeks cannot be rescheduled.' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.workouts workout
    where workout.id = p_workout_id and workout.source = 'admin' and workout.user_id is null
  ) then
    raise exception 'Choose an existing Admin workout.' using errcode = '22023';
  end if;
  insert into public.free_weekly_workout_assignments (week_start, workout_id)
  values (p_week_start, p_workout_id)
  on conflict (week_start) do update set workout_id = excluded.workout_id
  returning * into saved_assignment;
  return saved_assignment;
end;
$$;

revoke all on function public.admin_set_free_weekly_workout(date, uuid) from public, anon, authenticated;
grant execute on function public.admin_set_free_weekly_workout(date, uuid) to service_role;

create or replace function public.can_access_cook_together_recipe(p_recipe_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.recipes recipe
    where recipe.id = p_recipe_id
      and recipe.cook_together = true
      and (
        (auth.uid() is not null and public.user_has_pro_access(auth.uid()))
        or exists (
          select 1 from public.free_weekly_recipe_assignments assignment
          where assignment.recipe_id = recipe.id
            and assignment.week_start = date_trunc('week', current_date::timestamp)::date
        )
      )
  );
$$;
revoke all on function public.can_access_cook_together_recipe(uuid) from public;
grant execute on function public.can_access_cook_together_recipe(uuid) to anon, authenticated, service_role;

create or replace function public.can_save_recipe(p_recipe_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.recipes recipe
    where recipe.id = p_recipe_id
      and (recipe.cook_together is not true or public.can_access_cook_together_recipe(recipe.id))
  );
$$;
revoke all on function public.can_save_recipe(uuid) from public;
grant execute on function public.can_save_recipe(uuid) to authenticated, service_role;

create or replace function public.complete_cook_together_recipe(p_recipe_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_recipe recipes%rowtype;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select * into v_recipe
  from recipes
  where id = p_recipe_id
    and cook_together = true
    and public.can_access_cook_together_recipe(id);

  if not found then
    raise exception 'Recipe unavailable.' using errcode = '42501';
  end if;

  insert into bond_logs (user_id, recipe_id, activity_type, quality, minutes)
  values (v_user_id, p_recipe_id, 'cook_together_recipe', 4, v_recipe.prep_mins);

  insert into body_metrics (user_id, metric_type, value, recorded_at)
  values (v_user_id, 'active_mins', v_recipe.prep_mins, now());

  perform update_streak(v_user_id);
end;
$$;
revoke all on function public.complete_cook_together_recipe(uuid) from public, anon;
grant execute on function public.complete_cook_together_recipe(uuid) to authenticated, service_role;

create or replace function public.admin_set_free_weekly_recipe(
  p_week_start date,
  p_recipe_id uuid
)
returns public.free_weekly_recipe_assignments
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  saved_assignment public.free_weekly_recipe_assignments;
  current_week_start date := date_trunc('week', current_date::timestamp)::date;
begin
  if p_week_start is null or extract(isodow from p_week_start) <> 1 then
    raise exception 'Week start must be a Monday.' using errcode = '22023';
  end if;
  if p_week_start < current_week_start then
    raise exception 'Past weeks cannot be rescheduled.' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.recipes recipe
    where recipe.id = p_recipe_id and recipe.cook_together = true
  ) then
    raise exception 'Choose an existing Cook Together recipe.' using errcode = '22023';
  end if;

  insert into public.free_weekly_recipe_assignments (week_start, recipe_id)
  values (p_week_start, p_recipe_id)
  on conflict (week_start) do update set recipe_id = excluded.recipe_id
  returning * into saved_assignment;
  return saved_assignment;
end;
$$;
revoke all on function public.admin_set_free_weekly_recipe(date, uuid) from public, anon, authenticated;
grant execute on function public.admin_set_free_weekly_recipe(date, uuid) to service_role;

create table if not exists public.user_streak_freezes (
  user_id uuid not null references auth.users(id) on delete cascade,
  week_start date not null,
  missed_date date not null,
  created_at timestamptz not null default now(),
  primary key (user_id, week_start),
  unique (user_id, missed_date),
  check (extract(isodow from week_start) = 1),
  check (date_trunc('week', missed_date)::date = week_start)
);

alter table public.user_streak_freezes enable row level security;
revoke all on table public.user_streak_freezes from public, anon, authenticated;
grant all on table public.user_streak_freezes to service_role;

create or replace function public.record_streak_activity(
  p_user_id uuid,
  p_activity_date date
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  previous_activity date;
  current_count integer;
  next_count integer;
  gap_days integer;
  missed_day date;
  freeze_recorded boolean := false;
  inserted_rows integer := 0;
begin
  if p_user_id is null or p_activity_date is null then
    return null;
  end if;

  -- Serializes retries, offline replay and simultaneous activity writes.
  perform pg_advisory_xact_lock(hashtextextended('streak:' || p_user_id::text, 0));

  insert into public.user_streaks (user_id, streak_count, last_activity_date)
  values (p_user_id, 0, null)
  on conflict (user_id) do nothing;

  select streak_count, last_activity_date
  into current_count, previous_activity
  from public.user_streaks
  where user_id = p_user_id
  for update;

  -- The same day is an idempotent replay; backdated offline rows cannot
  -- overwrite a newer authoritative streak state.
  if previous_activity is not null and p_activity_date <= previous_activity then
    return current_count;
  end if;

  if previous_activity is null then
    next_count := 1;
  else
    gap_days := p_activity_date - previous_activity;
    if gap_days = 1 then
      next_count := coalesce(current_count, 0) + 1;
    elsif gap_days = 2
      and coalesce(current_count, 0) > 0
      and public.user_has_pro_access(p_user_id)
    then
      missed_day := previous_activity + 1;
      insert into public.user_streak_freezes (user_id, week_start, missed_date)
      values (p_user_id, date_trunc('week', missed_day)::date, missed_day)
      on conflict (user_id, week_start) do nothing;
      get diagnostics inserted_rows = row_count;
      freeze_recorded := inserted_rows > 0;
      next_count := case when freeze_recorded then current_count + 1 else 1 end;
    else
      next_count := 1;
    end if;
  end if;

  update public.user_streaks
  set streak_count = next_count,
      last_activity_date = p_activity_date,
      updated_at = now()
  where user_id = p_user_id;

  return next_count;
end;
$$;

revoke all on function public.record_streak_activity(uuid, date) from public, anon, authenticated;
grant execute on function public.record_streak_activity(uuid, date) to service_role;

create or replace function public.update_streak(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and auth.uid() <> p_user_id then
    raise exception 'Cannot update another user streak';
  end if;
  -- Legacy callers may still invoke this helper. Require a same-day logged
  -- check-in or Cook Together completion so it cannot manufacture activity.
  if auth.uid() is not null
    and not exists (
      select 1 from public.mood_logs
      where user_id = p_user_id and date = current_date
    )
    and not exists (
      select 1 from public.bond_logs
      where user_id = p_user_id
        and activity_type = 'cook_together_recipe'
        and created_at::date = current_date
    )
  then
    return;
  end if;
  perform public.record_streak_activity(p_user_id, current_date);
end;
$$;
revoke all on function public.update_streak(uuid) from public, anon;
grant execute on function public.update_streak(uuid) to authenticated, service_role;

create or replace function public.handle_mood_streak_activity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    return old;
  end if;

  if tg_op = 'INSERT' then
    perform public.record_streak_activity(new.user_id, new.date);
  elsif tg_op = 'UPDATE' and new.date is distinct from old.date then
    perform public.record_streak_activity(new.user_id, new.date);
  end if;
  return new;
end;
$$;

drop trigger if exists mood_logs_record_streak_activity on public.mood_logs;
create trigger mood_logs_record_streak_activity
after insert or update or delete on public.mood_logs
for each row execute function public.handle_mood_streak_activity();

-- Clients may read their streak, but only the trigger/definer path can change it.
alter table public.user_streaks enable row level security;
drop policy if exists "Users can CRUD own user_streaks" on public.user_streaks;
drop policy if exists "Users can read own user_streaks" on public.user_streaks;
create policy "Users can read own user_streaks"
on public.user_streaks for select to authenticated
using (auth.uid() = user_id);
revoke insert, update, delete on table public.user_streaks from anon, authenticated;
grant select on table public.user_streaks to authenticated;

-- Change 07 manual activity logging and canonical score integration

begin;

-- The migration week is the effective week for the manual-score model. Closed
-- weeks before it continue to use their original canonical scoring formula.
create table if not exists public.activity_score_config (
  singleton boolean primary key default true check (singleton),
  effective_week_start date not null check (extract(isodow from effective_week_start) = 1)
);

insert into public.activity_score_config(singleton, effective_week_start)
values (true, date_trunc('week', current_date)::date)
on conflict (singleton) do nothing;

alter table public.activity_score_config enable row level security;
drop policy if exists activity_score_config_read on public.activity_score_config;
create policy activity_score_config_read on public.activity_score_config
  for select to authenticated using (true);
revoke all on public.activity_score_config from public, anon;
grant select on public.activity_score_config to authenticated, service_role;

create table if not exists public.activity_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  client_request_id uuid not null,
  pillar text not null check (pillar in ('body', 'bond', 'mind')),
  category text,
  activity_type text not null,
  other_activity_text text,
  duration_minutes integer,
  intensity text,
  contact_day boolean,
  notes text,
  activity_date date not null,
  logged_at timestamptz not null default now(),
  backdated_at date,
  constraint activity_logs_idempotency unique (user_id, client_request_id),
  constraint activity_logs_positive_duration check (duration_minutes is null or duration_minutes > 0),
  constraint activity_logs_pillar_fields check (
    (pillar = 'body'
      and category is null
      and activity_type in ('crossfit', 'running', 'cycling', 'football', 'gym', 'yoga', 'swimming', 'walking', 'hiit', 'rugby', 'tennis', 'martial_arts', 'other')
      and duration_minutes is not null
      and intensity is not null
      and intensity in ('light', 'moderate', 'hard')
      and contact_day is null
      and ((activity_type = 'other' and nullif(btrim(other_activity_text), '') is not null)
        or (activity_type <> 'other' and other_activity_text is null)))
    or
    (pillar = 'bond'
      and category is not null
      and category in ('routine', 'play', 'active', 'out_and_about', 'remote', 'other')
      and activity_type in ('school_run', 'bedtime_routine', 'bath_time', 'homework_help',
        'garden_play', 'board_games', 'lego', 'drawing', 'imaginative_play',
        'bike_ride', 'walk', 'kick_about', 'swimming', 'park', 'mini_partners',
        'day_trip', 'cinema', 'restaurant', 'match_or_game',
        'phone_call', 'facetime', 'voice_note', 'shared_photo', 'other')
      and intensity is null
      and contact_day is not null
      and ((category = 'routine' and activity_type in ('school_run', 'bedtime_routine', 'bath_time', 'homework_help'))
        or (category = 'play' and activity_type in ('garden_play', 'board_games', 'lego', 'drawing', 'imaginative_play'))
        or (category = 'active' and activity_type in ('bike_ride', 'walk', 'kick_about', 'swimming', 'park', 'mini_partners'))
        or (category = 'out_and_about' and activity_type in ('day_trip', 'cinema', 'restaurant', 'match_or_game'))
        or (category = 'remote' and activity_type in ('phone_call', 'facetime', 'voice_note', 'shared_photo'))
        or (category = 'other' and activity_type = 'other'))
      and ((activity_type = 'other' and nullif(btrim(other_activity_text), '') is not null)
        or (activity_type <> 'other' and other_activity_text is null)))
    or
    (pillar = 'mind'
      and category is not null
      and category in ('professional_support', 'mindfulness', 'social_connection', 'nature_recovery', 'other')
      and activity_type in ('therapy', 'counselling', 'cbt_session', 'group_therapy',
        'meditation', 'mindfulness', 'gratitude_practice',
        'met_a_friend', 'called_family', 'honest_conversation',
        'time_outdoors', 'rest_day', 'sleep_catch_up', 'other')
      and duration_minutes is not null
      and intensity is null
      and contact_day is null
      and ((category = 'professional_support' and activity_type in ('therapy', 'counselling', 'cbt_session', 'group_therapy'))
        or (category = 'mindfulness' and activity_type in ('meditation', 'mindfulness', 'gratitude_practice'))
        or (category = 'social_connection' and activity_type in ('met_a_friend', 'called_family', 'honest_conversation'))
        or (category = 'nature_recovery' and activity_type in ('time_outdoors', 'rest_day', 'sleep_catch_up'))
        or (category = 'other' and activity_type = 'other'))
      and ((activity_type = 'other' and nullif(btrim(other_activity_text), '') is not null)
        or (activity_type <> 'other' and other_activity_text is null)))
  )
);

create index if not exists activity_logs_user_pillar_date_idx
  on public.activity_logs(user_id, pillar, activity_date desc, logged_at desc);
create index if not exists activity_logs_user_date_idx
  on public.activity_logs(user_id, activity_date desc);

alter table public.activity_logs enable row level security;
drop policy if exists activity_logs_select_own on public.activity_logs;
drop policy if exists activity_logs_insert_own on public.activity_logs;
create policy activity_logs_select_own on public.activity_logs
  for select to authenticated using (auth.uid() = user_id);
create policy activity_logs_insert_own on public.activity_logs
  for insert to authenticated with check (auth.uid() = user_id);
revoke all on public.activity_logs from public, anon;
revoke update, delete on public.activity_logs from authenticated;
grant select, insert on public.activity_logs to authenticated;
grant all on public.activity_logs to service_role;

create or replace function public.validate_activity_log_insert()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  utc_today date := (now() at time zone 'UTC')::date;
begin
  if auth.uid() is not null and new.user_id <> auth.uid() then
    raise exception using errcode = '42501', message = 'activity_log_user_mismatch';
  end if;
  if exists (select 1 from public.activity_logs a
    where a.user_id = new.user_id and a.client_request_id = new.client_request_id) then
    new.logged_at := now();
    return new;
  end if;
  if new.activity_date > utc_today then
    raise exception using errcode = '22023', message = 'activity_date_cannot_be_future';
  end if;
  if new.activity_date < utc_today - 7 then
    raise exception using errcode = '22023', message = 'activity_date_exceeds_backdate_limit';
  end if;

  -- These are server-recorded audit fields; callers cannot spoof them.
  new.logged_at := now();
  new.backdated_at := case when new.activity_date < utc_today then new.activity_date else null end;
  return new;
end;
$$;

revoke all on function public.validate_activity_log_insert() from public, anon, authenticated;
drop trigger if exists activity_logs_validate_insert on public.activity_logs;
create trigger activity_logs_validate_insert
before insert on public.activity_logs
for each row execute function public.validate_activity_log_insert();

-- Preserve the original canonical calculation as the non-manual input component.
create or replace function public.calculate_dad_score_nonmanual_period(
  p_user_id uuid,
  p_start_date date,
  p_end_date date,
  p_start_time timestamptz,
  p_end_time timestamptz
)
returns table (
  mind_score numeric,
  body_score numeric,
  bond_score numeric,
  mind_has_data boolean,
  body_has_data boolean,
  bond_has_data boolean
)
language sql stable security definer set search_path = public
as $$
  select
    coalesce((
      select avg(case
        when m.stress_level is null then
          (m.mood_value - case when m.mood_scale_version = 1 then 1 else 0 end) * 25.0
        else ((m.mood_value - case when m.mood_scale_version = 1 then 1 else 0 end) * 25.0
          + ((5 - m.stress_level) * 25.0)) / 2.0
      end)
      from public.mood_logs m
      where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
    ), 0) as mind_score,
    least(
      coalesce((select count(*) * 8 from public.workout_sessions w
        where w.user_id = p_user_id and w.performed_at >= p_start_time and w.performed_at < p_end_time), 0)
      + coalesce((select least(avg(s.hours) / 8 * 30, 30) from public.sleep_logs s
        where s.user_id = p_user_id and s.date >= p_start_date and s.date < p_end_date), 0)
      + coalesce((select least(avg(bm.value) / 10000 * 20, 20) from public.body_metrics bm
        where bm.user_id = p_user_id and bm.metric_type = 'steps' and bm.recorded_at >= p_start_time and bm.recorded_at < p_end_time), 0)
      + coalesce((select least(avg(bm.value) / 30 * 10, 10) from public.body_metrics bm
        where bm.user_id = p_user_id and bm.metric_type = 'active_mins' and bm.recorded_at >= p_start_time and bm.recorded_at < p_end_time), 0),
      100
    ) as body_score,
    least(
      coalesce((select count(*) * 15 from public.journal_entries j
        where j.user_id = p_user_id and j.created_at >= p_start_time and j.created_at < p_end_time), 0)
      + coalesce((select sum(case
          when not exists (select 1 from public.co_parenting_schedules s where s.user_id = p_user_id) then bl.quality * 5
          when bl.created_at::date = any (select unnest(s.custody_dates) from public.co_parenting_schedules s where s.user_id = p_user_id) then bl.quality * 5
          else bl.quality * 2 end)
        from public.bond_logs bl where bl.user_id = p_user_id and bl.created_at >= p_start_time and bl.created_at < p_end_time), 0)
      + coalesce((select count(*) * 15 from public.present_dad_sessions pds
        where pds.user_id = p_user_id and pds.status = 'completed' and pds.completed_at >= p_start_time and pds.completed_at < p_end_time), 0),
      100
    ) as bond_score,
    exists (select 1 from public.mood_logs m where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date),
    exists (select 1 from public.workout_sessions w where w.user_id = p_user_id and w.performed_at >= p_start_time and w.performed_at < p_end_time)
      or exists (select 1 from public.sleep_logs s where s.user_id = p_user_id and s.date >= p_start_date and s.date < p_end_date)
      or exists (select 1 from public.body_metrics bm where bm.user_id = p_user_id and bm.metric_type in ('steps', 'active_mins') and bm.recorded_at >= p_start_time and bm.recorded_at < p_end_time),
    exists (select 1 from public.journal_entries j where j.user_id = p_user_id and j.created_at >= p_start_time and j.created_at < p_end_time)
      or exists (select 1 from public.bond_logs bl where bl.user_id = p_user_id and bl.created_at >= p_start_time and bl.created_at < p_end_time)
      or exists (select 1 from public.present_dad_sessions pds where pds.user_id = p_user_id and pds.status = 'completed' and pds.completed_at >= p_start_time and pds.completed_at < p_end_time);
$$;

revoke all on function public.calculate_dad_score_nonmanual_period(uuid, date, date, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.calculate_dad_score_nonmanual_period(uuid, date, date, timestamptz, timestamptz) to service_role;

-- This helper is the single implementation of the approved manual point rules.
-- It is service-role-only so Free clients cannot query manual-only score trends.
create or replace function public.calculate_manual_activity_period(
  p_user_id uuid,
  p_start_date date,
  p_end_date date
)
returns table (
  mind_manual_points numeric,
  body_manual_points numeric,
  bond_manual_points numeric,
  mind_manual_has_data boolean,
  body_manual_has_data boolean,
  bond_manual_has_data boolean
)
language sql stable security definer set search_path = public
as $$
  with activity_rows as (
    select a.* from public.activity_logs a
    where a.user_id = p_user_id and a.activity_date >= p_start_date and a.activity_date < p_end_date
  ),
  candidates as (
    select a.user_id, a.activity_date, 'body'::text as pillar,
      case
        when a.activity_type = 'mini_partners' and a.duration_minutes is not null and a.duration_minutes < 15 then 0
        when a.activity_type = 'mini_partners' then 8
        when a.duration_minutes < 15 then 0
        when a.intensity = 'light' and a.duration_minutes < 30 then 2
        when a.intensity = 'light' then 4
        when a.intensity = 'moderate' and a.duration_minutes < 30 then 4
        when a.intensity = 'moderate' and a.duration_minutes < 60 then 6
        when a.intensity = 'moderate' then 8
        when a.intensity = 'hard' and a.duration_minutes < 30 then 6
        when a.intensity = 'hard' and a.duration_minutes < 60 then 8
        when a.intensity = 'hard' then 10
        else 0
      end::integer as points,
      a.logged_at, a.id
    from activity_rows a
    where a.pillar = 'body' or (a.pillar = 'bond' and a.activity_type = 'mini_partners')
    union all
    select a.user_id, a.activity_date, 'bond'::text as pillar,
      case
        when a.duration_minutes is not null and a.duration_minutes < 15 then 0
        when a.activity_type = 'mini_partners' then 8
        when a.category in ('routine', 'remote') then case when a.duration_minutes >= 45 then 6 else 4 end
        when a.category in ('play', 'active', 'out_and_about') then case when a.duration_minutes >= 45 then 8 else 6 end
        when a.category = 'other' then case when a.duration_minutes >= 45 then 4 else 2 end
        else 0
      end::integer as points,
      a.logged_at, a.id
    from activity_rows a where a.pillar = 'bond'
    union all
    select a.user_id, a.activity_date, 'mind'::text as pillar,
      case
        when a.duration_minutes < 5 then 0
        when a.category = 'professional_support' then 8
        when a.category in ('mindfulness', 'social_connection') then 4
        when a.category in ('nature_recovery', 'other') then 2
        else 0
      end::integer as points,
      a.logged_at, a.id
    from activity_rows a where a.pillar = 'mind'
  ),
  daily_winners as (
    select distinct on (c.user_id, c.pillar, c.activity_date)
      c.user_id, c.pillar, c.activity_date, c.points
    from candidates c
    where c.points > 0
    order by c.user_id, c.pillar, c.activity_date, c.points desc, c.logged_at desc, c.id
  )
  select
    least(70, coalesce(sum(w.points) filter (where w.pillar = 'mind'), 0)),
    least(70, coalesce(sum(w.points) filter (where w.pillar = 'body'), 0)),
    least(70, coalesce(sum(w.points) filter (where w.pillar = 'bond'), 0)),
    exists (select 1 from activity_rows a where a.pillar = 'mind'),
    exists (select 1 from activity_rows a where a.pillar = 'body')
      or exists (select 1 from activity_rows a where a.pillar = 'bond' and a.activity_type = 'mini_partners'),
    exists (select 1 from activity_rows a where a.pillar = 'bond')
  from daily_winners w;
$$;

revoke all on function public.calculate_manual_activity_period(uuid, date, date) from public, anon, authenticated;
grant execute on function public.calculate_manual_activity_period(uuid, date, date) to service_role;

-- Canonical score: keep closed pre-effective weeks byte-for-byte equivalent in
-- meaning; from the effective week forward scale existing inputs to 30 and add
-- up to 70 daily manual points.
create or replace function public.calculate_dad_score_period(
  p_user_id uuid,
  p_start_date date,
  p_end_date date,
  p_start_time timestamptz,
  p_end_time timestamptz
)
returns table (
  mind_score numeric,
  body_score numeric,
  bond_score numeric,
  mind_has_data boolean,
  body_has_data boolean,
  bond_has_data boolean
)
language plpgsql stable security definer set search_path = public
as $$
declare
  v_nonmanual record;
  v_manual record;
  v_effective_week date;
begin
  if auth.role() = 'authenticated' and auth.uid() is distinct from p_user_id then
    raise exception using errcode = '42501', message = 'score_user_mismatch';
  end if;

  select effective_week_start into v_effective_week
  from public.activity_score_config where singleton = true;

  select * into v_nonmanual
  from public.calculate_dad_score_nonmanual_period(p_user_id, p_start_date, p_end_date, p_start_time, p_end_time);

  if p_start_date < v_effective_week then
    mind_score := v_nonmanual.mind_score;
    body_score := v_nonmanual.body_score;
    bond_score := v_nonmanual.bond_score;
    mind_has_data := v_nonmanual.mind_has_data;
    body_has_data := v_nonmanual.body_has_data;
    bond_has_data := v_nonmanual.bond_has_data;
    return next;
    return;
  end if;

  select * into v_manual
  from public.calculate_manual_activity_period(p_user_id, p_start_date, p_end_date);

  mind_score := least(100, greatest(0, coalesce(v_nonmanual.mind_score, 0)) * 0.30 + coalesce(v_manual.mind_manual_points, 0));
  body_score := least(100, greatest(0, coalesce(v_nonmanual.body_score, 0)) * 0.30 + coalesce(v_manual.body_manual_points, 0));
  bond_score := least(100, greatest(0, coalesce(v_nonmanual.bond_score, 0)) * 0.30 + coalesce(v_manual.bond_manual_points, 0));
  mind_has_data := v_nonmanual.mind_has_data or v_manual.mind_manual_has_data;
  body_has_data := v_nonmanual.body_has_data or v_manual.body_manual_has_data;
  bond_has_data := v_nonmanual.bond_has_data or v_manual.bond_manual_has_data;
  return next;
end;
$$;

revoke all on function public.calculate_dad_score_period(uuid, date, date, timestamptz, timestamptz) from public, anon;
grant execute on function public.calculate_dad_score_period(uuid, date, date, timestamptz, timestamptz) to authenticated, service_role;

-- The first new-model week is not compared with a previous week calculated on
-- the old model. Later trends compare periods using identical semantics.
create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when previous_scores.mind_has_data and current_week.week_start > score_config.effective_week_start then previous_scores.mind_score end as previous_mind_score,
  case when previous_scores.body_has_data and current_week.week_start > score_config.effective_week_start then previous_scores.body_score end as previous_body_score,
  case when previous_scores.bond_has_data and current_week.week_start > score_config.effective_week_start then previous_scores.bond_score end as previous_bond_score,
  case when previous_scores.mind_has_data and current_week.week_start > score_config.effective_week_start
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when previous_scores.body_has_data and current_week.week_start > score_config.effective_week_start
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when previous_scores.bond_has_data and current_week.week_start > score_config.effective_week_start
    then current_scores.bond_score - previous_scores.bond_score end as bond_week_change,
  round((current_scores.mind_score + current_scores.body_score + current_scores.bond_score) / 3.0)::integer as total_score,
  case
    when current_scores.mind_score <= current_scores.body_score and current_scores.mind_score <= current_scores.bond_score then 'mind'
    when current_scores.body_score <= current_scores.bond_score then 'body'
    else 'bond'
  end as weakest_pillar,
  case
    when not exists (select 1 from public.mood_logs m where m.user_id = p.user_id and m.date = current_date) then 'checkin'::text
    else (
      select actions.action from lateral (values
        (current_scores.mind_score, true, 'mind_breathing'::text, 1),
        (current_scores.body_score, not exists (
          select 1 from public.workout_sessions w where w.user_id = p.user_id
            and w.performed_at >= current_date::timestamptz and w.performed_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.activity_date = current_date
            and (a.pillar = 'body' or (a.pillar = 'bond' and a.activity_type = 'mini_partners'))
        ), 'body_workout'::text, 2),
        (current_scores.bond_score, not exists (
          select 1 from public.journal_entries j where j.user_id = p.user_id
            and j.created_at >= current_date::timestamptz and j.created_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.bond_logs bl where bl.user_id = p.user_id
            and bl.created_at >= current_date::timestamptz and bl.created_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.present_dad_sessions pds where pds.user_id = p.user_id and pds.status = 'completed'
            and pds.completed_at >= current_date::timestamptz and pds.completed_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.pillar = 'bond' and a.activity_date = current_date
        ), 'bond_present_mode'::text, 3)
      ) as actions(score, available, action, priority)
      where actions.available order by actions.score, actions.priority limit 1
    )
  end as recommended_action,
  public.is_dad_score_baseline_available(
    p.created_at, score_config.effective_week_start, current_week.week_start
  ) as baseline_available
from public.user_profile p
cross join (select date_trunc('week', current_date)::date as week_start) current_week
cross join public.activity_score_config score_config
cross join lateral public.calculate_dad_score_period(
  p.user_id, current_week.week_start, current_week.week_start + 7,
  current_week.week_start::timestamptz, (current_week.week_start + 7)::timestamptz
) current_scores
cross join lateral public.calculate_dad_score_period(
  p.user_id, current_week.week_start - 7, current_week.week_start,
  (current_week.week_start - 7)::timestamptz, current_week.week_start::timestamptz
) previous_scores;

grant select on public.dad_score_view to authenticated;

-- Pro-only derived history is served by the existing server entitlement gate;
-- basic activity rows remain owner-readable for every tier.
create or replace view public.dad_manual_activity_history_view
  with (security_invoker = true)
as
select p.user_id, weeks.week_start,
  scores.mind_manual_points, scores.body_manual_points, scores.bond_manual_points
from public.user_profile p
cross join generate_series(0, 7) as offsets(week_offset)
cross join lateral (select (date_trunc('week', current_date)::date - week_offset * 7)::date as week_start) weeks
cross join public.activity_score_config config
cross join lateral public.calculate_manual_activity_period(
  p.user_id, weeks.week_start, weeks.week_start + 7
) scores
where weeks.week_start >= config.effective_week_start;

revoke all on public.dad_manual_activity_history_view from public, anon, authenticated;
grant select on public.dad_manual_activity_history_view to service_role;

commit;

-- Add Circle-scoped posts while keeping existing and older-client posts global.
alter table public.circles
  add column if not exists visibility text not null default 'public';

alter table public.circles
  drop constraint if exists circles_visibility_check,
  add constraint circles_visibility_check check (visibility in ('public', 'private'));

alter table public.posts
  add column if not exists circle_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'posts_circle_id_fkey'
      and conrelid = 'public.posts'::regclass
  ) then
    alter table public.posts
      add constraint posts_circle_id_fkey
      foreign key (circle_id) references public.circles(id) on delete restrict;
  end if;
end;
$$;

create index if not exists idx_posts_circle_created_at
  on public.posts(circle_id, created_at desc);

create or replace function public.is_circle_member(p_circle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select auth.uid() is not null and exists (
    select 1 from public.user_circles uc
    where uc.circle_id = p_circle_id and uc.user_id = auth.uid()
  );
$$;

create or replace function public.can_read_community_post(p_post_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.posts p
    left join public.circles c on c.id = p.circle_id
    where p.id = p_post_id
      and (p.circle_id is null or c.visibility = 'public' or public.is_circle_member(c.id))
  );
$$;

create or replace function public.can_read_community_comment(p_comment_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.comments c
    where c.id = p_comment_id and public.can_read_community_post(c.post_id)
  );
$$;

revoke all on function public.is_circle_member(uuid) from public;
revoke all on function public.can_read_community_post(uuid) from public;
revoke all on function public.can_read_community_comment(uuid) from public;
grant execute on function public.is_circle_member(uuid) to anon, authenticated, service_role;
grant execute on function public.can_read_community_post(uuid) to anon, authenticated, service_role;
grant execute on function public.can_read_community_comment(uuid) to anon, authenticated, service_role;

alter table public.circles enable row level security;
alter table public.posts enable row level security;
alter table public.comments enable row level security;
alter table public.likes enable row level security;
alter table public.saved_posts enable row level security;
alter table public.user_circles enable row level security;
alter table public.comment_likes enable row level security;
alter table public.recipes enable row level security;
alter table public.user_saved_recipes enable row level security;
alter table public.free_weekly_recipe_assignments enable row level security;

revoke all on table public.free_weekly_recipe_assignments from public, anon, authenticated;
grant select on table public.free_weekly_recipe_assignments to anon, authenticated;
grant select, insert, update, delete on table public.free_weekly_recipe_assignments to service_role;

drop policy if exists "Anyone can read cook together recipes" on public.recipes;
drop policy if exists "Read eligible Cook Together recipes" on public.recipes;
create policy "Read eligible Cook Together recipes"
on public.recipes for select to anon, authenticated
using (cook_together = true and public.can_access_cook_together_recipe(id));
drop policy if exists "Restrict Cook Together recipe reads to Pro or weekly assignment" on public.recipes;
create policy "Restrict Cook Together recipe reads to Pro or weekly assignment"
on public.recipes as restrictive for select to anon, authenticated
using (cook_together is not true or public.can_access_cook_together_recipe(id));

drop policy if exists "Read current weekly recipe assignment" on public.free_weekly_recipe_assignments;
create policy "Read current weekly recipe assignment"
on public.free_weekly_recipe_assignments for select to anon, authenticated
using (week_start = date_trunc('week', current_date::timestamp)::date);

drop policy if exists "Users can CRUD own saved recipes" on public.user_saved_recipes;
drop policy if exists "Users can read own saved recipe ids" on public.user_saved_recipes;
drop policy if exists "Users can save accessible recipes" on public.user_saved_recipes;
drop policy if exists "Users can update own accessible saved recipes" on public.user_saved_recipes;
drop policy if exists "Users can delete own saved recipes" on public.user_saved_recipes;
drop policy if exists "Restrict saved recipe access" on public.user_saved_recipes;
drop policy if exists "Restrict reading own saved recipe ids" on public.user_saved_recipes;
drop policy if exists "Restrict saving accessible recipes" on public.user_saved_recipes;
drop policy if exists "Restrict updating accessible saved recipes" on public.user_saved_recipes;
drop policy if exists "Restrict deleting own saved recipes" on public.user_saved_recipes;
create policy "Users can read own saved recipe ids"
on public.user_saved_recipes for select to authenticated
using (auth.uid() = user_id);
create policy "Users can save accessible recipes"
on public.user_saved_recipes for insert to authenticated
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Users can update own accessible saved recipes"
on public.user_saved_recipes for update to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Users can delete own saved recipes"
on public.user_saved_recipes for delete to authenticated
using (auth.uid() = user_id);
create policy "Restrict reading own saved recipe ids"
on public.user_saved_recipes as restrictive for select to authenticated
using (auth.uid() = user_id);
create policy "Restrict saving accessible recipes"
on public.user_saved_recipes as restrictive for insert to authenticated
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Restrict updating accessible saved recipes"
on public.user_saved_recipes as restrictive for update to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Restrict deleting own saved recipes"
on public.user_saved_recipes as restrictive for delete to authenticated
using (auth.uid() = user_id);

drop policy if exists "Anyone can read circles" on public.circles;
drop policy if exists "Read public circles or joined private circles" on public.circles;
create policy "Anyone can browse Circle directory"
on public.circles for select to anon, authenticated using (true);

drop policy if exists "Allow read posts" on public.posts;
create policy "Read global public and joined Circle posts"
on public.posts for select to anon, authenticated
using (circle_id is null or public.can_read_community_post(id));

drop policy if exists "Auth can insert posts" on public.posts;
create policy "Authenticated users can create global or joined Circle posts"
on public.posts for insert to authenticated
with check (
  auth.uid() is not null
  and (circle_id is null or public.is_circle_member(circle_id))
  and ((anonymous is true and user_id is null) or (anonymous is not true and user_id = auth.uid()))
);

drop policy if exists "Allow read comments" on public.comments;
create policy "Read comments on readable posts"
on public.comments for select to anon, authenticated
using (public.can_read_community_post(post_id));

drop policy if exists "Users can insert own comments" on public.comments;
create policy "Members can comment on readable posts"
on public.comments for insert to authenticated
with check (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Allow read likes" on public.likes;
create policy "Read likes on readable posts"
on public.likes for select to anon, authenticated
using (public.can_read_community_post(post_id));

drop policy if exists "Users can insert own likes" on public.likes;
create policy "Users can like readable posts"
on public.likes for insert to authenticated
with check (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Allow read saved_posts" on public.saved_posts;
create policy "Read saves on readable posts"
on public.saved_posts for select to anon, authenticated
using (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Users can insert own saves" on public.saved_posts;
create policy "Users can save readable posts"
on public.saved_posts for insert to authenticated
with check (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Anyone can read comment likes" on public.comment_likes;
create policy "Read comment likes on readable posts"
on public.comment_likes for select to anon, authenticated
using (public.can_read_community_comment(comment_id));

drop policy if exists "Users can like comments" on public.comment_likes;
create policy "Users can like comments on readable posts"
on public.comment_likes for insert to authenticated
with check (auth.uid() = user_id and public.can_read_community_comment(comment_id));

drop policy if exists "Users can CRUD own user_circles" on public.user_circles;
create policy "Users can read own Circle memberships"
on public.user_circles for select to authenticated using (auth.uid() = user_id);
create policy "Users can join Circles as themselves"
on public.user_circles for insert to authenticated with check (auth.uid() = user_id);
create policy "Users can leave Circles"
on public.user_circles for delete to authenticated using (auth.uid() = user_id);

create table if not exists public.circle_prompts (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid references public.circles(id) on delete cascade not null,
  prompt text not null,
  is_official boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists circle_prompts_circle_id_idx on public.circle_prompts(circle_id);
alter table public.circle_prompts enable row level security;

drop policy if exists "Anyone can read circle prompts" on public.circle_prompts;
create policy "Read prompts for public or joined Circles"
on public.circle_prompts for select to anon, authenticated
using (
  exists (
    select 1 from public.circles c
    where c.id = circle_prompts.circle_id
      and (c.visibility = 'public' or public.is_circle_member(c.id))
  )
);

create or replace function public.trending_post_tags(limit_n int default 5)
returns table(tag text, count bigint)
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  select p.tag, count(*)::bigint
  from public.posts p
  left join public.circles c on c.id = p.circle_id
  where p.circle_id is null or public.is_circle_member(p.circle_id)
  group by p.tag
  order by count(*) desc, p.tag
  limit greatest(1, coalesce(limit_n, 5));
$$;

revoke all on function public.trending_post_tags(int) from public;
grant execute on function public.trending_post_tags(int) to anon, authenticated;

-- Main feed keeps legacy global posts and posts from the user's joined Circles.
create or replace function public.get_community_global_feed(p_limit integer default 50)
returns setof public.posts
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  select p.*
  from public.posts p
  left join public.circles c on c.id = p.circle_id
  where p.circle_id is null or public.is_circle_member(p.circle_id)
  order by p.created_at desc, p.id
  limit greatest(1, least(coalesce(p_limit, 50), 100));
$$;

revoke all on function public.get_community_global_feed(integer) from public;
grant execute on function public.get_community_global_feed(integer) to anon, authenticated;

-- Deterministic 7-day trend: up to four posts from joined Circles, ranked by likes plus replies.
create or replace function public.get_trending_circle_posts()
returns table(
  circle_id uuid,
  circle_name text,
  post_id uuid,
  content text,
  tag text,
  anonymous boolean,
  author_initials text,
  author_name text,
  created_at timestamptz,
  likes_count bigint,
  replies_count bigint
)
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  with engagement as (
    select p.id, p.circle_id, c.name as circle_name, p.content, p.tag,
      p.anonymous, p.author_initials, p.author_name, p.created_at,
      count(distinct l.id)::bigint as likes_count,
      count(distinct cm.id)::bigint as replies_count
    from public.posts p
    join public.circles c on c.id = p.circle_id
    left join public.likes l on l.post_id = p.id
    left join public.comments cm on cm.post_id = p.id
    where p.created_at >= now() - interval '7 days'
      and public.is_circle_member(c.id)
    group by p.id, p.circle_id, c.name, p.content, p.tag, p.anonymous,
      p.author_initials, p.author_name, p.created_at
  )
  select e.circle_id, e.circle_name, e.id, e.content, e.tag, e.anonymous,
    e.author_initials, e.author_name, e.created_at, e.likes_count, e.replies_count
  from engagement e
  order by e.likes_count + e.replies_count desc, e.created_at desc, e.id
  limit 4;
$$;

revoke all on function public.get_trending_circle_posts() from public;
grant execute on function public.get_trending_circle_posts() to anon, authenticated;

-- Private Community Presence channel policies. RLS on realtime.messages is
-- managed by Supabase and must already be enabled; never alter it here.
drop policy if exists "Community Presence auth guard select" on realtime.messages;
create policy "Community Presence auth guard select"
on realtime.messages as restrictive for select to public
using (
  extension <> 'presence'
  or realtime.topic() <> 'community:presence:v1'
  or auth.uid() is not null
);

drop policy if exists "Community Presence auth guard insert" on realtime.messages;
create policy "Community Presence auth guard insert"
on realtime.messages as restrictive for insert to public
with check (
  extension <> 'presence'
  or realtime.topic() <> 'community:presence:v1'
  or auth.uid() is not null
);

drop policy if exists "Authenticated users can read Community Presence" on realtime.messages;
create policy "Authenticated users can read Community Presence"
on realtime.messages for select to authenticated
using (
  extension = 'presence'
  and realtime.topic() = 'community:presence:v1'
  and auth.uid() is not null
);

drop policy if exists "Authenticated users can track Community Presence" on realtime.messages;
create policy "Authenticated users can track Community Presence"
on realtime.messages for insert to authenticated
with check (
  extension = 'presence'
  and realtime.topic() = 'community:presence:v1'
  and auth.uid() is not null
);

comment on column public.posts.circle_id is
  'Circle for a Circle-scoped post. NULL preserves legacy global posts and older-client writes.';
comment on column public.circles.visibility is
  'Public Circles are readable by everyone; private Circle content requires membership.';
-- Current versioned Mind 60/40 and Body/Bond 60/10/30 scoring model. Keep aligned with migration 20261016120000_pillar_score_60_40_10_30.sql.
begin;

-- Version the scoring transition separately from Change 07. Start on the next
-- Monday so no in-progress week mixes formulas. Future scoring models get rows.
create table if not exists public.dad_score_model_config (
  model_version text primary key,
  effective_week_start date not null check (extract(isodow from effective_week_start) = 1),
  manual_weight numeric not null check (manual_weight between 0 and 100),
  mind_checkin_weight numeric not null check (mind_checkin_weight between 0 and 100),
  checkin_weight numeric not null check (checkin_weight between 0 and 100),
  other_weight numeric not null check (other_weight between 0 and 100),
  created_at timestamptz not null default now(),
  constraint dad_score_model_config_mind_weights_sum_to_100
    check (manual_weight + mind_checkin_weight = 100),
  constraint dad_score_model_config_body_bond_weights_sum_to_100
    check (manual_weight + checkin_weight + other_weight = 100)
);

alter table public.dad_score_model_config enable row level security;
drop policy if exists dad_score_model_config_read on public.dad_score_model_config;
create policy dad_score_model_config_read on public.dad_score_model_config
  for select to authenticated using (true);
revoke all on public.dad_score_model_config from public, anon;
revoke insert, update, delete on public.dad_score_model_config from authenticated;
grant select on public.dad_score_model_config to authenticated, service_role;

insert into public.dad_score_model_config (
  model_version, effective_week_start, manual_weight, mind_checkin_weight, checkin_weight, other_weight
)
values (
  '60_40_10_30_v1', date_trunc('week', current_date)::date + 7, 60, 40, 10, 30
)
on conflict (model_version) do nothing;

create or replace function public.calculate_dad_score_period(
  p_user_id uuid,
  p_start_date date,
  p_end_date date,
  p_start_time timestamptz,
  p_end_time timestamptz
)
returns table (
  mind_score numeric,
  body_score numeric,
  bond_score numeric,
  mind_has_data boolean,
  body_has_data boolean,
  bond_has_data boolean
)
language plpgsql stable security definer set search_path = public
as $$
declare
  v_nonmanual record;
  v_manual record;
  v_checkins record;
  v_change_07_week date;
  v_model_effective_week date;
  v_manual_weight numeric;
  v_mind_checkin_weight numeric;
  v_checkin_weight numeric;
  v_other_weight numeric;
  v_mind_checkin_days integer;
begin
  if auth.role() = 'authenticated' and auth.uid() is distinct from p_user_id then
    raise exception using errcode = '42501', message = 'score_user_mismatch';
  end if;

  select effective_week_start into v_change_07_week
  from public.activity_score_config where singleton = true;
  if v_change_07_week is null then
    raise exception using errcode = '55000', message = 'activity_score_config_missing';
  end if;

  select effective_week_start, manual_weight, mind_checkin_weight, checkin_weight, other_weight
  into v_model_effective_week, v_manual_weight, v_mind_checkin_weight, v_checkin_weight, v_other_weight
  from public.dad_score_model_config where model_version = '60_40_10_30_v1';
  if v_model_effective_week is null then
    raise exception using errcode = '55000', message = 'score_model_config_missing';
  end if;

  select * into v_nonmanual
  from public.calculate_dad_score_nonmanual_period(
    p_user_id, p_start_date, p_end_date, p_start_time, p_end_time
  );

  -- Preserve the original pre-Change-07 model for closed historical weeks.
  if p_start_date < v_change_07_week then
    mind_score := v_nonmanual.mind_score;
    body_score := v_nonmanual.body_score;
    bond_score := v_nonmanual.bond_score;
    mind_has_data := v_nonmanual.mind_has_data;
    body_has_data := v_nonmanual.body_has_data;
    bond_has_data := v_nonmanual.bond_has_data;
    return next;
    return;
  end if;

  select * into v_manual
  from public.calculate_manual_activity_period(p_user_id, p_start_date, p_end_date);

  -- Preserve the existing Change 07 formula for its full historical interval.
  if p_start_date < v_model_effective_week then
    mind_score := least(100, greatest(0, coalesce(v_nonmanual.mind_score, 0)) * 0.30 + coalesce(v_manual.mind_manual_points, 0));
    body_score := least(100, greatest(0, coalesce(v_nonmanual.body_score, 0)) * 0.30 + coalesce(v_manual.body_manual_points, 0));
    bond_score := least(100, greatest(0, coalesce(v_nonmanual.bond_score, 0)) * 0.30 + coalesce(v_manual.bond_manual_points, 0));
    mind_has_data := v_nonmanual.mind_has_data or v_manual.mind_manual_has_data;
    body_has_data := v_nonmanual.body_has_data or v_manual.body_manual_has_data;
    bond_has_data := v_nonmanual.bond_has_data or v_manual.bond_manual_has_data;
    return next;
    return;
  end if;

  -- Mind check-in credit is proportional to distinct days with a Mood response.
  -- Answers, including historical Stress, never alter score credit.
  select count(distinct m.date)::integer into v_mind_checkin_days
  from public.mood_logs m
  where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
    and m.mood_value is not null;

  -- Body and Bond receive their participation credit when Energy or Connection
  -- is present at least once in the week. Answer values never affect credit.
  select
    exists (
      select 1 from public.mood_logs m
      where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
        and m.energy_level is not null
    ) as body_completed,
    exists (
      select 1 from public.mood_logs m
      where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
        and m.connection_level is not null
    ) as bond_completed
  into v_checkins;

  -- Mood and Stress remain recorded for wellbeing guidance and history, but
  -- answer values do not score. Seven daily Mind check-ins earn 40 points.
  mind_score := least(100,
    coalesce(v_manual.mind_manual_points, 0) * v_manual_weight / 70.0
      + least(coalesce(v_mind_checkin_days, 0), 7) * v_mind_checkin_weight / 7.0
  );
  body_score := least(100,
    coalesce(v_manual.body_manual_points, 0) * v_manual_weight / 70.0
      + case when v_checkins.body_completed then v_checkin_weight else 0 end
      + greatest(0, coalesce(v_nonmanual.body_score, 0)) * v_other_weight / 100.0
  );
  bond_score := least(100,
    coalesce(v_manual.bond_manual_points, 0) * v_manual_weight / 70.0
      + case when v_checkins.bond_completed then v_checkin_weight else 0 end
      + greatest(0, coalesce(v_nonmanual.bond_score, 0)) * v_other_weight / 100.0
  );

  mind_has_data := v_manual.mind_manual_has_data or coalesce(v_mind_checkin_days, 0) > 0;
  body_has_data := v_manual.body_manual_has_data or v_checkins.body_completed or v_nonmanual.body_has_data;
  bond_has_data := v_manual.bond_manual_has_data or v_checkins.bond_completed or v_nonmanual.bond_has_data;
  return next;
end;
$$;

revoke all on function public.calculate_dad_score_period(uuid, date, date, timestamptz, timestamptz) from public, anon;
grant execute on function public.calculate_dad_score_period(uuid, date, date, timestamptz, timestamptz) to authenticated, service_role;

-- Score shape stays compatible. Suppress trend comparison in the first full
-- week of the new formula; comparisons resume once both weeks use this model.
create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when previous_scores.mind_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start) then previous_scores.mind_score end as previous_mind_score,
  case when previous_scores.body_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start) then previous_scores.body_score end as previous_body_score,
  case when previous_scores.bond_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start) then previous_scores.bond_score end as previous_bond_score,
  case when previous_scores.mind_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start)
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when previous_scores.body_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start)
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when previous_scores.bond_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start)
    then current_scores.bond_score - previous_scores.bond_score end as bond_week_change,
  round((current_scores.mind_score + current_scores.body_score + current_scores.bond_score) / 3.0)::integer as total_score,
  case
    when current_scores.mind_score <= current_scores.body_score and current_scores.mind_score <= current_scores.bond_score then 'mind'
    when current_scores.body_score <= current_scores.bond_score then 'body'
    else 'bond'
  end as weakest_pillar,
  case
    when not exists (select 1 from public.mood_logs m where m.user_id = p.user_id and m.date = current_date) then 'checkin'::text
    else (
      select actions.action from lateral (values
        (current_scores.mind_score, true, 'mind_breathing'::text, 1),
        (current_scores.body_score, not exists (
          select 1 from public.workout_sessions w where w.user_id = p.user_id
            and w.performed_at >= current_date::timestamptz and w.performed_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.activity_date = current_date
            and (a.pillar = 'body' or (a.pillar = 'bond' and a.activity_type = 'mini_partners'))
        ), 'body_workout'::text, 2),
        (current_scores.bond_score, not exists (
          select 1 from public.journal_entries j where j.user_id = p.user_id
            and j.created_at >= current_date::timestamptz and j.created_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.bond_logs bl where bl.user_id = p.user_id
            and bl.created_at >= current_date::timestamptz and bl.created_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.present_dad_sessions pds where pds.user_id = p.user_id and pds.status = 'completed'
            and pds.completed_at >= current_date::timestamptz and pds.completed_at < (current_date + 1)::timestamptz
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.pillar = 'bond' and a.activity_date = current_date
        ), 'bond_present_mode'::text, 3)
      ) as actions(score, available, action, priority)
      where actions.available order by actions.score, actions.priority limit 1
    )
  end as recommended_action,
  public.is_dad_score_baseline_available(
    p.created_at, score_config.effective_week_start, current_week.week_start
  ) as baseline_available
from public.user_profile p
cross join (select date_trunc('week', current_date)::date as week_start) current_week
cross join public.activity_score_config score_config
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_period(
  p.user_id, current_week.week_start, current_week.week_start + 7,
  current_week.week_start::timestamptz, (current_week.week_start + 7)::timestamptz
) current_scores
cross join lateral public.calculate_dad_score_period(
  p.user_id, current_week.week_start - 7, current_week.week_start,
  (current_week.week_start - 7)::timestamptz, current_week.week_start::timestamptz
) previous_scores;

grant select on public.dad_score_view to authenticated;

-- Keep raw history, but label each period's formula so the Pro API can avoid
-- comparing bars calculated under different models.
create or replace view public.dad_score_history_view
  with (security_invoker = true)
as
select
  p.user_id,
  weeks.week_start,
  round((scores.mind_score + scores.body_score + scores.bond_score) / 3.0)::integer as total_score,
  scores.mind_score,
  scores.body_score,
  scores.bond_score,
  scores.mind_has_data,
  scores.body_has_data,
  scores.bond_has_data,
  case
    when weeks.week_start < activity_config.effective_week_start then 'legacy'
    when weeks.week_start < model_config.effective_week_start then 'change_07_70_30'
    else model_config.model_version
  end as score_model_version
from public.user_profile p
cross join generate_series(0, 7) as offsets(week_offset)
cross join lateral (
  select (date_trunc('week', current_date)::date - (week_offset * 7))::date as week_start
) weeks
cross join public.activity_score_config activity_config
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_period(
  p.user_id, weeks.week_start, weeks.week_start + 7,
  weeks.week_start::timestamptz, (weeks.week_start + 7)::timestamptz
) scores;

revoke all on public.dad_score_history_view from anon, authenticated;
grant select on public.dad_score_history_view to service_role;

-- Public Community avatar lookup is limited to explicitly requested, visible non-anonymous contributions.
create or replace function public.get_community_author_avatars(
  p_post_ids uuid[],
  p_comment_ids uuid[]
)
returns table(contribution_id uuid, avatar_url text)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select post.id, nullif(btrim(profile.avatar_url), '')
  from public.posts post
  join public.user_profile profile on profile.user_id = post.user_id
  where auth.uid() is not null
    and post.id = any(coalesce(p_post_ids, '{}'::uuid[]))
    and coalesce(cardinality(p_post_ids), 0) + coalesce(cardinality(p_comment_ids), 0) <= 250
    and post.anonymous is false
    and public.can_read_community_post(post.id)
    and nullif(btrim(profile.avatar_url), '') is not null

  union all

  select comment.id, nullif(btrim(profile.avatar_url), '')
  from public.comments comment
  join public.user_profile profile on profile.user_id = comment.user_id
  where auth.uid() is not null
    and comment.id = any(coalesce(p_comment_ids, '{}'::uuid[]))
    and coalesce(cardinality(p_post_ids), 0) + coalesce(cardinality(p_comment_ids), 0) <= 250
    and comment.anonymous is false
    and public.can_read_community_post(comment.post_id)
    and nullif(btrim(profile.avatar_url), '') is not null;
$$;

revoke all on function public.get_community_author_avatars(uuid[], uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.get_community_author_avatars(uuid[], uuid[])
  to authenticated;


-- Phase 2: prospective Mind participation and stable scoring calendar.
-- Forward-only model. Leave the next calendar week for rollout.
create table if not exists public.mind_score_model_config (
  model_version text primary key check (model_version = 'mind_70_30_v2'),
  effective_week_start date not null check (extract(isodow from effective_week_start) = 1),
  activity_target numeric not null default 28 check (activity_target = 28)
);
insert into public.mind_score_model_config values
  ('mind_70_30_v2', (date_trunc('week', now() at time zone 'UTC') + interval '14 days')::date, 28) on conflict (model_version) do nothing;
alter table public.mind_score_model_config enable row level security;
revoke all on public.mind_score_model_config from public, anon, authenticated;
grant select on public.mind_score_model_config to authenticated;
grant all on public.mind_score_model_config to service_role;
drop policy if exists mind_model_read on public.mind_score_model_config;
create policy mind_model_read on public.mind_score_model_config for select to authenticated using (true);

-- No user backfill. Capture the prior zone on the first subsequent profile change.
-- Zone changes activate at next Monday midnight in the requested new zone.
create table if not exists public.scoring_timezone_history (
  user_id uuid not null references auth.users(id) on delete cascade,
  effective_week_start date not null,
  effective_at timestamptz not null,
  timezone text not null,
  primary key (user_id, effective_week_start)
);
alter table public.scoring_timezone_history enable row level security;
revoke all on public.scoring_timezone_history from public, anon, authenticated;
grant select on public.scoring_timezone_history to authenticated;
grant all on public.scoring_timezone_history to service_role;
drop policy if exists scoring_timezone_read on public.scoring_timezone_history;
create policy scoring_timezone_read on public.scoring_timezone_history for select to authenticated using (user_id = auth.uid());

create or replace function public.scoring_timezone_at(p_user_id uuid, p_at timestamptz)
returns text language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce(
    (select h.timezone from public.scoring_timezone_history h where h.user_id = p_user_id and h.effective_at <= p_at order by h.effective_at desc limit 1),
    (select z.name from public.user_profile p join pg_timezone_names z on z.name = p.timezone where p.user_id = p_user_id),
    'UTC');
$$;
revoke all on function public.scoring_timezone_at(uuid,timestamptz) from public, anon, authenticated;
grant execute on function public.scoring_timezone_at(uuid,timestamptz) to service_role;

create or replace function public.capture_scoring_timezone()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare old_zone text; new_zone text; next_week date;
begin
  new_zone := coalesce(nullif(new.timezone, ''), 'UTC');
  if not exists (select 1 from pg_timezone_names where name = new_zone) then
    raise exception using errcode = '22023', message = 'invalid_scoring_timezone';
  end if;
  if tg_op = 'INSERT' then
    insert into public.scoring_timezone_history values (new.user_id, '-infinity', '-infinity', new_zone) on conflict do nothing;
  elsif new.timezone is distinct from old.timezone then
    select h.timezone into old_zone from public.scoring_timezone_history h where h.user_id=old.user_id and h.effective_at<=now() order by h.effective_at desc limit 1;
    old_zone := coalesce(old_zone,(select name from pg_timezone_names where name=old.timezone),'UTC');
    insert into public.scoring_timezone_history values (old.user_id, '-infinity', '-infinity', old_zone) on conflict do nothing;
    -- Pending westward changes may still be in Sunday despite the old clock
    -- reading Monday. Do not skip the pending scoring week when editing again.
    next_week := date_trunc('week', least((now() at time zone old_zone)::date,
      coalesce((select min(effective_week_start)-1 from public.scoring_timezone_history
        where user_id=old.user_id and effective_at>now()), 'infinity'::date)))::date + 7;
    if next_week::timestamp at time zone new_zone <= now() then next_week := next_week + 7; end if;
    -- Replace only unactivated requests; keep all effective history immutable.
    delete from public.scoring_timezone_history where user_id=old.user_id and effective_at>now();
    insert into public.scoring_timezone_history values (old.user_id, next_week, next_week::timestamp at time zone new_zone, new_zone)
      on conflict (user_id,effective_week_start) do update set timezone=excluded.timezone, effective_at=excluded.effective_at;
  end if;
  return new;
end;
$$;
revoke all on function public.capture_scoring_timezone() from public, anon, authenticated;
drop trigger if exists capture_scoring_timezone on public.user_profile;
create trigger capture_scoring_timezone after insert or update of timezone on public.user_profile
  for each row execute function public.capture_scoring_timezone();

create or replace function public.scoring_week_boundary(p_user_id uuid, p_week date)
returns timestamptz language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce(
    (select h.effective_at from public.scoring_timezone_history h where h.user_id=p_user_id and h.effective_week_start=p_week),
    p_week::timestamp at time zone coalesce(
      (select h.timezone from public.scoring_timezone_history h where h.user_id=p_user_id and h.effective_week_start<=p_week order by h.effective_week_start desc limit 1),
      public.scoring_timezone_at(p_user_id, now())));
$$;
revoke all on function public.scoring_week_boundary(uuid,date) from public, anon, authenticated;
grant execute on function public.scoring_week_boundary(uuid,date) to service_role;

-- A westward change can delay Monday beyond midnight in the old zone.
-- Keep that overlap in Sunday until the new Monday boundary actually arrives.
create or replace function public.scoring_date_at(p_user_id uuid,p_at timestamptz)
returns date language sql stable security definer set search_path=pg_catalog,public as $$
  select least((p_at at time zone public.scoring_timezone_at(p_user_id,p_at))::date,
    coalesce((select min(effective_week_start)-1 from public.scoring_timezone_history
      where user_id=p_user_id and effective_at>p_at), 'infinity'::date));
$$;
revoke all on function public.scoring_date_at(uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.scoring_date_at(uuid,timestamptz) to service_role;

-- Stable date labels for new journal rows; edits never move their scoring date.
alter table public.journal_entries add column if not exists scoring_date date;
create or replace function public.stamp_journal_scoring_date()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if tg_op = 'UPDATE' then
    new.scoring_date := old.scoring_date;
    new.created_at := old.created_at;
  else
    new.scoring_date := public.scoring_date_at(new.user_id,new.created_at);
  end if;
  return new;
end;
$$;
revoke all on function public.stamp_journal_scoring_date() from public, anon, authenticated;
drop trigger if exists stamp_journal_scoring_date on public.journal_entries;
create trigger stamp_journal_scoring_date before insert or update on public.journal_entries for each row execute function public.stamp_journal_scoring_date();

create table if not exists public.mind_reset_sessions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  completed_at timestamptz not null,
  activity_date date not null,
  active_seconds integer not null check (active_seconds between 60 and 300),
  created_at timestamptz not null default now()
);
create index if not exists mind_reset_sessions_user_date on public.mind_reset_sessions(user_id,activity_date);
alter table public.mind_reset_sessions enable row level security;
revoke all on public.mind_reset_sessions from public, anon, authenticated;
grant select on public.mind_reset_sessions to authenticated;
grant all on public.mind_reset_sessions to service_role;
drop policy if exists mind_reset_read on public.mind_reset_sessions;
create policy mind_reset_read on public.mind_reset_sessions for select to authenticated using (user_id=auth.uid());
create or replace function public.complete_mind_reset(p_id uuid,p_completed_at timestamptz,p_active_seconds integer)
returns void language plpgsql security definer set search_path = pg_catalog, public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception using errcode='42501',message='authentication_required'; end if;
  if exists(select 1 from public.mind_reset_sessions where id=p_id and user_id=uid) then return; end if;
  if p_id is null
     or p_completed_at is null
     or p_active_seconds is null
     or p_active_seconds not between 60 and 300
     or p_completed_at > now()
     or p_completed_at < now() - interval '8 days' then
    raise exception using errcode='22023',message='invalid_mind_reset';
  end if;
  insert into public.mind_reset_sessions(id,user_id,completed_at,activity_date,active_seconds)
    values(p_id,uid,p_completed_at,public.scoring_date_at(uid,p_completed_at),p_active_seconds) on conflict (id) do nothing;
  if not exists(select 1 from public.mind_reset_sessions where id=p_id and user_id=uid) then
    raise exception using errcode='42501',message='mind_reset_owner_mismatch';
  end if;
end;
$$;
revoke all on function public.complete_mind_reset(uuid,timestamptz,integer) from public,anon;
grant execute on function public.complete_mind_reset(uuid,timestamptz,integer) to authenticated;

create or replace function public.calculate_dad_score_period_pre_phase2(
  p_user_id uuid,
  p_start_date date,
  p_end_date date,
  p_start_time timestamptz,
  p_end_time timestamptz
)
returns table (
  mind_score numeric,
  body_score numeric,
  bond_score numeric,
  mind_has_data boolean,
  body_has_data boolean,
  bond_has_data boolean
)
language plpgsql stable security definer set search_path = public
as $$
declare
  v_nonmanual record;
  v_manual record;
  v_checkins record;
  v_change_07_week date;
  v_model_effective_week date;
  v_manual_weight numeric;
  v_mind_checkin_weight numeric;
  v_checkin_weight numeric;
  v_other_weight numeric;
  v_mind_checkin_days integer;
begin
  if auth.role() = 'authenticated' and auth.uid() is distinct from p_user_id then
    raise exception using errcode = '42501', message = 'score_user_mismatch';
  end if;

  select effective_week_start into v_change_07_week
  from public.activity_score_config where singleton = true;
  if v_change_07_week is null then
    raise exception using errcode = '55000', message = 'activity_score_config_missing';
  end if;

  select effective_week_start, manual_weight, mind_checkin_weight, checkin_weight, other_weight
  into v_model_effective_week, v_manual_weight, v_mind_checkin_weight, v_checkin_weight, v_other_weight
  from public.dad_score_model_config where model_version = '60_40_10_30_v1';
  if v_model_effective_week is null then
    raise exception using errcode = '55000', message = 'score_model_config_missing';
  end if;

  select * into v_nonmanual
  from public.calculate_dad_score_nonmanual_period(
    p_user_id, p_start_date, p_end_date, p_start_time, p_end_time
  );

  -- Preserve the original pre-Change-07 model for closed historical weeks.
  if p_start_date < v_change_07_week then
    mind_score := v_nonmanual.mind_score;
    body_score := v_nonmanual.body_score;
    bond_score := v_nonmanual.bond_score;
    mind_has_data := v_nonmanual.mind_has_data;
    body_has_data := v_nonmanual.body_has_data;
    bond_has_data := v_nonmanual.bond_has_data;
    return next;
    return;
  end if;

  select * into v_manual
  from public.calculate_manual_activity_period(p_user_id, p_start_date, p_end_date);

  -- Preserve the existing Change 07 formula for its full historical interval.
  if p_start_date < v_model_effective_week then
    mind_score := least(100, greatest(0, coalesce(v_nonmanual.mind_score, 0)) * 0.30 + coalesce(v_manual.mind_manual_points, 0));
    body_score := least(100, greatest(0, coalesce(v_nonmanual.body_score, 0)) * 0.30 + coalesce(v_manual.body_manual_points, 0));
    bond_score := least(100, greatest(0, coalesce(v_nonmanual.bond_score, 0)) * 0.30 + coalesce(v_manual.bond_manual_points, 0));
    mind_has_data := v_nonmanual.mind_has_data or v_manual.mind_manual_has_data;
    body_has_data := v_nonmanual.body_has_data or v_manual.body_manual_has_data;
    bond_has_data := v_nonmanual.bond_has_data or v_manual.bond_manual_has_data;
    return next;
    return;
  end if;

  -- Mind check-in credit is proportional to distinct days with a Mood response.
  -- Answers, including historical Stress, never alter score credit.
  select count(distinct m.date)::integer into v_mind_checkin_days
  from public.mood_logs m
  where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
    and m.mood_value is not null;

  -- Body and Bond receive their participation credit when Energy or Connection
  -- is present at least once in the week. Answer values never affect credit.
  select
    exists (
      select 1 from public.mood_logs m
      where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
        and m.energy_level is not null
    ) as body_completed,
    exists (
      select 1 from public.mood_logs m
      where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
        and m.connection_level is not null
    ) as bond_completed
  into v_checkins;

  -- Mood and Stress remain recorded for wellbeing guidance and history, but
  -- answer values do not score. Seven daily Mind check-ins earn 40 points.
  mind_score := least(100,
    coalesce(v_manual.mind_manual_points, 0) * v_manual_weight / 70.0
      + least(coalesce(v_mind_checkin_days, 0), 7) * v_mind_checkin_weight / 7.0
  );
  body_score := least(100,
    coalesce(v_manual.body_manual_points, 0) * v_manual_weight / 70.0
      + case when v_checkins.body_completed then v_checkin_weight else 0 end
      + greatest(0, coalesce(v_nonmanual.body_score, 0)) * v_other_weight / 100.0
  );
  bond_score := least(100,
    coalesce(v_manual.bond_manual_points, 0) * v_manual_weight / 70.0
      + case when v_checkins.bond_completed then v_checkin_weight else 0 end
      + greatest(0, coalesce(v_nonmanual.bond_score, 0)) * v_other_weight / 100.0
  );

  mind_has_data := v_manual.mind_manual_has_data or coalesce(v_mind_checkin_days, 0) > 0;
  body_has_data := v_manual.body_manual_has_data or v_checkins.body_completed or v_nonmanual.body_has_data;
  bond_has_data := v_manual.bond_manual_has_data or v_checkins.bond_completed or v_nonmanual.bond_has_data;
  return next;
end;
$$;

revoke all on function public.calculate_dad_score_period_pre_phase2(uuid, date, date, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.calculate_dad_score_period_pre_phase2(uuid, date, date, timestamptz, timestamptz) to service_role;


-- Helpers used by security-invoker views must be callable only for the owner.
create or replace function public.scoring_current_date(p_user_id uuid)
returns date language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare account_day date; effective_day date;
begin
  if auth.role() <> 'service_role' and auth.uid() is distinct from p_user_id then
    raise exception using errcode='42501',message='score_user_mismatch';
  end if;
  account_day := public.scoring_date_at(p_user_id,now());
  select effective_week_start into strict effective_day from public.mind_score_model_config where model_version='mind_70_30_v2';
  if account_day >= effective_day then
    return account_day;
  end if;
  -- Do not let the database Monday activate a western account on its Sunday.
  return least(current_date, effective_day - 1);
end;
$$;
revoke all on function public.scoring_current_date(uuid) from public,anon;
grant execute on function public.scoring_current_date(uuid) to authenticated,service_role;

create or replace function public.get_scoring_calendar()
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare uid uuid := auth.uid(); zone text;
begin
  if uid is null then raise exception using errcode='42501',message='authentication_required'; end if;
  -- Send the baseline plus all dated changes, so reloading after travel does
  -- not reinterpret earlier events using the newest timezone.
  select timezone into zone from public.scoring_timezone_history where user_id=uid order by effective_at limit 1;
  zone := coalesce(zone,public.scoring_timezone_at(uid,now()));
  return jsonb_build_object('timezone',zone,'effectiveWeekStart',
    (select effective_week_start from public.mind_score_model_config where model_version='mind_70_30_v2'),
    'changes', coalesce((select jsonb_agg(jsonb_build_object('at',effective_at,'timezone',timezone,'weekStart',effective_week_start) order by effective_at)
      from public.scoring_timezone_history where user_id=uid and isfinite(effective_at)),'[]'::jsonb));
end;
$$;
revoke all on function public.get_scoring_calendar() from public,anon;
grant execute on function public.get_scoring_calendar() to authenticated;

-- Owner-scoped boundary for display/recommendation queries. Historical callers
-- retain their database-timezone dates; only the new model uses account time.
create or replace function public.scoring_display_boundary(p_user_id uuid,p_day date)
returns timestamptz language plpgsql stable security definer set search_path=pg_catalog,public as $$
begin
  if auth.role()='authenticated' and auth.uid() is distinct from p_user_id then
    raise exception using errcode='42501',message='score_user_mismatch';
  end if;
  if p_day < (select effective_week_start from public.mind_score_model_config where model_version='mind_70_30_v2') then
    return p_day::timestamptz;
  end if;
  return public.scoring_week_boundary(p_user_id,p_day);
end;
$$;
revoke all on function public.scoring_display_boundary(uuid,date) from public,anon;
grant execute on function public.scoring_display_boundary(uuid,date) to authenticated,service_role;

create or replace function public.calculate_mind_activity_points_v2(p_user_id uuid,p_start date,p_end date)
returns numeric language sql stable security definer set search_path = pg_catalog, public as $$
  with candidates as (
    select activity_date, case when duration_minutes < 5 then 0
      when category='professional_support' then 8
      when category in ('mindfulness','social_connection') then 4
      when category in ('nature_recovery','other') then 2 else 0 end as points
    from public.activity_logs where user_id=p_user_id and pillar='mind' and activity_date>=p_start and activity_date<p_end
    union all
    select activity_date,4 from public.mind_reset_sessions where user_id=p_user_id and activity_date>=p_start and activity_date<p_end
    union all
    select coalesce(scoring_date,(created_at at time zone public.scoring_timezone_at(user_id,created_at))::date),4
    from public.journal_entries where user_id=p_user_id
  ), daily as (
    select activity_date,max(points) as points from candidates where activity_date>=p_start and activity_date<p_end group by activity_date
  ) select coalesce(sum(points),0) from daily;
$$;
revoke all on function public.calculate_mind_activity_points_v2(uuid,date,date) from public,anon,authenticated;
grant execute on function public.calculate_mind_activity_points_v2(uuid,date,date) to service_role;

create or replace function public.calculate_dad_score_nonmanual_period_v2(
  p_user_id uuid,
  p_start_date date,
  p_end_date date,
  p_start_time timestamptz,
  p_end_time timestamptz
)
returns table (
  mind_score numeric,
  body_score numeric,
  bond_score numeric,
  mind_has_data boolean,
  body_has_data boolean,
  bond_has_data boolean
)
language sql stable security definer set search_path = public
as $$
  select
    coalesce((
      select avg(case
        when m.stress_level is null then
          (m.mood_value - case when m.mood_scale_version = 1 then 1 else 0 end) * 25.0
        else ((m.mood_value - case when m.mood_scale_version = 1 then 1 else 0 end) * 25.0
          + ((5 - m.stress_level) * 25.0)) / 2.0
      end)
      from public.mood_logs m
      where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date
    ), 0) as mind_score,
    least(
      coalesce((select count(*) * 8 from public.workout_sessions w
        where w.user_id = p_user_id and w.performed_at >= p_start_time and w.performed_at < p_end_time), 0)
      + coalesce((select least(avg(s.hours) / 8 * 30, 30) from public.sleep_logs s
        where s.user_id = p_user_id and s.date >= p_start_date and s.date < p_end_date), 0)
      + coalesce((select least(avg(bm.value) / 10000 * 20, 20) from public.body_metrics bm
        where bm.user_id = p_user_id and bm.metric_type = 'steps' and bm.recorded_at >= p_start_time and bm.recorded_at < p_end_time), 0)
      + coalesce((select least(avg(bm.value) / 30 * 10, 10) from public.body_metrics bm
        where bm.user_id = p_user_id and bm.metric_type = 'active_mins' and bm.recorded_at >= p_start_time and bm.recorded_at < p_end_time), 0),
      100
    ) as body_score,
    least(
      coalesce((select count(*) * 15 from public.journal_entries j
        where j.user_id = p_user_id and j.created_at >= p_start_time and j.created_at < p_end_time), 0)
      + coalesce((select sum(case
          when not exists (select 1 from public.co_parenting_schedules s where s.user_id = p_user_id) then bl.quality * 5
          when (bl.created_at at time zone public.scoring_timezone_at(bl.user_id,bl.created_at))::date = any (select unnest(s.custody_dates) from public.co_parenting_schedules s where s.user_id = p_user_id) then bl.quality * 5
          else bl.quality * 2 end)
        from public.bond_logs bl where bl.user_id = p_user_id and bl.created_at >= p_start_time and bl.created_at < p_end_time), 0)
      + coalesce((select count(*) * 15 from public.present_dad_sessions pds
        where pds.user_id = p_user_id and pds.status = 'completed' and pds.completed_at >= p_start_time and pds.completed_at < p_end_time), 0),
      100
    ) as bond_score,
    exists (select 1 from public.mood_logs m where m.user_id = p_user_id and m.date >= p_start_date and m.date < p_end_date),
    exists (select 1 from public.workout_sessions w where w.user_id = p_user_id and w.performed_at >= p_start_time and w.performed_at < p_end_time)
      or exists (select 1 from public.sleep_logs s where s.user_id = p_user_id and s.date >= p_start_date and s.date < p_end_date)
      or exists (select 1 from public.body_metrics bm where bm.user_id = p_user_id and bm.metric_type in ('steps', 'active_mins') and bm.recorded_at >= p_start_time and bm.recorded_at < p_end_time),
    exists (select 1 from public.journal_entries j where j.user_id = p_user_id and j.created_at >= p_start_time and j.created_at < p_end_time)
      or exists (select 1 from public.bond_logs bl where bl.user_id = p_user_id and bl.created_at >= p_start_time and bl.created_at < p_end_time)
      or exists (select 1 from public.present_dad_sessions pds where pds.user_id = p_user_id and pds.status = 'completed' and pds.completed_at >= p_start_time and pds.completed_at < p_end_time);
$$;

revoke all on function public.calculate_dad_score_nonmanual_period_v2(uuid, date, date, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.calculate_dad_score_nonmanual_period_v2(uuid, date, date, timestamptz, timestamptz) to service_role;

create or replace function public.calculate_dad_score_period(
 p_user_id uuid,p_start_date date,p_end_date date,p_start_time timestamptz,p_end_time timestamptz
) returns table(mind_score numeric,body_score numeric,bond_score numeric,mind_has_data boolean,body_has_data boolean,bond_has_data boolean)
language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare config record; prior record; manual record; weights record; days integer; activity numeric; start_at timestamptz; end_at timestamptz;
begin
  if auth.role()='authenticated' and auth.uid() is distinct from p_user_id then
    raise exception using errcode='42501',message='score_user_mismatch';
  end if;
  select * into strict config from public.mind_score_model_config where model_version='mind_70_30_v2';
  if p_start_date < config.effective_week_start then
    return query select * from public.calculate_dad_score_period_pre_phase2(p_user_id,p_start_date,p_end_date,p_start_time,p_end_time);
    return;
  end if;
  start_at := public.scoring_week_boundary(p_user_id,p_start_date);
  end_at := public.scoring_week_boundary(p_user_id,p_end_date);
  select * into prior from public.calculate_dad_score_nonmanual_period_v2(p_user_id,p_start_date,p_end_date,start_at,end_at);
  select * into manual from public.calculate_manual_activity_period(p_user_id,p_start_date,p_end_date);
  select * into weights from public.dad_score_model_config where model_version='60_40_10_30_v1';
  select count(distinct date) into days from public.mood_logs where user_id=p_user_id and date>=p_start_date and date<p_end_date and mood_value is not null;
  activity := public.calculate_mind_activity_points_v2(p_user_id,p_start_date,p_end_date);
  mind_score := least(days,7)*10 + least(activity/config.activity_target,1)*30;
  mind_has_data := days>0 or activity>0;
  body_has_data := exists(select 1 from public.mood_logs where user_id=p_user_id and date>=p_start_date and date<p_end_date and energy_level is not null);
  bond_has_data := exists(select 1 from public.mood_logs where user_id=p_user_id and date>=p_start_date and date<p_end_date and connection_level is not null);
  body_score := least(100, coalesce(manual.body_manual_points,0)*weights.manual_weight/70.0 + case when body_has_data then weights.checkin_weight else 0 end + greatest(0,coalesce(prior.body_score,0))*weights.other_weight/100.0);
  bond_score := least(100, coalesce(manual.bond_manual_points,0)*weights.manual_weight/70.0 + case when bond_has_data then weights.checkin_weight else 0 end + greatest(0,coalesce(prior.bond_score,0))*weights.other_weight/100.0);
  body_has_data := body_has_data or manual.body_manual_has_data or prior.body_has_data;
  bond_has_data := bond_has_data or manual.bond_manual_has_data or prior.bond_has_data;
  return next;
end;
$$;
revoke all on function public.calculate_dad_score_period(uuid,date,date,timestamptz,timestamptz) from public,anon;
grant execute on function public.calculate_dad_score_period(uuid,date,date,timestamptz,timestamptz) to authenticated,service_role;

create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when previous_scores.mind_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start, case when current_week.week_start >= mind_model.effective_week_start then mind_model.effective_week_start else model_config.effective_week_start end) then previous_scores.mind_score end as previous_mind_score,
  case when previous_scores.body_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start, case when current_week.week_start >= mind_model.effective_week_start then mind_model.effective_week_start else model_config.effective_week_start end) then previous_scores.body_score end as previous_body_score,
  case when previous_scores.bond_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start, case when current_week.week_start >= mind_model.effective_week_start then mind_model.effective_week_start else model_config.effective_week_start end) then previous_scores.bond_score end as previous_bond_score,
  case when previous_scores.mind_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start, case when current_week.week_start >= mind_model.effective_week_start then mind_model.effective_week_start else model_config.effective_week_start end)
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when previous_scores.body_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start, case when current_week.week_start >= mind_model.effective_week_start then mind_model.effective_week_start else model_config.effective_week_start end)
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when previous_scores.bond_has_data and current_week.week_start > greatest(score_config.effective_week_start, model_config.effective_week_start, case when current_week.week_start >= mind_model.effective_week_start then mind_model.effective_week_start else model_config.effective_week_start end)
    then current_scores.bond_score - previous_scores.bond_score end as bond_week_change,
  round((current_scores.mind_score + current_scores.body_score + current_scores.bond_score) / 3.0)::integer as total_score,
  case
    when current_scores.mind_score <= current_scores.body_score and current_scores.mind_score <= current_scores.bond_score then 'mind'
    when current_scores.body_score <= current_scores.bond_score then 'body'
    else 'bond'
  end as weakest_pillar,
  case
    when not exists (select 1 from public.mood_logs m where m.user_id = p.user_id and m.date = current_week.today) then 'checkin'::text
    else (
      select actions.action from lateral (values
        (current_scores.mind_score, true, 'mind_breathing'::text, 1),
        (current_scores.body_score, not exists (
          select 1 from public.workout_sessions w where w.user_id = p.user_id
            and w.performed_at >= public.scoring_display_boundary(p.user_id,current_week.today) and w.performed_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.activity_date = current_week.today
            and (a.pillar = 'body' or (a.pillar = 'bond' and a.activity_type = 'mini_partners'))
        ), 'body_workout'::text, 2),
        (current_scores.bond_score, not exists (
          select 1 from public.journal_entries j where j.user_id = p.user_id
            and j.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and j.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.bond_logs bl where bl.user_id = p.user_id
            and bl.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and bl.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.present_dad_sessions pds where pds.user_id = p.user_id and pds.status = 'completed'
            and pds.completed_at >= public.scoring_display_boundary(p.user_id,current_week.today) and pds.completed_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.pillar = 'bond' and a.activity_date = current_week.today
        ), 'bond_present_mode'::text, 3)
      ) as actions(score, available, action, priority)
      where actions.available order by actions.score, actions.priority limit 1
    )
  end as recommended_action,
  public.is_dad_score_baseline_available(
    p.created_at, score_config.effective_week_start, current_week.week_start
  ) as baseline_available
from public.user_profile p
cross join lateral (select public.scoring_current_date(p.user_id) as today, date_trunc('week',public.scoring_current_date(p.user_id))::date as week_start) current_week
cross join public.mind_score_model_config mind_model
cross join public.activity_score_config score_config
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_period(
  p.user_id, current_week.week_start, current_week.week_start + 7,
  current_week.week_start::timestamptz, (current_week.week_start + 7)::timestamptz
) current_scores
cross join lateral public.calculate_dad_score_period(
  p.user_id, current_week.week_start - 7, current_week.week_start,
  (current_week.week_start - 7)::timestamptz, current_week.week_start::timestamptz
) previous_scores;

grant select on public.dad_score_view to authenticated;

-- Keep raw history, but label each period's formula so the Pro API can avoid
-- comparing bars calculated under different models.
create or replace view public.dad_score_history_view
  with (security_invoker = true)
as
select
  p.user_id,
  weeks.week_start,
  round((scores.mind_score + scores.body_score + scores.bond_score) / 3.0)::integer as total_score,
  scores.mind_score,
  scores.body_score,
  scores.bond_score,
  scores.mind_has_data,
  scores.body_has_data,
  scores.bond_has_data,
  case
    when weeks.week_start < activity_config.effective_week_start then 'legacy'
    when weeks.week_start < model_config.effective_week_start then 'change_07_70_30'
    when weeks.week_start < mind_model.effective_week_start then model_config.model_version
    else mind_model.model_version
  end as score_model_version
from public.user_profile p
cross join generate_series(0, 7) as offsets(week_offset)
cross join lateral (
  select (date_trunc('week', public.scoring_current_date(p.user_id))::date - (week_offset * 7))::date as week_start
) weeks
cross join public.activity_score_config activity_config
cross join public.mind_score_model_config mind_model
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_period(
  p.user_id, weeks.week_start, weeks.week_start + 7,
  weeks.week_start::timestamptz, (weeks.week_start + 7)::timestamptz
) scores;

revoke all on public.dad_score_history_view from anon, authenticated;
grant select on public.dad_score_history_view to service_role;

-- Align the displayed history window, retaining every stored activity date and
-- the existing raw manual-points calculation and response columns.
create or replace view public.dad_manual_activity_history_view
  with (security_invoker = true)
as
select p.user_id, weeks.week_start,
  scores.mind_manual_points, scores.body_manual_points, scores.bond_manual_points
from public.user_profile p
cross join generate_series(0, 7) as offsets(week_offset)
cross join lateral (select (date_trunc('week', public.scoring_current_date(p.user_id))::date - week_offset * 7)::date as week_start) weeks
cross join public.activity_score_config config
cross join lateral public.calculate_manual_activity_period(
  p.user_id, weeks.week_start, weeks.week_start + 7
) scores
where weeks.week_start >= config.effective_week_start;
revoke all on public.dad_manual_activity_history_view from public, anon, authenticated;
grant select on public.dad_manual_activity_history_view to service_role;

create or replace function public.validate_activity_log_insert()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  utc_today date := case when public.scoring_current_date(new.user_id) >= (select effective_week_start from public.mind_score_model_config where model_version='mind_70_30_v2') then public.scoring_current_date(new.user_id) else (now() at time zone 'UTC')::date end;
begin
  if auth.uid() is not null and new.user_id <> auth.uid() then
    raise exception using errcode = '42501', message = 'activity_log_user_mismatch';
  end if;
  if exists (select 1 from public.activity_logs a
    where a.user_id = new.user_id and a.client_request_id = new.client_request_id) then
    new.logged_at := now();
    return new;
  end if;
  if new.activity_date > utc_today then
    raise exception using errcode = '22023', message = 'activity_date_cannot_be_future';
  end if;
  if new.activity_date < utc_today - 7 then
    raise exception using errcode = '22023', message = 'activity_date_exceeds_backdate_limit';
  end if;

  -- These are server-recorded audit fields; callers cannot spoof them.
  new.logged_at := now();
  new.backdated_at := case when new.activity_date < utc_today then new.activity_date else null end;
  return new;
end;
$$;

-- 20261130120000_rolling_dad_score.sql

-- Ongoing scoring uses seven account-local calendar days.
-- Existing historical weekly calculations remain unchanged.

create or replace function public.calculate_dad_score_rolling(
    p_user_id uuid,
    p_end_date date
)
returns table (
    mind_score numeric,
    body_score numeric,
    bond_score numeric,
    mind_has_data boolean,
    body_has_data boolean,
    bond_has_data boolean
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
    start_day date := p_end_date - 7;
    manual record;
    prior record;
    mind_days integer;
    body_days integer;
    bond_days integer;
    mind_activity numeric;
begin
    if auth.role() is distinct from 'service_role'
       and auth.uid() is distinct from p_user_id then
        raise exception using
            errcode = '42501',
            message = 'score_user_mismatch';
    end if;

    if p_user_id is null
       or p_end_date is null
       or not isfinite(p_end_date) then
        raise exception using
            errcode = '22023',
            message = 'invalid_scoring_period';
    end if;

    select * into manual
    from public.calculate_manual_activity_period(
        p_user_id, start_day, p_end_date
    );

    select * into prior
    from public.calculate_dad_score_nonmanual_period_v2(
        p_user_id,
        start_day,
        p_end_date,
        public.scoring_display_boundary(p_user_id, start_day),
        public.scoring_display_boundary(p_user_id, p_end_date)
    );

    select
        count(distinct date) filter (
            where mood_value is not null
        ),
        count(distinct date) filter (
            where energy_level is not null
        ),
        count(distinct date) filter (
            where connection_level is not null
        )
    into mind_days, body_days, bond_days
    from public.mood_logs
    where user_id = p_user_id
      and date >= start_day
      and date < p_end_date;

    mind_activity :=
        public.calculate_mind_activity_points_v2(
            p_user_id, start_day, p_end_date
        );

    mind_score :=
        least(mind_days, 7) * 10
        + least(1, coalesce(mind_activity, 0) / 28.0) * 30;

    body_score :=
        least(body_days, 7) * 10
        + least(
            1,
            greatest(0, coalesce(manual.body_manual_points, 0)) / 28.0
            + least(100, greatest(0, coalesce(prior.body_score, 0))) / 100.0
        ) * 30;

    bond_score :=
        least(bond_days, 7) * 10
        + least(
            1,
            greatest(0, coalesce(manual.bond_manual_points, 0)) / 28.0
            + least(100, greatest(0, coalesce(prior.bond_score, 0))) / 100.0
        ) * 30;

    mind_has_data :=
        mind_days > 0 or coalesce(mind_activity, 0) > 0;

    body_has_data :=
        body_days > 0
        or coalesce(manual.body_manual_has_data, false)
        or coalesce(prior.body_has_data, false);

    bond_has_data :=
        bond_days > 0
        or coalesce(manual.bond_manual_has_data, false)
        or coalesce(prior.bond_has_data, false);

    return next;
end;
$$;

revoke all on function
    public.calculate_dad_score_rolling(uuid,date)
    from public, anon, authenticated;

grant execute on function
    public.calculate_dad_score_rolling(uuid,date)
    to authenticated, service_role;

-- Current scores use rolling periods.
create or replace view public.dad_score_view
  with (security_invoker = true)
as
select
  p.user_id,
  current_scores.mind_score,
  current_scores.body_score,
  current_scores.bond_score::bigint as bond_score,
  case when previous_scores.mind_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13) then previous_scores.mind_score end as previous_mind_score,
  case when previous_scores.body_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13) then previous_scores.body_score end as previous_body_score,
  case when previous_scores.bond_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13) then previous_scores.bond_score end as previous_bond_score,
  case when previous_scores.mind_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13)
    then current_scores.mind_score - previous_scores.mind_score end as mind_week_change,
  case when previous_scores.body_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13)
    then current_scores.body_score - previous_scores.body_score end as body_week_change,
  case when previous_scores.bond_has_data and (current_week.today >= public.scoring_date_at(p.user_id, p.created_at) + 13)
    then current_scores.bond_score - previous_scores.bond_score end as bond_week_change,
  round((current_scores.mind_score + current_scores.body_score + current_scores.bond_score) / 3.0)::integer as total_score,
  case
    when current_scores.mind_score <= current_scores.body_score and current_scores.mind_score <= current_scores.bond_score then 'mind'
    when current_scores.body_score <= current_scores.bond_score then 'body'
    else 'bond'
  end as weakest_pillar,
  case
    when not exists (select 1 from public.mood_logs m where m.user_id = p.user_id and m.date = current_week.today) then 'checkin'::text
    else (
      select actions.action from lateral (values
        (current_scores.mind_score, true, 'mind_breathing'::text, 1),
        (current_scores.body_score, not exists (
          select 1 from public.workout_sessions w where w.user_id = p.user_id
            and w.performed_at >= public.scoring_display_boundary(p.user_id,current_week.today) and w.performed_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.activity_date = current_week.today
            and (a.pillar = 'body' or (a.pillar = 'bond' and a.activity_type = 'mini_partners'))
        ), 'body_workout'::text, 2),
        (current_scores.bond_score, not exists (
          select 1 from public.journal_entries j where j.user_id = p.user_id
            and j.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and j.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.bond_logs bl where bl.user_id = p.user_id
            and bl.created_at >= public.scoring_display_boundary(p.user_id,current_week.today) and bl.created_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.present_dad_sessions pds where pds.user_id = p.user_id and pds.status = 'completed'
            and pds.completed_at >= public.scoring_display_boundary(p.user_id,current_week.today) and pds.completed_at < public.scoring_display_boundary(p.user_id,current_week.today + 1)
        ) and not exists (
          select 1 from public.activity_logs a where a.user_id = p.user_id and a.pillar = 'bond' and a.activity_date = current_week.today
        ), 'bond_present_mode'::text, 3)
      ) as actions(score, available, action, priority)
      where actions.available order by actions.score, actions.priority limit 1
    )
  end as recommended_action,
  (
    current_week.today >=
    public.scoring_date_at(p.user_id, p.created_at) + 7
  ) as baseline_available
from public.user_profile p
cross join lateral (select public.scoring_current_date(p.user_id) as today, date_trunc('week',public.scoring_current_date(p.user_id))::date as week_start) current_week
cross join public.mind_score_model_config mind_model
 cross join public.body_bond_score_model_config body_bond_model
cross join public.activity_score_config score_config
cross join (
  select * from public.dad_score_model_config where model_version = '60_40_10_30_v1'
) model_config
cross join lateral public.calculate_dad_score_rolling(
  p.user_id, current_week.today + 1
) current_scores
cross join lateral public.calculate_dad_score_rolling(
  p.user_id, current_week.today - 6
) previous_scores;

grant select on public.dad_score_view to authenticated;


-- 20261130130000_rolling_score_access.sql

create or replace function public.scoring_date_at_owned(
    p_user_id uuid,
    p_at timestamptz
)
returns date
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
    if p_user_id is null or (
        auth.role() is distinct from 'service_role'
        and auth.uid() is distinct from p_user_id
    ) then
        raise exception using
            errcode = '42501',
            message = 'score_user_mismatch';
    end if;

    return public.scoring_date_at(p_user_id, p_at);
end;
$$;

revoke all on function
    public.scoring_date_at_owned(uuid, timestamptz)
    from public, anon, authenticated;

grant execute on function
    public.scoring_date_at_owned(uuid, timestamptz)
    to authenticated, service_role;

do $$
declare
    view_sql text;
begin
    view_sql := pg_get_viewdef(
        'public.dad_score_view'::regclass,
        true
    );

    if position('scoring_date_at(' in view_sql) = 0 then
        raise exception 'Expected function reference not found';
    end if;

    view_sql := replace(
        view_sql,
        'scoring_date_at(',
        'scoring_date_at_owned('
    );

    execute 'create or replace view public.dad_score_view as '
        || view_sql;
end;
$$;

-- Migration: 20261130140000_weekly_report_release_1800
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


-- Persistent Mind Plan
create table public.mind_plans (
  user_id uuid primary key references auth.users(id) on delete cascade,
  id uuid not null unique default gen_random_uuid(),
  version text not null,
  copy_status text not null check (copy_status='draft'),
  variant text not null check (variant in ('balanced','gentle','presence')),
  actions jsonb not null check (jsonb_typeof(actions)='array' and jsonb_array_length(actions)=7),
  created_at timestamptz not null,
  started_on date not null
);
create table public.mind_plan_completions (
  user_id uuid not null references public.mind_plans(user_id) on delete cascade,
  action_number integer not null check (action_number between 1 and 7),
  completed_on date not null,
  completed_at timestamptz not null,
  timezone text not null,
  primary key(user_id,action_number),
  unique(user_id,completed_on)
);
alter table public.mind_plans enable row level security;
alter table public.mind_plan_completions enable row level security;
revoke all on public.mind_plans,public.mind_plan_completions from public,anon,authenticated,service_role;
grant select on public.mind_plans,public.mind_plan_completions to service_role;

-- Catalogue is private, versioned and copied once, never read dynamically by GET.
create function public.mind_plan_actions_v1(p_variant text)
returns jsonb language sql immutable set search_path=pg_catalog,public as $$
  select jsonb_agg(jsonb_build_object('id',id,'title',title,'instruction',instruction,'route',route)
    order by case when p_variant='presence' and n=1 then 2 when p_variant='presence' and n=2 then 1 else n end)
  from (values
    (1,'reset-start','Take five minutes','Try the five-minute Mind Reset: one minute of 4-4-4 breathing, then four minutes of on-screen guidance.','BreathingSession'),
    (2,'journal-space','Make a little space',case p_variant
      when 'gentle' then 'What''s one thing in your control today?'
      when 'presence' then 'When would you like to be more present today?'
      else 'What''s on your mind right now?' end,'Journal'),
    (3,'journal-step','Choose a small step','What''s one small next step that feels manageable?','Journal'),
    (4,'reset-pause','Pause and reset','Make room for the five-minute Mind Reset at a time that suits you.','BreathingSession'),
    (5,'journal-support','Notice support','Who or what helped you this week?','Journal'),
    (6,'reset-return','Return to your reset','Try the five-minute Mind Reset again. Finish after breathing if that is enough today.','BreathingSession'),
    (7,'journal-forward','Carry one thing forward','What''s one thing you want to carry into tomorrow?','Journal')
  ) a(n,id,title,instruction,route);
$$;
revoke all on function public.mind_plan_actions_v1(text) from public,anon,authenticated,service_role;

create function public.mind_plan_operation(p_user_id uuid,p_operation text,p_plan_id uuid default null,p_action_number integer default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  at_time timestamptz; today date; zone text; access boolean; goals jsonb;
  variant text; p public.mind_plans%rowtype; done integer; last_day date;
  receipt jsonb := null; result jsonb;
begin
  if coalesce(auth.role(),'')<>'service_role' then
    raise exception 'Service role required' using errcode='42501';
  end if;
  if p_user_id is null or p_operation is null or p_operation not in ('read','start','complete')
    or (p_operation<>'complete' and (p_plan_id is not null or p_action_number is not null))
    or (p_operation='complete' and (p_plan_id is null or p_action_number is null or p_action_number not between 1 and 7)) then
    raise exception 'Invalid plan operation' using errcode='22023';
  end if;
  if p_operation<>'read' then
    perform pg_advisory_xact_lock(hashtextextended('mind-plan:'||p_user_id::text,0));
  end if;
  at_time := clock_timestamp();
  select profile.goals into goals from public.user_profile profile where user_id=p_user_id;
  if not found then return jsonb_build_object('state','unavailable','reason','profile_unavailable'); end if;
  access := public.user_has_pro_access(p_user_id);
  if access is null then return jsonb_build_object('state','unavailable','reason','entitlement_unavailable'); end if;
  if not access then return jsonb_build_object('state','locked'); end if;
  select public.scoring_date_at(p_user_id,at_time),public.scoring_timezone_at(p_user_id,at_time) into today,zone;
  if today is null or zone is null then return jsonb_build_object('state','unavailable','reason','calendar_unavailable'); end if;
  select * into p from public.mind_plans where user_id=p_user_id;
  if not found and p_operation='start' then
    variant := case
      when goals ? 'I''m struggling and not saying so' or goals ? 'I''m going through a tough chapter' then 'gentle'
      when goals ? 'I want to be more present' then 'presence' else 'balanced' end;
    insert into public.mind_plans(user_id,version,copy_status,variant,actions,created_at,started_on)
    values(p_user_id,'mind-plan-v1','draft',variant,public.mind_plan_actions_v1(variant),at_time,today)
    returning * into p;
  end if;
  if p.id is null then return jsonb_build_object('state','not_started'); end if;
  if p_operation='complete' then
    if p_plan_id<>p.id then return jsonb_build_object('state','conflict','reason','plan_mismatch'); end if;
    select jsonb_build_object('actionNumber',action_number,'completedOn',completed_on,'completedAt',completed_at,'timezone',timezone)
      into receipt from public.mind_plan_completions where user_id=p_user_id and action_number=p_action_number;
    if receipt is null then
      select count(*),max(completed_on) into done,last_day from public.mind_plan_completions where user_id=p_user_id;
      if p_action_number<>done+1 then return jsonb_build_object('state','conflict','reason','action_out_of_order'); end if;
      if last_day is not null and today<=last_day then return jsonb_build_object('state','conflict','reason','daily_limit'); end if;
      insert into public.mind_plan_completions values(p_user_id,p_action_number,today,at_time,zone)
      returning jsonb_build_object('actionNumber',action_number,'completedOn',completed_on,'completedAt',completed_at,'timezone',timezone) into receipt;
    end if;
  end if;
  -- One statement snapshot for plan plus ledger; GET never updates anything.
  select jsonb_build_object('state','available','currentDate',today,'timezone',zone,'receipt',receipt,
    'plan',jsonb_build_object('id',plan.id,'version',plan.version,'copyStatus',plan.copy_status,
      'variant',plan.variant,'createdAt',plan.created_at,'startedOn',plan.started_on,'actions',plan.actions,
      'completions',c.history,'completed',c.n=7,'nextAction',case when c.n<7 then c.n+1 else null end,
      'canComplete',c.n<7 and (c.last_date is null or today>c.last_date))) into result
  from public.mind_plans plan cross join lateral (
    select count(*) n,max(completed_on) last_date,
      coalesce(jsonb_agg(jsonb_build_object('actionNumber',action_number,'completedOn',completed_on,
        'completedAt',completed_at,'timezone',timezone) order by action_number),'[]'::jsonb) history
    from public.mind_plan_completions where user_id=plan.user_id
  ) c where plan.user_id=p_user_id;
  return result;
end;
$$;
revoke all on function public.mind_plan_operation(uuid,text,uuid,integer) from public,anon,authenticated,service_role;
grant execute on function public.mind_plan_operation(uuid,text,uuid,integer) to service_role;


-- Automatic Pro Mind Plan activation
create function public.ensure_pro_mind_plan(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  at_time timestamptz;
  today date;
  goals jsonb;
  variant text;
begin
  if p_user_id is null then return; end if;

  perform pg_advisory_xact_lock(
    hashtextextended('mind-plan:' || p_user_id::text, 0)
  );

  if exists (
    select 1 from public.mind_plans
    where user_id = p_user_id
  ) then return; end if;

  if public.user_has_pro_access(p_user_id)
     is distinct from true then return; end if;

  select profile.goals into goals
  from public.user_profile profile
  where profile.user_id = p_user_id;

  if not found then return; end if;

  at_time := clock_timestamp();
  today := public.scoring_date_at(p_user_id, at_time);

  if today is null then
    raise exception 'Mind plan calendar unavailable';
  end if;

  variant := case
    when goals ? 'I''m struggling and not saying so'
      or goals ? 'I''m going through a tough chapter'
      then 'gentle'
    when goals ? 'I want to be more present'
      then 'presence'
    else 'balanced'
  end;

  insert into public.mind_plans(
    user_id, version, copy_status, variant,
    actions, created_at, started_on
  )
  values(
    p_user_id, 'mind-plan-v1', 'draft', variant,
    public.mind_plan_actions_v1(variant),
    at_time, today
  )
  on conflict (user_id) do nothing;
end;
$$;

revoke all on function public.ensure_pro_mind_plan(uuid)
from public, anon, authenticated, service_role;

create function public.activate_pro_mind_plan()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.ensure_pro_mind_plan(new.user_id);
  return new;
exception when others then
  raise warning 'Mind plan activation failed: %', SQLSTATE;
  return new;
end;
$$;

revoke all on function public.activate_pro_mind_plan()
from public, anon, authenticated, service_role;

create trigger zz_activate_mind_plan_entitlement
after insert or update on public.subscription_entitlements
for each row execute function public.activate_pro_mind_plan();

create trigger zz_activate_mind_plan_manual_grant
after insert or update of manual_pro_grant on public.user_profile
for each row
when (new.manual_pro_grant is true)
execute function public.activate_pro_mind_plan();

select public.ensure_pro_mind_plan(p.user_id)
from public.user_profile p
where public.user_has_pro_access(p.user_id)
and not exists (
  select 1 from public.mind_plans m
  where m.user_id = p.user_id
);

-- Migration 20261130160000: Restrict anonymous recipe and workout functions

alter policy "Read eligible Cook Together recipes"
on public.recipes
to authenticated;

alter policy "Restrict Cook Together recipe reads to Pro or weekly assignment"
on public.recipes
to authenticated;

create policy "Guests cannot read Cook Together recipes"
on public.recipes
as restrictive
for select
to anon
using (cook_together is not true);

revoke execute
on function public.can_access_cook_together_recipe(uuid)
from public, anon;

revoke execute
on function public.current_user_has_pro_workout_access()
from public, anon;

grant execute
on function public.can_access_cook_together_recipe(uuid)
to authenticated, service_role;

grant execute
on function public.current_user_has_pro_workout_access()
to authenticated, service_role;
