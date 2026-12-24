-- Stage first. Only the database owner changes the release setting.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local search_path = pg_catalog, public;

create table public.membership_release (
  singleton boolean primary key default true check (singleton),
  required boolean not null default false
);
insert into public.membership_release default values;
alter table public.membership_release enable row level security;
revoke all on public.membership_release from public, anon, authenticated, service_role;

-- Approved intervals only. No self-enrolment, conversion of grants or employer API.
create table public.employer_memberships (
  user_id uuid not null references auth.users(id) on delete cascade,
  employer_id uuid not null,
  valid_from timestamptz not null,
  valid_until timestamptz not null check (valid_until > valid_from),
  primary key (user_id, employer_id, valid_from)
);
alter table public.employer_memberships enable row level security;
revoke all on public.employer_memberships from public, anon, authenticated, service_role;

create or replace function public.user_has_pro_access(p_user_id uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, public as $$
  select exists (
    select 1 from public.user_profile
    where user_id = p_user_id and manual_pro_grant
  ) or exists (
    select 1 from public.subscription_entitlements
    where user_id = p_user_id and status in ('active','trialing','grace_period')
      and current_period_end > now()
  ) or exists (
    select 1 from public.employer_memberships
    where user_id = p_user_id and valid_from <= now() and valid_until > now()
  );
$$;
revoke all on function public.user_has_pro_access(uuid) from public, anon, authenticated;
grant execute on function public.user_has_pro_access(uuid) to service_role;

-- The freeze replay checks the missed-day boundary, never today's membership.
-- Preserve the evidence prerequisites and all personal/manual history.
create or replace function public.streak_access_at(uid uuid, boundary timestamptz)
returns boolean language sql stable security definer set search_path = pg_catalog, public as $$
  select case when not exists(select 1 from public.streak_reconciliation_state
      where user_id=uid and evidence_from<=boundary)
    or not exists(select 1 from public.streak_access_evidence
      where user_id=uid and source_key='manual' and recorded_at<=boundary) then null
  else exists (
    select 1 from public.employer_memberships
    where user_id=uid and valid_from<=boundary and valid_until>boundary
  ) or coalesce((select bool_or(grants_access and (source_key='manual' or expires_at>boundary))
    from (select distinct on (source_key) source_key,grants_access,expires_at
      from public.streak_access_evidence where user_id=uid and recorded_at<=boundary
      order by source_key,recorded_at desc,id desc) facts),false) end;
$$;
revoke all on function public.streak_access_at(uuid,timestamptz) from public,anon,authenticated;

-- Same idempotent activation used by personal subscriptions and manual grants.
create trigger zz_activate_mind_plan_employer
after insert or update on public.employer_memberships
for each row when (new.valid_from <= now() and new.valid_until > now())
execute function public.activate_pro_mind_plan();

-- Only the server can supply an owner. Missing configuration is an error.
create function public.member_feature_access(p_user_id uuid)
returns boolean language plpgsql stable security definer
set search_path = pg_catalog, public as $$
declare enforce boolean;
begin
  select required into strict enforce from public.membership_release;
  return not enforce or (p_user_id is not null and public.user_has_pro_access(p_user_id));
end $$;
revoke all on function public.member_feature_access(uuid) from public, anon, authenticated;
grant execute on function public.member_feature_access(uuid) to service_role;

-- SECURITY DEFINER changes current_user. Test the original SET ROLE instead.
create function public.current_member_feature_access()
returns boolean language sql stable security definer
set search_path = pg_catalog, public as $$
  select coalesce(nullif(current_setting('role'), 'none'), session_user::text)
           in ('service_role','postgres','supabase_admin')
      or public.member_feature_access(auth.uid());
$$;
revoke all on function public.current_member_feature_access() from public;
grant execute on function public.current_member_feature_access() to anon, authenticated, service_role;

-- Restrictive policies intersect existing owner, circle, publication and tier policies.
-- Some legacy tables originate outside migrations. Never enable RLS blindly.
do $$
declare rel record;
begin
  for rel in
    select c.oid::regclass as target, c.relrowsecurity, t.name as relname from unnest(array[
      'activity_logs','body_metrics','bond_logs','dad_dates','dad_day_searches',
      'daily_tasks','badges','earned_badges','therapists','imported_workouts','journal_entries','meal_plans',
      'milestones','mind_plans','mind_plan_completions','mind_reset_sessions','mood_logs',
      'present_dad_preferences','present_dad_sessions','reminders','sleep_logs',
      'user_streaks','user_streak_freezes','weekly_report_snapshots','weight_logs',
      'free_weekly_recipe_assignments','free_weekly_workout_assignments','recipes',
      'user_saved_recipes','workout_completions','workout_sessions','workouts',
      'anonymous_post_owners','circle_prompts','circles','comment_likes','comments',
      'likes','live_sessions','posts','saved_posts','user_circles',
      'weekly_challenge_participants','weekly_challenges','user_integrations'
    ]) as t(name) left join pg_class c on c.relnamespace='public'::regnamespace
      and c.relkind in ('r','p') and c.relname=t.name
  loop
    if rel.target is null then
      raise warning 'Missing table, review before activation: %',rel.relname;
      continue;
    end if;
    if not rel.relrowsecurity and (
      has_table_privilege('authenticated',rel.target,'select,insert,update,delete') or
      has_table_privilege('anon',rel.target,'select,insert,update,delete') or
      has_any_column_privilege('authenticated',rel.target,'select,insert,update') or
      has_any_column_privilege('anon',rel.target,'select,insert,update')
    ) then
      raise exception 'Review existing access before staging: % lacks RLS', rel.target;
    end if;
    if rel.relname = 'user_integrations' then
      -- Retain owner connection visibility and disconnection.
      execute format('create policy member_connect on %s as restrictive for insert to anon,authenticated
        with check ((select public.current_member_feature_access()))',rel.target);
      execute format('create policy member_reconnect on %s as restrictive for update to anon,authenticated
        using ((select public.current_member_feature_access()))',rel.target);
    else
      execute format('create policy member_access on %s as restrictive for all to anon,authenticated
        using ((select public.current_member_feature_access()))',rel.target);
    end if;
  end loop;
  if to_regclass('storage.objects') is not null then
    create policy member_milestone_photos on storage.objects as restrictive for all to anon,authenticated
      using (bucket_id <> 'milestone-photos' or (select public.current_member_feature_access()));
  else
    raise warning 'Missing storage.objects, review before activation';
  end if;
end $$;

-- Owner-executed views can bypass underlying RLS. Preserve columns, grants,
-- invoker settings and the original query, including historical calculations.
do $$
declare v record;
begin
  for v in select c.oid,t.name as relname,c.reloptions from unnest(array[
      'dashboard_view','dad_score_view','dad_score_history_view','dad_manual_activity_history_view'
    ]) as t(name) left join pg_class c on c.relnamespace='public'::regnamespace
      and c.relkind='v' and c.relname=t.name
  loop
    if v.oid is null then
      raise warning 'Missing view, review before activation: %',v.relname;
      continue;
    end if;
    execute format('create or replace view public.%I %s as select * from (%s) as original
      where (select public.current_member_feature_access())
        and ((select auth.uid()) is null or original.user_id = (select auth.uid()))',
      v.relname, coalesce('with (' || array_to_string(v.reloptions, ',') || ')',''),
      rtrim(pg_get_viewdef(v.oid), E'; \n\r\t'));
  end loop;
end $$;

create function public.require_member_feature_access()
returns void language plpgsql stable set search_path = pg_catalog, public as $$
begin
  if public.current_member_feature_access() is not true then
    raise exception 'Membership required' using errcode='42501';
  end if;
end $$;
revoke all on function public.require_member_feature_access() from public;
grant execute on function public.require_member_feature_access() to anon, authenticated, service_role;

-- Guard existing client-callable entry points in place. Keep OIDs, signatures,
-- grants, volatility, search paths and internal owner/tenant validations.
do $migration$
declare f record; guarded text; original text;
begin
  for f in
    with targets(signature,lang,definer,predicate) as (values
      ('handle_daily_checkin(uuid,int,numeric)','plpgsql',false,false),
      ('complete_task(uuid,text)','plpgsql',false,false),
      ('update_streak(uuid)','plpgsql',true,false),
      ('read_checkin_streak_status(uuid)','plpgsql',true,false),
      ('complete_cook_together_recipe(uuid)','plpgsql',true,false),
      ('finish_present_dad_session(uuid)','plpgsql',true,false),
      ('acknowledge_present_dad_completion(uuid)','plpgsql',true,false),
      ('complete_mind_reset(uuid,timestamptz,integer)','plpgsql',true,false),
      ('complete_weekly_challenge(uuid)','plpgsql',true,false),
      ('get_community_global_feed(integer)','sql',false,false),
      ('get_trending_circle_posts()','sql',false,false),
      ('trending_post_tags(int)','sql',false,false),
      ('get_comment_author_names(uuid[])','plpgsql',true,false),
      ('get_community_author_avatars(uuid[],uuid[])','sql',true,false),
      ('get_community_official_authors(uuid[],uuid[])','sql',true,false),
      ('delete_own_community_post(uuid)','plpgsql',true,false),
      ('can_read_community_post(uuid)','sql',true,true),
      ('can_read_community_comment(uuid)','sql',true,true),
      ('is_circle_member(uuid)','sql',true,true),
      ('can_access_cook_together_recipe(uuid)','sql',true,true),
      ('can_save_recipe(uuid)','sql',true,true),
      ('get_scoring_calendar()','plpgsql',true,false),
      ('get_daily_health_breakdown()','plpgsql',true,false),
      ('get_daily_health_breakdown_v2()','sql',false,false),
      ('save_manual_sleep(uuid,date,numeric,timestamptz)','plpgsql',false,false),
      ('save_manual_steps(uuid,date,integer,timestamptz)','plpgsql',false,false),
      ('upsert_apple_health_daily_data(jsonb,jsonb)','plpgsql',false,false),
      ('upsert_health_connect_daily_data(jsonb,jsonb)','plpgsql',false,false),
      ('write_health_daily_totals(uuid,jsonb,jsonb,boolean)','plpgsql',false,false),
      ('sync_native_health_daily_data(text,uuid,jsonb,jsonb,boolean)','plpgsql',false,false),
      ('sync_imported_workouts(text,uuid,jsonb)','plpgsql',true,false),
      ('sync_imported_weights(text,uuid,jsonb)','plpgsql',true,false),
      ('create_weight_log(uuid,numeric,timestamptz)','plpgsql',true,false),
      ('update_weight_log(uuid,integer,numeric,timestamptz)','plpgsql',true,false),
      ('delete_weight_log(uuid,integer)','plpgsql',true,false),
      ('get_pending_weight_sync(text,uuid)','plpgsql',true,false),
      ('acknowledge_weight_sync(text,uuid,uuid,integer)','plpgsql',true,false),
      ('calculate_dad_score_period(uuid,date,date,timestamptz,timestamptz)','plpgsql',true,false),
      ('calculate_dad_score_rolling(uuid,date)','plpgsql',true,false),
      ('calculate_dad_score_rolling_active(uuid,date)','plpgsql',true,false)
    )
    select t.*, p.oid, p.prosrc, p.prosecdef, p.proconfig, p.prorettype,
           l.lanname, pg_get_functiondef(p.oid) as ddl
    from targets t left join pg_proc p on p.oid=to_regprocedure('public.' || t.signature)
    left join pg_language l on l.oid=p.prolang
  loop
    if exists (
      select from pg_proc p where p.pronamespace='public'::regnamespace
        and p.proname=split_part(f.signature,'(',1) and p.oid is distinct from f.oid
        and (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute'))
    ) then
      raise exception 'Review unexpected client overload for %', f.signature;
    end if;
    if f.oid is null then
      raise warning 'Missing RPC, review before activation: %', f.signature;
      continue;
    end if;
    if not (has_function_privilege('anon',f.oid,'execute') or
            has_function_privilege('authenticated',f.oid,'execute')) then
      continue; -- Worker-only functions retain their original definitions.
    end if;
    if f.lanname<>f.lang or f.prosecdef<>f.definer or not exists (
      select from unnest(f.proconfig) as cfg where cfg like 'search_path=%'
    ) then
      raise exception 'Review RPC execution context: %',f.signature;
    end if;
    original := rtrim(f.prosrc, E'; \n\r\t');
    if f.predicate then
      -- Policy helpers must return false, including when evaluated before RLS.
      if f.prorettype <> 'boolean'::regtype or original !~* '^\s*select\M' then
        raise exception 'Review predicate: %',f.signature;
      end if;
      guarded := 'select case when public.current_member_feature_access() then (' ||
                 original || ') else false end;';
    elsif f.lang='plpgsql' then
      -- Run before DECLARE initializers (including lock_weight_account) and
      -- outside any exception handler in the original block.
      guarded := 'begin perform public.require_member_feature_access();' || chr(10) ||
                 original || ';' || chr(10) || 'end;';
    else
      guarded := 'select public.require_member_feature_access();' || chr(10) || f.prosrc;
    end if;
    if guarded is null or length(f.prosrc)=0 or
       array_length(string_to_array(f.ddl,f.prosrc),1) is distinct from 2 then
      raise exception 'Review body for %', f.signature;
    end if;
    execute replace(f.ddl,f.prosrc,guarded);
  end loop;
end $migration$;
commit;
