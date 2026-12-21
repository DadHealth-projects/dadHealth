-- Coordinate with backend application rollback.
-- Preserve challenge records and participation history.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
begin
  if current_setting('dadhealth.weekly_content_rollback_approved', true)
     is distinct from 'yes' then
    raise exception 'Weekly content rollback requires explicit approval';
  end if;
end $$;

alter function public.admin_set_free_weekly_workout(date, uuid)
  reset timezone;

alter function public.admin_set_free_weekly_recipe(date, uuid)
  reset timezone;

alter function public.can_access_cook_together_recipe(uuid)
  reset timezone;

alter policy "Read current weekly workout assignment"
on public.free_weekly_workout_assignments
using (week_start = date_trunc('week', current_date::timestamp)::date);

alter policy "Read current weekly recipe assignment"
on public.free_weekly_recipe_assignments
using (week_start = date_trunc('week', current_date::timestamp)::date);

alter policy "Read eligible workouts"
on public.workouts
using (
  (
    source = 'admin'
    and (
      public.current_user_has_pro_workout_access()
      or (auth.uid() is not null and access_level = 'free')
      or exists (
        select 1 from public.free_weekly_workout_assignments assignment
        where assignment.workout_id = workouts.id
          and assignment.week_start = date_trunc('week', current_date::timestamp)::date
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

alter policy "Restrict workout reads to Pro or weekly assignment"
on public.workouts
using (
  (
    source = 'admin'
    and (
      public.current_user_has_pro_workout_access()
      or (auth.uid() is not null and access_level = 'free')
      or exists (
        select 1 from public.free_weekly_workout_assignments assignment
        where assignment.workout_id = workouts.id
          and assignment.week_start = date_trunc('week', current_date::timestamp)::date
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

alter policy "Clients can read active weekly challenge"
on public.weekly_challenges
using (active is true);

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

-- Keep active_until and its trigger for application compatibility.
-- Keep uk_content_week available for dependent application versions.

commit;
