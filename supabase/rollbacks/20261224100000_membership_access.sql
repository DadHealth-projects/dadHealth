-- Operational rollback. Run as the database owner before rolling back clients.
-- Keep RPCs for staged servers, entitlements, employer intervals and all user data.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
insert into public.membership_release(singleton,required) values(true,false)
on conflict (singleton) do update set required=false;
commit;
