-- SEC-01 / BUG-02: database setup limitation
-- This legacy SQL file is not a complete production schema.
-- Catalogue security requires the existing Dad Dates ownership
-- definitions, account privacy foundation and hardened complete_task RPC.
-- See migrations/20261211130000_catalogue_least_privilege.sql.
-- Do not use this file alone to provision a production database.

-- DAD HEALTH COMPLETE ROW LEVEL SECURITY POLICIES
-- All 26 tables with full RLS enforcement
-- Run in Supabase SQL Editor after schema creation

-- ============================================================
-- ENABLE RLS ON ALL TABLES
-- ============================================================

alter table clients enable row level security;
alter table mood_logs enable row level security;
alter table sleep_logs enable row level security;
alter table workout_sessions enable row level security;
alter table workouts enable row level security;
alter table free_weekly_workout_assignments enable row level security;
alter table free_weekly_recipe_assignments enable row level security;
grant select on table workouts to anon, authenticated;
alter table ai_workout_generation_claims enable row level security;
alter table workout_completions enable row level security;
alter table user_profile enable row level security;
alter table user_streaks enable row level security;
alter table meal_plans enable row level security;
alter table body_metrics enable row level security;
alter table journal_entries enable row level security;
alter table milestones enable row level security;
alter table posts enable row level security;
alter table likes enable row level security;
alter table comments enable row level security;
alter table saved_posts enable row level security;
alter table circles enable row level security;
alter table user_circles enable row level security;
alter table earned_badges enable row level security;
alter table recipes enable row level security;
alter table user_saved_recipes enable row level security;
alter table bond_logs enable row level security;
alter table dad_day_searches enable row level security;
alter table user_integrations enable row level security;
alter table co_parenting_schedules enable row level security;
alter table co_parenting_events enable row level security;
alter table expert_events enable row level security;
alter table weekly_challenges enable row level security;
alter table weekly_challenge_participants enable row level security;

-- ============================================================
-- AUTHENTICATION AND ADMIN TABLES
-- ============================================================

-- clients: public read only (no user writes)
drop policy if exists "Anyone can read clients" on clients;
create policy "Anyone can read clients" on clients for select using (true);

-- ============================================================
-- USER CORE DATA - OWNER ONLY
-- ============================================================

-- user_profile: users can CRUD own profile only
drop policy if exists "Users can CRUD own user_profile" on user_profile;
create policy "Users can CRUD own user_profile" on user_profile for all
using (auth.uid()::text = user_id::text)
with check (auth.uid()::text = user_id::text);

-- user_streaks: users can CRUD own streaks only
drop policy if exists "Users can CRUD own user_streaks" on user_streaks;
create policy "Users can CRUD own user_streaks" on user_streaks for all using (auth.uid() = user_id);

-- ============================================================
-- HEALTH TRACKING DATA - OWNER ONLY
-- ============================================================

-- mood_logs: users can CRUD own mood logs
drop policy if exists "Users can CRUD own mood_logs" on mood_logs;
create policy "Users can CRUD own mood_logs" on mood_logs for all using (auth.uid() = user_id);

-- sleep_logs: users can CRUD own sleep logs
drop policy if exists "Users can CRUD own sleep_logs" on sleep_logs;
create policy "Users can CRUD own sleep_logs" on sleep_logs for all using (auth.uid() = user_id);

-- body_metrics: users can CRUD own metrics
drop policy if exists "Users can CRUD own body_metrics" on body_metrics;
create policy "Users can CRUD own body_metrics" on body_metrics for all using (auth.uid() = user_id);

-- journal_entries: users can CRUD own entries
drop policy if exists "Users can CRUD own journal_entries" on journal_entries;
create policy "Users can CRUD own journal_entries" on journal_entries for all using (auth.uid() = user_id);

-- ============================================================
-- FITNESS DATA - OWNER ONLY (with admin created workouts)
-- ============================================================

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

-- workout_sessions: users can CRUD own sessions
drop policy if exists "Users can CRUD own workout_sessions" on workout_sessions;
create policy "Users can CRUD own workout_sessions" on workout_sessions for all using (auth.uid() = user_id);

-- workouts: users can read admin and own, write own only
drop policy if exists "Users can read admin and own workouts" on workouts;
drop policy if exists "Read eligible workouts" on workouts;
create policy "Read eligible workouts"
on workouts for select
using (
  (source = 'admin' and (
    public.current_user_has_pro_workout_access()
    or exists (
      select 1 from public.free_weekly_workout_assignments assignment
      where assignment.workout_id = workouts.id
        and assignment.week_start = date_trunc('week', current_date::timestamp)::date
    )
  ))
  or (
    source = 'ai_generated'
    and auth.uid() is not null
    and auth.uid() = user_id
    and public.current_user_has_pro_access()
  )
);
drop policy if exists "Restrict workout reads to Pro or weekly assignment" on workouts;
create policy "Restrict workout reads to Pro or weekly assignment"
on workouts as restrictive for select to anon, authenticated
using (
  (source = 'admin' and (
    public.current_user_has_pro_workout_access()
    or exists (
      select 1 from public.free_weekly_workout_assignments assignment
      where assignment.workout_id = workouts.id
        and assignment.week_start = date_trunc('week', current_date::timestamp)::date
    )
  ))
  or (
    source = 'ai_generated'
    and auth.uid() is not null
    and auth.uid() = user_id
    and public.current_user_has_pro_access()
  )
);

revoke all on table free_weekly_workout_assignments from public, anon, authenticated;
grant select on table free_weekly_workout_assignments to anon, authenticated;
grant select, insert, update, delete on table free_weekly_workout_assignments to service_role;
drop policy if exists "Read current weekly workout assignment" on free_weekly_workout_assignments;
create policy "Read current weekly workout assignment"
on free_weekly_workout_assignments for select to anon, authenticated
using (week_start = date_trunc('week', current_date::timestamp)::date);

revoke all on table free_weekly_recipe_assignments from public, anon, authenticated;
grant select on table free_weekly_recipe_assignments to anon, authenticated;
grant select, insert, update, delete on table free_weekly_recipe_assignments to service_role;
drop policy if exists "Read current weekly recipe assignment" on free_weekly_recipe_assignments;
create policy "Read current weekly recipe assignment"
on free_weekly_recipe_assignments for select to anon, authenticated
using (week_start = date_trunc('week', current_date::timestamp)::date);

drop policy if exists "Users can insert own ai workouts" on workouts;
create policy "Users can insert own ai workouts"
on workouts for insert
with check (auth.uid() = user_id and source = 'ai_generated');

drop policy if exists "Users can update own ai workouts" on workouts;
create policy "Users can update own ai workouts"
on workouts for update
using (auth.uid() = user_id and source = 'ai_generated')
with check (auth.uid() = user_id and source = 'ai_generated');

drop policy if exists "Users can delete own ai workouts" on workouts;
create policy "Users can delete own ai workouts"
on workouts for delete
using (auth.uid() = user_id and source = 'ai_generated');

-- AI workout allowance claims are server-owned. No direct client access.
revoke all on table ai_workout_generation_claims from public, anon, authenticated;
grant select, insert, update, delete on table ai_workout_generation_claims to service_role;

revoke all on function public.claim_ai_workout_generation(uuid, text) from public, anon, authenticated;
revoke all on function public.complete_ai_workout_generation(uuid, text, integer, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.fail_ai_workout_generation(uuid) from public, anon, authenticated;

grant execute on function public.claim_ai_workout_generation(uuid, text) to service_role;
grant execute on function public.complete_ai_workout_generation(uuid, text, integer, text, text, jsonb) to service_role;
grant execute on function public.fail_ai_workout_generation(uuid) to service_role;

-- workout_completions: users can CRUD own completions
drop policy if exists "Users can CRUD own workout_completions" on workout_completions;
create policy "Users can CRUD own workout_completions"
on workout_completions for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

-- meal_plans: users can CRUD own plans
drop policy if exists "Users can CRUD own meal_plans" on meal_plans;
drop policy if exists "Users can read accessible own meal plans" on meal_plans;
drop policy if exists "Restrict meal plan reads to Pro" on meal_plans;
drop policy if exists "Users can insert own meal plans" on meal_plans;
drop policy if exists "Restrict meal plan inserts to Pro for AI plans" on meal_plans;
drop policy if exists "Users can update accessible own meal plans" on meal_plans;
drop policy if exists "Restrict meal plan updates to Pro for AI plans" on meal_plans;
drop policy if exists "Users can delete own meal plans" on meal_plans;
drop policy if exists "Restrict meal plan deletes to owner" on meal_plans;
create policy "Users can read accessible own meal plans"
on meal_plans for select to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Restrict meal plan reads to Pro"
on meal_plans as restrictive for select to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Users can insert own meal plans"
on meal_plans for insert to authenticated
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Restrict meal plan inserts to Pro for AI plans"
on meal_plans as restrictive for insert to authenticated
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Users can update accessible own meal plans"
on meal_plans for update to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()))
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Restrict meal plan updates to Pro for AI plans"
on meal_plans as restrictive for update to authenticated
using (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()))
with check (auth.uid() = user_id and (source is distinct from 'ai_generated' or public.current_user_has_pro_access()));
create policy "Users can delete own meal plans"
on meal_plans for delete to authenticated using (auth.uid() = user_id);
create policy "Restrict meal plan deletes to owner"
on meal_plans as restrictive for delete to authenticated using (auth.uid() = user_id);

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
drop trigger if exists prevent_ai_meal_plan_source_change on meal_plans;
create trigger prevent_ai_meal_plan_source_change
before update of source on meal_plans
for each row execute function public.prevent_ai_meal_plan_source_change();
create policy "Users can CRUD own meal_plans" on meal_plans for all using (auth.uid() = user_id);

-- ============================================================
-- PARENTING DATA - OWNER ONLY (WITH CO-PARENT SHARING)
-- ============================================================

-- milestones: users own, co-parents read-only when shared
drop policy if exists "Users can CRUD own milestones" on milestones;
create policy "Users can CRUD own milestones" on milestones for all using (auth.uid() = user_id);

drop policy if exists "Co-parent can read linked owner milestones" on milestones;
create policy "Co-parent can read linked owner milestones"
on milestones for select
using (
  exists (
    select 1 from co_parenting_schedules s
    where s.user_id = milestones.user_id
      and s.co_parent_user_id = auth.uid()
  )
);

-- bond_logs: users can CRUD own logs
drop policy if exists "Users can CRUD own bond_logs" on bond_logs;
create policy "Users can CRUD own bond_logs"
on bond_logs for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

-- ============================================================
-- COMMUNITY AND ENGAGEMENT - PUBLIC WITH USER OWNERSHIP
-- ============================================================

-- posts: anyone can read, auth can write, author can delete
drop policy if exists "Allow read posts" on posts;
create policy "Read global public and joined Circle posts" on posts for select to anon, authenticated using (circle_id is null or public.can_read_community_post(id));

-- Supabase-managed RLS on realtime.messages must already be enabled.
-- Keep these policies scoped to the private Community Presence topic.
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

drop policy if exists "Auth can insert posts" on posts;
create policy "Authenticated users can create global or joined Circle posts" on posts for insert to authenticated with check (auth.uid() is not null and (circle_id is null or public.is_circle_member(circle_id)) and ((anonymous is true and user_id is null) or (anonymous is not true and user_id = auth.uid())));

drop policy if exists "Users can delete own posts" on posts;
create policy "Users can delete own posts" on posts for delete using (auth.uid() = user_id);

-- likes: anyone can read, auth can like, user can unlike
drop policy if exists "Allow read likes" on likes;
create policy "Read likes on readable posts" on likes for select to anon, authenticated using (public.can_read_community_post(post_id));

drop policy if exists "Users can insert own likes" on likes;
create policy "Users can like readable posts" on likes for insert to authenticated with check (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Users can delete own likes" on likes;
create policy "Users can delete own likes" on likes for delete using (auth.uid() = user_id);

-- comments: anyone can read, auth can reply, user can delete own
drop policy if exists "Allow read comments" on comments;
create policy "Read comments on readable posts" on comments for select to anon, authenticated using (public.can_read_community_post(post_id));

drop policy if exists "Users can insert own comments" on comments;
create policy "Members can comment on readable posts" on comments for insert to authenticated with check (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Users can delete own comments" on comments;
create policy "Users can delete own comments" on comments for delete using (auth.uid() = user_id);

-- saved_posts: users can CRUD own saves
drop policy if exists "Allow read saved_posts" on saved_posts;
create policy "Read saves on readable posts" on saved_posts for select to authenticated using (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Users can insert own saves" on saved_posts;
create policy "Users can save readable posts" on saved_posts for insert to authenticated with check (auth.uid() = user_id and public.can_read_community_post(post_id));

drop policy if exists "Users can delete own saves" on saved_posts;
create policy "Users can delete own saves" on saved_posts for delete using (auth.uid() = user_id);

-- ============================================================
-- GROUPS AND BADGES - USER SPECIFIC
-- ============================================================

-- weekly challenges: clients see the active challenge; participation is owner-only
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

revoke all privileges
on table public.weekly_challenge_participants
from anon, authenticated;

grant select, delete
on table public.weekly_challenge_participants
to authenticated;

grant insert (challenge_id, user_id)
on table public.weekly_challenge_participants
to authenticated;

revoke all
on function public.complete_weekly_challenge(uuid)
from public, anon, authenticated, service_role;

grant execute
on function public.complete_weekly_challenge(uuid)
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

-- circles: public catalogue read; writes happen through the service-role admin API
alter table public.circles enable row level security;

revoke all privileges
on table public.circles
from anon, authenticated;

grant select
on table public.circles
to anon, authenticated;

drop policy if exists "Anyone can read circles"
on public.circles;

create policy "Anyone can browse Circle directory"
on public.circles
for select
to anon, authenticated
using (true);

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

-- user_circles: users can CRUD own circle memberships
drop policy if exists "Users can CRUD own user_circles" on user_circles;
create policy "Users can CRUD own user_circles" on user_circles for all using (auth.uid() = user_id);

-- earned_badges: users can CRUD own badges (badges awarded by triggers)
drop policy if exists "Users can CRUD own earned_badges" on earned_badges;
create policy "Users can CRUD own earned_badges" on earned_badges for all using (auth.uid() = user_id);

-- ============================================================
-- RECIPES AND SAVED RECIPES
-- ============================================================

-- Cook Together recipes: Free reads current assignment; Pro/Trial read full library.
drop policy if exists "Anyone can read cook together recipes" on recipes;
drop policy if exists "Read eligible Cook Together recipes" on recipes;
create policy "Read eligible Cook Together recipes"
on recipes for select to anon, authenticated
using (cook_together = true and public.can_access_cook_together_recipe(id));
drop policy if exists "Restrict Cook Together recipe reads to Pro or weekly assignment" on recipes;
create policy "Restrict Cook Together recipe reads to Pro or weekly assignment"
on recipes as restrictive for select to anon, authenticated
using (cook_together is not true or public.can_access_cook_together_recipe(id));

-- user_saved_recipes: users can CRUD own saved recipes
drop policy if exists "Users can CRUD own saved recipes" on user_saved_recipes;
drop policy if exists "Users can read own saved recipe ids" on user_saved_recipes;
drop policy if exists "Users can save accessible recipes" on user_saved_recipes;
drop policy if exists "Users can update own accessible saved recipes" on user_saved_recipes;
drop policy if exists "Users can delete own saved recipes" on user_saved_recipes;
drop policy if exists "Restrict saved recipe access" on user_saved_recipes;
drop policy if exists "Restrict reading own saved recipe ids" on user_saved_recipes;
drop policy if exists "Restrict saving accessible recipes" on user_saved_recipes;
drop policy if exists "Restrict updating accessible saved recipes" on user_saved_recipes;
drop policy if exists "Restrict deleting own saved recipes" on user_saved_recipes;
create policy "Users can read own saved recipe ids"
on user_saved_recipes for select to authenticated
using (auth.uid() = user_id);
create policy "Users can save accessible recipes"
on user_saved_recipes for insert to authenticated
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Users can update own accessible saved recipes"
on user_saved_recipes for update to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Users can delete own saved recipes"
on user_saved_recipes for delete to authenticated
using (auth.uid() = user_id);
create policy "Restrict reading own saved recipe ids"
on user_saved_recipes as restrictive for select to authenticated
using (auth.uid() = user_id);
create policy "Restrict saving accessible recipes"
on user_saved_recipes as restrictive for insert to authenticated
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Restrict updating accessible saved recipes"
on user_saved_recipes as restrictive for update to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id and public.can_save_recipe(recipe_id));
create policy "Restrict deleting own saved recipes"
on user_saved_recipes as restrictive for delete to authenticated
using (auth.uid() = user_id);

-- ============================================================
-- SEARCH AND INTEGRATION HISTORY
-- ============================================================

-- dad_day_searches: users can view and insert own searches
drop policy if exists "Users can view own dad day searches" on dad_day_searches;
create policy "Users can view own dad day searches"
on dad_day_searches for select
using (auth.uid() = user_id);

drop policy if exists "Users can insert own dad day searches" on dad_day_searches;
create policy "Users can insert own dad day searches"
on dad_day_searches for insert
with check (auth.uid() = user_id);

-- user_integrations: users can manage their own connection metadata
drop policy if exists "Users can view own integrations" on user_integrations;
create policy "Users can view own integrations"
on user_integrations for select
using (auth.uid() = user_id);

drop policy if exists "Users can insert own integrations" on user_integrations;
create policy "Users can insert own integrations"
on user_integrations for insert
with check (auth.uid() = user_id);

drop policy if exists "Users can update own integrations" on user_integrations;
create policy "Users can update own integrations"
on user_integrations for update
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Users can delete own integrations" on user_integrations;
create policy "Users can delete own integrations"
on user_integrations for delete
using (auth.uid() = user_id);

-- ============================================================
-- EXPERT EVENTS - PUBLIC READ ONLY
-- ============================================================

-- expert_events: anyone can read active events (admin writes via service role)
drop policy if exists "Anyone can read active expert events" on expert_events;
create policy "Anyone can read active expert events"
on expert_events for select
using (active = true);

-- ============================================================
-- CO-PARENTING - OWNERSHIP AND SHARING MODEL
-- ============================================================

-- co_parenting_schedules: dad owns, co-parent reads
drop policy if exists "Owner can CRUD own co_parenting_schedules" on co_parenting_schedules;
create policy "Owner can CRUD own co_parenting_schedules"
on co_parenting_schedules for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Co-parent can read linked co_parenting_schedules" on co_parenting_schedules;
create policy "Co-parent can read linked co_parenting_schedules"
on co_parenting_schedules for select
using (
  auth.uid() = co_parent_user_id
  or exists (
    select 1 from user_profile p
    where p.user_id = auth.uid()
      and p.co_parent_id = co_parenting_schedules.co_parent_user_id
  )
);

-- co_parenting_events: dad owns (via schedule), co-parent reads
drop policy if exists "Owner can CRUD own co_parenting_events" on co_parenting_events;
create policy "Owner can CRUD own co_parenting_events"
on co_parenting_events for all
using (
  exists (
    select 1 from co_parenting_schedules s
    where s.id = co_parenting_events.schedule_id
      and s.user_id = auth.uid()
  )
)
with check (
  exists (
    select 1 from co_parenting_schedules s
    where s.id = co_parenting_events.schedule_id
      and s.user_id = auth.uid()
  )
);

drop policy if exists "Co-parent can read linked co_parenting_events" on co_parenting_events;
create policy "Co-parent can read linked co_parenting_events"
on co_parenting_events for select
using (
  exists (
    select 1 from co_parenting_schedules s
    where s.id = co_parenting_events.schedule_id
      and (
        s.co_parent_user_id = auth.uid()
        or exists (
          select 1 from user_profile p
          where p.user_id = auth.uid()
            and p.co_parent_id = s.co_parent_user_id
        )
      )
  )
);

-- ============================================================
-- FILE STORAGE POLICIES
-- ============================================================

-- milestone-photos bucket: users can manage own photos
drop policy if exists "Users can view own milestone photos" on storage.objects;
create policy "Users can view own milestone photos"
on storage.objects for select
using (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

drop policy if exists "Users can insert own milestone photos" on storage.objects;
create policy "Users can insert own milestone photos"
on storage.objects for insert
with check (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

drop policy if exists "Users can update own milestone photos" on storage.objects;
create policy "Users can update own milestone photos"
on storage.objects for update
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
on storage.objects for delete
using (
  bucket_id = 'milestone-photos'
  and auth.uid()::text = split_part(name, '/', 1)
);

-- ============================================================
-- SUMMARY
-- ============================================================
-- Total tables: 26
-- RLS enabled on all tables
-- Owner-only access: 16 tables
-- Public read + selective write: 7 tables
-- Public read only: 3 tables
-- Co-parenting sharing: 3 tables
-- Admin/service role only: seeded content tables
