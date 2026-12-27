-- Revert the clients first. This discards the single directory preference only.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

drop policy directory_access on public.therapists;
drop policy member_insert on public.therapists;
drop policy member_update on public.therapists;
drop policy member_delete on public.therapists;
create policy member_access on public.therapists as restrictive for all to anon, authenticated
  using ((select public.current_member_feature_access()));

drop function public.can_access_therapist_directory();
-- Dropping this table also removes its publication membership.
drop table public.therapist_directory_settings;
commit;
