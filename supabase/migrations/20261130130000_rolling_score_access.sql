begin;

set local lock_timeout = '5s';

create or replace function public.scoring_date_at_owned(
    p_user_id uuid,
    p_at timestamptz
)
returns date
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
    if p_user_id is null or (
        auth.role() is distinct from 'service_role'
        and auth.uid() is distinct from p_user_id
    ) then
        raise exception using
            errcode = '42501',
            message = 'score_user_mismatch';
    end if;

    return public.scoring_date_at(p_user_id, p_at);
end;
$$;

revoke all on function
    public.scoring_date_at_owned(uuid, timestamptz)
    from public, anon, authenticated;

grant execute on function
    public.scoring_date_at_owned(uuid, timestamptz)
    to authenticated, service_role;

do $$
declare
    view_sql text;
begin
    view_sql := pg_get_viewdef(
        'public.dad_score_view'::regclass,
        true
    );

    if position('scoring_date_at(' in view_sql) = 0 then
        raise exception 'Expected function reference not found';
    end if;

    view_sql := replace(
        view_sql,
        'scoring_date_at(',
        'scoring_date_at_owned('
    );

    execute 'create or replace view public.dad_score_view as '
        || view_sql;
end;
$$;

commit;
