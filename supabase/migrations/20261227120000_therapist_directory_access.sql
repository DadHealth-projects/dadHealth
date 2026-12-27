-- P09-E. The directory setting is independent of the wider membership rollout.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.therapist_directory_settings (
  singleton boolean primary key default true check (singleton),
  members_only boolean not null default false
);
insert into public.therapist_directory_settings default values;
alter table public.therapist_directory_settings enable row level security;
revoke all on public.therapist_directory_settings from public, anon, authenticated, service_role;
grant select on public.therapist_directory_settings to service_role, authenticated;
grant update (members_only) on public.therapist_directory_settings to service_role;
-- Only the setting is visible to authenticated Realtime subscribers.
create policy directory_setting_read on public.therapist_directory_settings
  for select to authenticated using ((select auth.uid()) is not null);

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime' and not puballtables) then
    alter publication supabase_realtime add table public.therapist_directory_settings;
  end if;
end $$;

-- No caller-supplied identity. A missing setting yields NULL, never an open directory.
create function public.can_access_therapist_directory()
returns boolean language sql stable security definer
set search_path = pg_catalog as $$
  select case when members_only then public.user_has_pro_access(auth.uid()) else true end
  from public.therapist_directory_settings
  where singleton and auth.uid() is not null
$$;
revoke all on function public.can_access_therapist_directory() from public, anon, authenticated;
grant execute on function public.can_access_therapist_directory() to authenticated;

-- Keep the existing permissive authenticated SELECT policy, grants and write checks.
drop policy member_access on public.therapists;
create policy directory_access on public.therapists as restrictive for select to anon, authenticated
  using ((select public.can_access_therapist_directory()) is true);
create policy member_insert on public.therapists as restrictive for insert to anon, authenticated
  with check ((select public.current_member_feature_access()));
create policy member_update on public.therapists as restrictive for update to anon, authenticated
  using ((select public.current_member_feature_access()));
create policy member_delete on public.therapists as restrictive for delete to anon, authenticated
  using ((select public.current_member_feature_access()));
commit;
