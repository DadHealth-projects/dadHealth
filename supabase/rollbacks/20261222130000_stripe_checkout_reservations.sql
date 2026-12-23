-- Roll back the application code before removing this table.
begin;
drop table public.stripe_checkout_reservations;
commit;
