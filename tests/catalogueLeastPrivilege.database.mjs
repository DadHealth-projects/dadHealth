import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

test('SEC-01 BUG-02: actual catalogue security boundaries', {
  skip: process.env.RUN_CATALOGUE_DB !== '1',
}, () => {
  const container = 'dadhealth-backup-restore-v2';

  const network = execFileSync('docker', [
    'inspect', '--format',
    '{{.HostConfig.NetworkMode}}', container,
  ], { encoding: 'utf8' }).trim();

  assert.equal(network, 'none');

  const source = readFileSync(new URL(
    '../supabase/migrations/20261211130000_catalogue_least_privilege.sql',
    import.meta.url
  ), 'utf8');

  assert.equal((source.match(/^begin;$/gim) || []).length, 1);
  assert.equal((source.match(/^commit;$/gim) || []).length, 1);

  const migration = source
    .replace(/^begin;$/im, '')
    .replace(/^commit;$/im, '');

  const sql = [
    'BEGIN;',
    migration,
    String.raw`
CREATE FUNCTION pg_temp.audit_assert(ok boolean, label text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: %', label;
  END IF;
  RAISE NOTICE 'PASS: %', label;
END $$;

INSERT INTO auth.users(id,email)
VALUES
('f0630000-0000-4000-8000-000000000001','audit-a@example.invalid'),
('f0630000-0000-4000-8000-000000000002','audit-b@example.invalid');

SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claim.role = 'service_role';

INSERT INTO public.therapists(id,name,price_per_hour)
VALUES ('f0630000-0000-4000-8000-000000000003','Audit therapist',50);

UPDATE public.therapists SET price_per_hour=55
WHERE id='f0630000-0000-4000-8000-000000000003';

SELECT pg_temp.audit_assert(
  (SELECT price_per_hour=55 FROM public.therapists
   WHERE id='f0630000-0000-4000-8000-000000000003'),
  'Administrator therapist insert and update'
);

INSERT INTO public.dad_dates(
  id,user_id,icon,name,age_range,budget,duration_minutes,source
)
VALUES
('f0630000-0000-4000-8000-000000000004',
 null,'map-pin','Audit shared activity','All','Free',60,'admin'),
('f0630000-0000-4000-8000-000000000005',
 'f0630000-0000-4000-8000-000000000002',
 'map-pin','Audit B activity','All','Free',60,'ai_search');

SELECT public.complete_task(
 'f0630000-0000-4000-8000-000000000002','Audit B task'
);

RESET ROLE;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.role = 'authenticated';
SET LOCAL request.jwt.claim.sub =
 'f0630000-0000-4000-8000-000000000001';

SELECT pg_temp.audit_assert(
  auth.uid()='f0630000-0000-4000-8000-000000000001'::uuid,
  'Authenticated fixture identity'
);

SELECT pg_temp.audit_assert(
  public.privacy_current_account_available(),
  'Active account privacy guard'
);

SELECT pg_temp.audit_assert(
  (SELECT count(*)=1 FROM public.therapists
   WHERE id='f0630000-0000-4000-8000-000000000003'),
  'Authenticated therapist browsing'
);

DO $$
BEGIN
  BEGIN
    INSERT INTO public.therapists(name,price_per_hour)
    VALUES ('Unauthorized fixture',50);
    RAISE EXCEPTION 'Unauthorized therapist insert succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Therapist insert denied';
  END;

  BEGIN
    UPDATE public.therapists SET price_per_hour=1
    WHERE id='f0630000-0000-4000-8000-000000000003';
    RAISE EXCEPTION 'Unauthorized therapist update succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Therapist update denied';
  END;

  BEGIN
    DELETE FROM public.therapists
    WHERE id='f0630000-0000-4000-8000-000000000003';
    RAISE EXCEPTION 'Unauthorized therapist delete succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Therapist delete denied';
  END;
END $$;

SELECT public.complete_task(auth.uid(),'Audit A task');
SELECT public.complete_task(auth.uid(),'Audit A task');

SELECT pg_temp.audit_assert(
  (SELECT count(*)=1 AND bool_and(status='done')
   FROM public.daily_tasks
   WHERE user_id=auth.uid() AND title='Audit A task'),
  'Owner task RPC and duplicate protection'
);

SELECT pg_temp.audit_assert(
  NOT EXISTS(
    SELECT 1 FROM public.daily_tasks
    WHERE user_id='f0630000-0000-4000-8000-000000000002'
  ),
  'Foreign daily tasks hidden'
);

DO $$
BEGIN
  BEGIN
    PERFORM public.complete_task(
      'f0630000-0000-4000-8000-000000000002','Forged task'
    );
    RAISE EXCEPTION 'Foreign task RPC succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Foreign task RPC denied';
  END;

  BEGIN
    INSERT INTO public.daily_tasks(user_id,title,date)
    VALUES (
      'f0630000-0000-4000-8000-000000000002',
      'Forged task',current_date
    );
    RAISE EXCEPTION 'Foreign task insert succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Foreign task insert denied';
  END;

  UPDATE public.daily_tasks SET status='open'
  WHERE user_id='f0630000-0000-4000-8000-000000000002';

  IF FOUND THEN
    RAISE EXCEPTION 'Foreign task update succeeded';
  END IF;

  RAISE NOTICE 'PASS: Foreign task update blocked';
END $$;

SELECT pg_temp.audit_assert(
  (SELECT count(*)=1 FROM public.dad_dates
   WHERE id='f0630000-0000-4000-8000-000000000004'),
  'Shared administrator Dad Date visible'
);

SELECT pg_temp.audit_assert(
  NOT EXISTS(
    SELECT 1 FROM public.dad_dates
    WHERE id='f0630000-0000-4000-8000-000000000005'
  ),
  'Foreign saved Dad Date hidden'
);

INSERT INTO public.dad_dates(
  id,user_id,icon,name,age_range,budget,duration_minutes,source
)
VALUES (
 'f0630000-0000-4000-8000-000000000006',
 auth.uid(),'map-pin','Audit A activity','All','Free',60,'ai_search'
);

UPDATE public.dad_dates SET duration_minutes=90
WHERE id='f0630000-0000-4000-8000-000000000006';

SELECT pg_temp.audit_assert(
  (SELECT duration_minutes=90 FROM public.dad_dates
   WHERE id='f0630000-0000-4000-8000-000000000006'),
  'Owner Dad Date insert and update'
);

DO $$
BEGIN
  UPDATE public.dad_dates SET name='Unauthorized change'
  WHERE id IN (
    'f0630000-0000-4000-8000-000000000004',
    'f0630000-0000-4000-8000-000000000005'
  );

  IF FOUND THEN
    RAISE EXCEPTION 'Unauthorized Dad Date update succeeded';
  END IF;

  RAISE NOTICE 'PASS: Shared and foreign Dad Date updates blocked';

  DELETE FROM public.dad_dates
  WHERE id IN (
    'f0630000-0000-4000-8000-000000000004',
    'f0630000-0000-4000-8000-000000000005'
  );

  IF FOUND THEN
    RAISE EXCEPTION 'Unauthorized Dad Date delete succeeded';
  END IF;

  RAISE NOTICE 'PASS: Shared and foreign Dad Date deletes blocked';

  BEGIN
    INSERT INTO public.dad_dates(
      user_id,icon,name,age_range,budget,duration_minutes,source
    )
    VALUES (null,'map-pin','Forged admin','All','Free',60,'admin');
    RAISE EXCEPTION 'Forged administrator activity succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Forged administrator activity denied';
  END;

  BEGIN
    INSERT INTO public.dad_dates(
      user_id,icon,name,age_range,budget,duration_minutes,source
    )
    VALUES (
      'f0630000-0000-4000-8000-000000000002',
      'map-pin','Forged owner','All','Free',60,'ai_search'
    );
    RAISE EXCEPTION 'Foreign Dad Date insert succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Foreign Dad Date insert denied';
  END;
END $$;

WITH removed AS (
  DELETE FROM public.dad_dates
  WHERE id='f0630000-0000-4000-8000-000000000006'
  RETURNING id
)
SELECT pg_temp.audit_assert(
  (SELECT count(*)=1 FROM removed),
  'Owner Dad Date deletion'
);

RESET ROLE;

INSERT INTO public.account_deletion_tombstones(user_id,operation_id)
VALUES (
 'f0630000-0000-4000-8000-000000000001',
 'f0630000-0000-4000-8000-000000000007'
);

SET LOCAL ROLE authenticated;

SELECT pg_temp.audit_assert(
  NOT public.privacy_current_account_available(),
  'Deleted account privacy guard'
);

SELECT pg_temp.audit_assert(
  NOT EXISTS(
    SELECT 1 FROM public.daily_tasks WHERE user_id=auth.uid()
  ),
  'Deleted account daily tasks hidden'
);

SELECT pg_temp.audit_assert(
  NOT EXISTS(
    SELECT 1 FROM public.dad_dates
    WHERE id='f0630000-0000-4000-8000-000000000004'
  ),
  'Deleted account Dad Dates hidden'
);

DO $$
BEGIN
  BEGIN
    PERFORM public.complete_task(auth.uid(),'Deleted account task');
    RAISE EXCEPTION 'Deleted account task write succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: Deleted account task write denied';
  END;
END $$;

RESET ROLE;
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claim.role = 'service_role';

WITH removed AS (
  DELETE FROM public.therapists
  WHERE id='f0630000-0000-4000-8000-000000000003'
  RETURNING id
)
SELECT pg_temp.audit_assert(
  (SELECT count(*)=1 FROM removed),
  'Administrator therapist deletion'
);

RESET ROLE;
ROLLBACK;

SELECT 'CATALOGUE_BEHAVIOUR_PASSED';
`
  ].join('\n');

  const output = execFileSync('docker', [
    'exec', '-i', container,
    'psql', '-X', '-U', 'supabase_admin',
    '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
  ], {
    input: sql,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  assert.match(output, /CATALOGUE_BEHAVIOUR_PASSED/);
});
