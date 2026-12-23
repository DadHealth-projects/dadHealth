begin;

create table public.stripe_checkout_reservations (
  user_id uuid primary key references auth.users(id) on delete cascade,
  attempt_id uuid not null,
  request_hash text not null,
  started_at timestamptz not null,
  stripe_session_id text
);

alter table public.stripe_checkout_reservations enable row level security;
revoke all on public.stripe_checkout_reservations from public, anon, authenticated, service_role;
grant select, insert, update on public.stripe_checkout_reservations to service_role;

create trigger account_privacy_write before insert or update
on public.stripe_checkout_reservations for each row
execute function public.guard_account_privacy_write('user_id');

commit;
