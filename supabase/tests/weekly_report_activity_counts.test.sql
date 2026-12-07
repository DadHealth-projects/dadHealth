-- Run only inside the network-isolated fixture database.
-- Requires the activity-count migration in the same transaction.

DO $test$
DECLARE
    u1 uuid := '7e070000-0000-4000-8000-000000000001';
    u2 uuid := '7e070000-0000-4000-8000-000000000002';
    u3 uuid := '7e070000-0000-4000-8000-000000000003';
    wk date := '2026-11-23';
    starts timestamptz := '2026-11-22T19:00Z';
    ends timestamptz := '2026-11-29T19:00Z';
    observed timestamptz := '2026-11-29T18:00Z';
    r record;
BEGIN
    INSERT INTO auth.users(id)
    VALUES (u1), (u2), (u3);

    INSERT INTO public.user_profile(user_id, timezone, created_at)
    VALUES
        (u1, 'Asia/Karachi', '2026-01-01'),
        (u2, 'Asia/Karachi', '2026-01-01'),
        (u3, 'Asia/Karachi', '2026-01-01')
    ON CONFLICT (user_id) DO UPDATE
    SET timezone = EXCLUDED.timezone,
        created_at = EXCLUDED.created_at;

    -- Two valid app workouts on the same day.
    -- Remaining records test exclusion boundaries.
    INSERT INTO public.workout_sessions(
        user_id, exercise_name, duration_minutes,
        calories, performed_at, created_at
    )
    VALUES
        (u1,'Gym',30,100,starts,starts),
        (u1,'Running',30,100,starts + interval '2 hours',
            starts + interval '2 hours'),
        (u1,'Previous week',30,100,starts - interval '1 second',
            starts - interval '1 second'),
        (u1,'Next week',30,100,ends,ends),
        (u1,'Future workout',30,100,observed + interval '1 minute',
            observed),
        (u1,'Late entry',30,100,starts,
            observed + interval '1 minute'),
        (u2,'Other account',30,100,starts,starts);

    -- Manual Body activities.
    INSERT INTO public.activity_logs(
        user_id, client_request_id, pillar,
        activity_type, duration_minutes, intensity,
        activity_date, logged_at
    )
    VALUES
        (u1,gen_random_uuid(),'body','walking',30,'light',wk,starts),
        (u1,gen_random_uuid(),'body','crossfit',30,'hard',wk,starts),
        (u1,gen_random_uuid(),'body','gym',30,'moderate',wk+6,observed),
        (u1,gen_random_uuid(),'body','running',30,'moderate',wk-1,starts),
        (u1,gen_random_uuid(),'body','walking',30,'light',wk+7,observed),
        (u1,gen_random_uuid(),'body','walking',30,'light',wk,
            observed + interval '1 minute'),
        (u2,gen_random_uuid(),'body','gym',30,'moderate',wk,starts);

    -- Manual Bond activities.
    INSERT INTO public.activity_logs(
        user_id, client_request_id, pillar, category,
        activity_type, duration_minutes, contact_day,
        activity_date, logged_at
    )
    VALUES
        (u1,gen_random_uuid(),'bond','routine','school_run',20,true,wk,starts),
        (u1,gen_random_uuid(),'bond','remote','facetime',20,true,wk+6,observed),
        (u1,gen_random_uuid(),'bond','play','lego',20,true,wk-1,starts),
        (u1,gen_random_uuid(),'bond','play','lego',20,true,wk+7,observed),
        (u1,gen_random_uuid(),'bond','play','lego',20,true,wk,
            observed + interval '1 minute'),
        (u2,gen_random_uuid(),'bond','play','lego',20,true,wk,starts);

    -- Mind activity must not increase Body or Bond counters.
    INSERT INTO public.activity_logs(
        user_id, client_request_id, pillar, category,
        activity_type, duration_minutes, activity_date, logged_at
    )
    VALUES
        (u1,gen_random_uuid(),'mind','mindfulness',
            'meditation',10,wk,starts);

    -- Existing Bond source.
    INSERT INTO public.bond_logs(
        user_id, activity_type, quality, minutes, created_at
    )
    VALUES
        (u1,'cook_together',4,30,starts),
        (u1,'cook_together',4,30,observed + interval '1 minute');

    -- Completed and cancelled Present Dad sessions.
    INSERT INTO public.present_dad_sessions(
        user_id, started_at, ends_at, status,
        completed_at, completed_duration_seconds
    )
    VALUES
        (u1,starts,starts + interval '10 minutes',
            'completed',starts + interval '10 minutes',600),
        (u1,starts + interval '1 hour',
            starts + interval '70 minutes',
            'cancelled',NULL,NULL);

    SELECT * INTO STRICT r
    FROM public.weekly_report_activity_counts(
        u1,wk,starts,ends,observed,wk+6
    );

    IF r.workouts IS DISTINCT FROM 5::bigint
       OR r.bond_sessions IS DISTINCT FROM 4::bigint THEN
        RAISE EXCEPTION
            'Account 1 mismatch: workouts %, bond %',
            r.workouts,r.bond_sessions;
    END IF;

    RAISE NOTICE 'PASS: Account 1 — 5 workouts, 4 Bond sessions';

    SELECT * INTO STRICT r
    FROM public.weekly_report_activity_counts(
        u2,wk,starts,ends,observed,wk+6
    );

    IF r.workouts IS DISTINCT FROM 2::bigint
       OR r.bond_sessions IS DISTINCT FROM 1::bigint THEN
        RAISE EXCEPTION
            'Account 2 mismatch: workouts %, bond %',
            r.workouts,r.bond_sessions;
    END IF;

    RAISE NOTICE 'PASS: Account 2 — 2 workouts, 1 Bond session';

    SELECT * INTO STRICT r
    FROM public.weekly_report_activity_counts(
        u3,wk,starts,ends,observed,wk+6
    );

    IF r.workouts IS DISTINCT FROM 0::bigint
       OR r.bond_sessions IS DISTINCT FROM 0::bigint THEN
        RAISE EXCEPTION 'Inactive account returned nonzero counts';
    END IF;

    RAISE NOTICE 'PASS: Account 3 — zero activity';

    -- Account-local date cutoff independently excludes Sunday logs.
    SELECT * INTO STRICT r
    FROM public.weekly_report_activity_counts(
        u1,wk,starts,ends,observed,wk+5
    );

    IF r.workouts IS DISTINCT FROM 4::bigint
       OR r.bond_sessions IS DISTINCT FROM 3::bigint THEN
        RAISE EXCEPTION 'Account date cutoff mismatch';
    END IF;

    RAISE NOTICE 'PASS: Account-local date cutoff';
    RAISE NOTICE 'ALL ACTIVITY COUNT FIXTURES PASSED';
END;
$test$;
