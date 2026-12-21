-- UK editorial weeks only. Scoring and health keep their own account calendars.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
create or replace function public.uk_content_week() returns date
language sql stable set search_path = pg_catalog as $$
  select date_trunc('week', now() at time zone 'Europe/London')::date
$$;
revoke all on function public.uk_content_week() from public;
grant execute on function public.uk_content_week() to anon, authenticated, service_role;

-- These existing routines use current_date to validate the scheduled Monday.
alter function public.admin_set_free_weekly_workout(date, uuid) set timezone to 'Europe/London';
alter function public.admin_set_free_weekly_recipe(date, uuid) set timezone to 'Europe/London';
alter function public.can_access_cook_together_recipe(uuid) set timezone to 'Europe/London';

alter policy "Read current weekly workout assignment" on public.free_weekly_workout_assignments
  using (week_start = public.uk_content_week());
alter policy "Read current weekly recipe assignment" on public.free_weekly_recipe_assignments
  using (week_start = public.uk_content_week());

-- Retain both the permissive and restrictive workout policies and existing access levels.
alter policy "Read eligible workouts" on public.workouts using (
  (
    source = 'admin'
    and (
      public.current_user_has_pro_workout_access()
      or (auth.uid() is not null and access_level = 'free')
      or exists (
        select 1 from public.free_weekly_workout_assignments assignment
        where assignment.workout_id = workouts.id
          and assignment.week_start = public.uk_content_week()
      )
    )
  )
  or (
    source = 'ai_generated'
    and auth.uid() is not null
    and auth.uid() = user_id
    and public.current_user_has_pro_access()
  )
);
alter policy "Restrict workout reads to Pro or weekly assignment" on public.workouts using (
  (
    source = 'admin'
    and (
      public.current_user_has_pro_workout_access()
      or (auth.uid() is not null and access_level = 'free')
      or exists (
        select 1 from public.free_weekly_workout_assignments assignment
        where assignment.workout_id = workouts.id
          and assignment.week_start = public.uk_content_week()
      )
    )
  )
  or (
    source = 'ai_generated'
    and auth.uid() is not null
    and auth.uid() = user_id
    and public.current_user_has_pro_access()
  )
);

-- Activation, not creation, selects the editorial week. Keep the current selection
-- through this Sunday, then require an explicit admin selection for the next week.
alter table public.weekly_challenges add column if not exists active_until timestamptz;
update public.weekly_challenges
set active_until = (public.uk_content_week() + 7)::timestamp at time zone 'Europe/London'
where active and active_until is null;

create or replace function public.stamp_weekly_challenge_expiry() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  new.active_until := case when new.active then
    (public.uk_content_week() + 7)::timestamp at time zone 'Europe/London' end;
  return new;
end;
$$;
revoke all on function public.stamp_weekly_challenge_expiry() from public, anon, authenticated;
create or replace trigger stamp_weekly_challenge_expiry before insert or update of active
on public.weekly_challenges for each row execute function public.stamp_weekly_challenge_expiry();

alter policy "Clients can read active weekly challenge" on public.weekly_challenges
  using (active is true and active_until > now());

-- The definer RPC bypasses row policies. Keep completed receipts idempotent.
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
      and challenge.active_until > now()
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
commit;
