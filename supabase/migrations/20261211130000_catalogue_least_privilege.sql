-- SEC-01 / BUG-02: catalogue and daily task permissions.
begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Preserve administrator access explicitly.
grant select, insert, update, delete
on public.therapists, public.daily_tasks, public.dad_dates
to service_role;

-- Remove excessive client privileges.
revoke all privileges
on public.therapists, public.daily_tasks, public.dad_dates
from public, anon, authenticated;

-- Therapist directory is free for authenticated users.
grant select on public.therapists to authenticated;

alter table public.therapists enable row level security;

drop policy if exists "Authenticated users can view therapists"
on public.therapists;

create policy "Authenticated users can view therapists"
on public.therapists
for select
to authenticated
using (true);

-- Preserve the existing security-invoker complete_task RPC.
grant select, insert, update
on public.daily_tasks to authenticated;

alter table public.daily_tasks enable row level security;

drop policy if exists "Users can view own daily tasks"
on public.daily_tasks;

create policy "Users can view own daily tasks"
on public.daily_tasks
for select
to authenticated
using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert own daily tasks"
on public.daily_tasks;

create policy "Users can insert own daily tasks"
on public.daily_tasks
for insert
to authenticated
with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update own daily tasks"
on public.daily_tasks;

create policy "Users can update own daily tasks"
on public.daily_tasks
for update
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

-- Preserve existing Dad Dates ownership and shared-read policies.
grant select, insert, update, delete
on public.dad_dates to authenticated;

alter table public.dad_dates enable row level security;

commit;
