begin;

create table public.ai_generation_rate_limits (
  user_id uuid not null references auth.users(id) on delete cascade,
  generation_type text not null
    check (generation_type in ('workout', 'meal_plan')),
  window_started_at timestamptz not null,
  request_count integer not null
    check (request_count between 1 and 11),
  primary key (user_id, generation_type)
);

alter table public.ai_generation_rate_limits owner to postgres;

alter table public.ai_generation_rate_limits
  enable row level security;

revoke all on table public.ai_generation_rate_limits
  from public, anon, authenticated, service_role;

create function public.consume_ai_generation_rate_limit(
  p_user_id uuid,
  p_generation_type text
)
returns table (
  allowed boolean,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window timestamptz;
  v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required'
      using errcode = '42501';
  end if;

  if p_user_id is null
     or p_generation_type is null
     or p_generation_type not in ('workout', 'meal_plan') then
    raise exception 'Invalid generation rate-limit configuration';
  end if;

  insert into public.ai_generation_rate_limits as counters (
    user_id,
    generation_type,
    window_started_at,
    request_count
  )
  values (
    p_user_id,
    p_generation_type,
    v_now,
    1
  )
  on conflict (user_id, generation_type) do update set
    window_started_at = case
      when counters.window_started_at <= v_now - interval '1 hour'
      then v_now
      else counters.window_started_at
    end,
    request_count = case
      when counters.window_started_at <= v_now - interval '1 hour'
      then 1
      else least(counters.request_count + 1, 11)
    end
  returning counters.window_started_at, counters.request_count
    into v_window, v_count;

  return query
  select
    v_count <= 10,
    case
      when v_count <= 10 then 0
      else greatest(
        1,
        ceil(extract(epoch from (
          v_window + interval '1 hour' - clock_timestamp()
        )))::integer
      )
    end;
end;
$$;

alter function public.consume_ai_generation_rate_limit(uuid, text)
  owner to postgres;

revoke all on function
  public.consume_ai_generation_rate_limit(uuid, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.consume_ai_generation_rate_limit(uuid, text)
  to service_role;

commit;
