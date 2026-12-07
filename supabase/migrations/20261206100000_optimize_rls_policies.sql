BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Optimise direct auth.uid() calls while preserving existing
-- policy roles, commands, conditions and restrictive guards.

DO $$
DECLARE
    p record;
    new_qual text;
    new_check text;
    statement text;
    updated_count integer := 0;
BEGIN
    FOR p IN
        SELECT *
        FROM pg_policies
        WHERE schemaname IN ('public', 'realtime')
          AND (
              COALESCE(qual, '') LIKE '%auth.uid()%'
              OR COALESCE(with_check, '') LIKE '%auth.uid()%'
          )
          AND policyname <> 'privacy_deleted_session'
    LOOP
        -- Avoid rewriting existing scalar SELECT expressions
        -- or mixing optimised and unoptimised expressions.
        IF COALESCE(p.qual, '') ~* 'SELECT[[:space:]]+auth\.uid\(\)'
           OR COALESCE(p.with_check, '') ~* 'SELECT[[:space:]]+auth\.uid\(\)'
        THEN
            CONTINUE;
        END IF;

        new_qual := replace(
            p.qual,
            'auth.uid()',
            '(SELECT auth.uid())'
        );

        new_check := replace(
            p.with_check,
            'auth.uid()',
            '(SELECT auth.uid())'
        );

        IF new_qual IS NOT DISTINCT FROM p.qual
           AND new_check IS NOT DISTINCT FROM p.with_check
        THEN
            CONTINUE;
        END IF;

        statement := format(
            'ALTER POLICY %I ON %I.%I',
            p.policyname,
            p.schemaname,
            p.tablename
        );

        IF new_qual IS NOT NULL THEN
            statement := statement
                || format(' USING (%s)', new_qual);
        END IF;

        IF new_check IS NOT NULL THEN
            statement := statement
                || format(' WITH CHECK (%s)', new_check);
        END IF;

        EXECUTE statement;

        updated_count := updated_count + 1;
    END LOOP;

    RAISE NOTICE 'Optimised policies: %', updated_count;
END
$$;

-- Remove duplicates only when the live catalogue confirms
-- identical commands, roles and policy expressions.

DO $$
DECLARE
    p record;
    removed_count integer := 0;
BEGIN
    FOR p IN
        SELECT
            schemaname,
            tablename,
            policyname
        FROM (
            SELECT
                *,
                row_number() OVER (
                    PARTITION BY
                        schemaname,
                        tablename,
                        permissive,
                        roles,
                        cmd,
                        qual,
                        with_check
                    ORDER BY policyname
                ) AS duplicate_number
            FROM pg_policies
            WHERE schemaname = 'public'
              AND tablename IN ('bond_logs', 'user_circles')
              AND permissive = 'PERMISSIVE'
        ) AS policies
        WHERE duplicate_number > 1
    LOOP
        EXECUTE format(
            'DROP POLICY %I ON %I.%I',
            p.policyname,
            p.schemaname,
            p.tablename
        );

        RAISE NOTICE 'Removed duplicate: %.% — %',
            p.schemaname,
            p.tablename,
            p.policyname;

        removed_count := removed_count + 1;
    END LOOP;

    RAISE NOTICE 'Duplicate policies removed: %', removed_count;
END
$$;

COMMIT;
