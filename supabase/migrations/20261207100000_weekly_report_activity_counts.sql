BEGIN;

CREATE OR REPLACE FUNCTION public.weekly_report_activity_counts(
    p_user_id uuid,
    p_week_start date,
    p_starts_at timestamptz,
    p_ends_at timestamptz,
    p_observed_at timestamptz,
    p_account_date date
)
RETURNS TABLE (
    workouts bigint,
    bond_sessions bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO pg_catalog, public
AS $function$
    SELECT
        (
            SELECT count(*)
            FROM public.workout_sessions s
            WHERE s.user_id = p_user_id
              AND s.performed_at >= p_starts_at
              AND s.performed_at < p_ends_at
              AND s.performed_at <= p_observed_at
              AND s.created_at <= p_observed_at
        ) + (
            SELECT count(*)
            FROM public.activity_logs a
            WHERE a.user_id = p_user_id
              AND a.pillar = 'body'
              AND a.activity_date >= p_week_start
              AND a.activity_date < p_week_start + 7
              AND a.activity_date <= p_account_date
              AND a.logged_at <= p_observed_at
        ),
        (
            SELECT count(*)
            FROM public.bond_logs b
            WHERE b.user_id = p_user_id
              AND b.created_at >= p_starts_at
              AND b.created_at < p_ends_at
              AND b.created_at <= p_observed_at
        ) + (
            SELECT count(*)
            FROM public.present_dad_sessions p
            WHERE p.user_id = p_user_id
              AND p.status = 'completed'
              AND p.completed_at >= p_starts_at
              AND p.completed_at < p_ends_at
              AND p.completed_at <= p_observed_at
        ) + (
            SELECT count(*)
            FROM public.activity_logs a
            WHERE a.user_id = p_user_id
              AND a.pillar = 'bond'
              AND a.activity_date >= p_week_start
              AND a.activity_date < p_week_start + 7
              AND a.activity_date <= p_account_date
              AND a.logged_at <= p_observed_at
        );
$function$;

REVOKE ALL ON FUNCTION public.weekly_report_activity_counts(
    uuid, date, timestamptz, timestamptz, timestamptz, date
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.weekly_report_activity_counts(
    uuid, date, timestamptz, timestamptz, timestamptz, date
) TO service_role;

DO $migration$
DECLARE
    definition text;
    original_block text;
    replacement_block text;
    start_pos integer;
    end_pos integer;
BEGIN
    SELECT pg_get_functiondef(
        'public.build_weekly_report_candidate(uuid,date,timestamptz)'::regprocedure
    )
    INTO STRICT definition;

    start_pos := strpos(
        definition,
        'select count(*) into workouts from public.workout_sessions'
    );

    end_pos := strpos(
        definition,
        'select count(distinct date) into checkins'
    );

    IF start_pos = 0 OR end_pos <= start_pos THEN
        RAISE EXCEPTION
            'Unexpected weekly report function definition; migration aborted';
    END IF;

    original_block := substring(
        definition FROM start_pos FOR end_pos - start_pos
    );

    IF strpos(original_block, 'public.bond_logs') = 0
       OR strpos(original_block, 'public.present_dad_sessions') = 0
    THEN
        RAISE EXCEPTION
            'Unexpected activity counting block; migration aborted';
    END IF;

    replacement_block := $replacement$
    select c.workouts, c.bond_sessions
      into workouts, bonds
      from public.weekly_report_activity_counts(
          uid,
          wk,
          first_at,
          last_at,
          observed,
          (v->>'accountDate')::date
      ) c;

    $replacement$;

    EXECUTE overlay(
        definition
        placing replacement_block
        from start_pos
        for end_pos - start_pos
    );
END;
$migration$;

COMMIT;
