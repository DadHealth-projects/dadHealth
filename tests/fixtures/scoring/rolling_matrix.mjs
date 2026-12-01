// Phase 1 scoring verification on the LIVE production scoring functions (all four copied
// verbatim and fingerprint-matched 2026-11-26). Synthetic accounts only. Nothing here changes
// the agreed formulas; only helpers outside the scoring path are stubbed.
import { readFileSync } from 'node:fs';
import { fresh, as, check, done, attempt, A, B } from './common.mjs';

const WEEK = '2026-11-23';
const db = await fresh();
await db.exec(`
  create table public.mind_score_model_config(model_version text primary key, effective_week_start date, activity_target numeric);
  create table public.body_bond_score_model_config(model_version text primary key, effective_week_start date);
  create table public.dad_score_model_config(model_version text primary key, effective_week_start date, manual_weight numeric, mind_checkin_weight numeric, checkin_weight numeric, other_weight numeric);
  insert into public.mind_score_model_config values ('mind_70_30_v2','2026-11-23',28);
  insert into public.body_bond_score_model_config values ('body_bond_70_30_v3','2026-11-23');
  insert into public.dad_score_model_config values ('60_40_10_30_v1','2026-10-19',60,40,10,30);
  create table public.user_profile(user_id uuid primary key, manual_pro_grant boolean default false);
  insert into public.user_profile values ('${A}', false), ('${B}', true);  -- A Free, B Pro (C: trial, added below)
  create table public.mood_logs(id uuid default gen_random_uuid() primary key, user_id uuid, date date, mood_value int,
    mood_scale_version int default 2, stress_level int, energy_level int, connection_level int, unique(user_id, date));
  create table public.activity_logs(id uuid default gen_random_uuid() primary key, user_id uuid, activity_date date, pillar text,
    activity_type text, category text, intensity text, duration_minutes int, logged_at timestamptz default now(),
    client_request_id uuid default gen_random_uuid(), unique(user_id, client_request_id));
  create table public.workout_sessions(id uuid default gen_random_uuid() primary key, user_id uuid, performed_at timestamptz);
  create table public.sleep_logs(id uuid default gen_random_uuid() primary key, user_id uuid, date date, hours numeric, unique(user_id, date));
  create table public.body_metrics(id uuid default gen_random_uuid() primary key, user_id uuid, metric_type text, value numeric, recorded_at timestamptz);
  create table public.journal_entries(id uuid default gen_random_uuid() primary key, user_id uuid, created_at timestamptz, scoring_date date);
  create table public.bond_logs(id uuid default gen_random_uuid() primary key, user_id uuid, quality int, created_at timestamptz, activity_type text);
  create table public.co_parenting_schedules(user_id uuid, custody_dates date[]);
  create table public.present_dad_sessions(id uuid default gen_random_uuid() primary key, user_id uuid, status text, completed_at timestamptz);
  create table public.mind_reset_sessions(id uuid primary key, user_id uuid, activity_date date);
  create function public.scoring_week_boundary(uuid, date) returns timestamptz language sql as $$ select $2::timestamptz $$;
  create function public.scoring_timezone_at(uuid, timestamptz) returns text language sql as $$ select 'UTC'::text $$;
  create function public.calculate_dad_score_period_pre_phase2(uuid, date, date, timestamptz, timestamptz)
    returns table(mind_score numeric, body_score numeric, bond_score numeric, mind_has_data boolean, body_has_data boolean, bond_has_data boolean)
    language sql as $$ select -1::numeric, -1::numeric, -1::numeric, false, false, false $$;
`);
await db.exec(readFileSync(new URL('./live_scoring_sources.sql', import.meta.url), 'utf8'));
await db.exec(readFileSync(new URL('./live_scoring_functions.sql', import.meta.url), 'utf8'));
// Production since 26 Nov = these sources + migration 20261126100000 (step 09, verified live).
// LEGACY=1 reproduces the pre-09 defect for comparison.
if (process.env.LEGACY !== '1') await db.exec(readFileSync(new URL('../../../supabase/migrations/20261126100000_m3_body_missing_data_points.sql', import.meta.url), 'utf8'));
console.log(process.env.LEGACY === '1' ? 'MODE: pre-step-09 (legacy defect)' : 'MODE: production as live since 26 Nov (step 09 applied)');
await db.exec(`grant execute on all functions in schema public to authenticated;`);

const n = (v) => Number(v);
const near = (a, b) => Math.abs(n(a) - b) < 1e-9;
async function score(user = A, week = WEEK) {
  await as(db, 'postgres');
  return (await db.query(`select * from public.calculate_dad_score_period('${user}', '${week}', '${week}'::date + 7, '${week}', '${week}'::date + 7)`)).rows[0];
}
const reset = () => db.exec(`truncate public.mood_logs, public.activity_logs, public.workout_sessions, public.sleep_logs, public.body_metrics,
  public.journal_entries, public.bond_logs, public.present_dad_sessions, public.mind_reset_sessions, public.co_parenting_schedules;`);
const checkins = (user, days, week = WEEK) => db.exec(`insert into public.mood_logs(user_id,date,mood_value,energy_level,connection_level)
  select '${user}', '${week}'::date + d, 3, 4, 4 from generate_series(0, ${days - 1}) d`);
const resets = (user, days, perDay = 1) => db.exec(`insert into public.mind_reset_sessions
  select gen_random_uuid(), '${user}', '${WEEK}'::date + d from generate_series(0, ${days - 1}) d, generate_series(1, ${perDay})`);
const manualBody = (user, days, perDay = 1) => db.exec(`insert into public.activity_logs(user_id,activity_date,pillar,activity_type,intensity,duration_minutes)
  select '${user}', '${WEEK}'::date + d, 'body', 'workout', 'moderate', 60 from generate_series(0, ${days - 1}) d, generate_series(1, ${perDay})`);


// Load the actual rolling function from the new migration.
const migration = readFileSync(
  new URL(
    '../../../supabase/migrations/20261130120000_rolling_dad_score.sql',
    import.meta.url
  ),
  'utf8'
);

const viewStart = migration.indexOf(
  '-- Current scores use rolling periods.'
);

if (viewStart < 0) throw new Error('Migration marker missing');

// UTC fixture boundary; real timezone coverage is separate.
await db.exec(`
  create function public.scoring_display_boundary(uuid, date)
  returns timestamptz language sql stable
  as $$ select $2::timestamptz $$;
`);

await db.exec(migration.slice(0, viewStart) + '\ncommit;');

async function rolling(end, user = A) {
  await as(db, 'service_role');
  return (await db.query(
    `select * from public.calculate_dad_score_rolling(
      '${user}', '${end}'::date
    )`
  )).rows[0];
}

await as(db, 'postgres');
await reset();
await checkins(A, 7);
await resets(A, 7);
await manualBody(A, 7);

await db.exec(`
  insert into public.activity_logs(
    user_id, activity_date, pillar,
    activity_type, category, duration_minutes
  )
  select '${A}', '${WEEK}'::date + d,
    'bond', 'walk', 'active', 60
  from generate_series(0,6) d;
`);

const sunday = await rolling('2026-11-30');

check('Sunday: all three pillars reach 100',
  ['mind_score','body_score','bond_score']
    .every(k => near(sunday[k], 100)),
  JSON.stringify(sunday));

const mondayBefore = await rolling('2026-12-01');

check('Monday: previous six days still contribute',
  ['mind_score','body_score','bond_score']
    .every(k => n(mondayBefore[k]) >= 60),
  JSON.stringify(mondayBefore));

await as(db, 'postgres');
await checkins(A, 1, '2026-11-30');

await db.exec(`
  insert into public.mind_reset_sessions
  values (gen_random_uuid(), '${A}', '2026-11-30');

  insert into public.activity_logs(
    user_id, activity_date, pillar,
    activity_type, intensity, duration_minutes
  )
  values ('${A}', '2026-11-30',
    'body', 'workout', 'moderate', 60);

  insert into public.activity_logs(
    user_id, activity_date, pillar,
    activity_type, category, duration_minutes
  )
  values ('${A}', '2026-11-30',
    'bond', 'walk', 'active', 60);
`);

const mondayAfter = await rolling('2026-12-01');

check('Monday: consistent habits maintain 100',
  ['mind_score','body_score','bond_score']
    .every(k => near(mondayAfter[k], 100)),
  JSON.stringify(mondayAfter));

const repeated = await rolling('2026-12-01');

check('Repeated calculation returns identical scores',
  JSON.stringify(repeated) === JSON.stringify(mondayAfter));

const expired = await rolling('2026-12-08');

check('Old activity expires after seven days',
  ['mind_score','body_score','bond_score']
    .every(k => near(expired[k], 0)),
  JSON.stringify(expired));

const other = await rolling('2026-12-01', B);

check('Another account receives no credit from A',
  ['mind_score','body_score','bond_score']
    .every(k => near(other[k], 0)));

await as(db, 'authenticated', A);

const denied = await attempt(db,
  `select * from public.calculate_dad_score_rolling(
    '${B}', '2026-12-01'
  )`
);

check('Cross-account scoring is denied',
  /score_user_mismatch/.test(denied ?? ''));

await as(db, 'postgres');

const historical = await score(A);

check('Completed historical week remains at 100',
  ['mind_score','body_score','bond_score']
    .every(k => near(historical[k], 100)),
  JSON.stringify(historical));


// Full migration and view integration.
await as(db, 'postgres');

await db.exec(`
  alter table public.user_profile
    add column created_at timestamptz
    default '2026-11-01 12:00:00+00';

  create table public.activity_score_config (
    singleton boolean primary key,
    effective_week_start date
  );

  insert into public.activity_score_config
    values (true, '2026-09-28');

  create function public.scoring_current_date(uuid)
  returns date language sql stable
  as $$ select '2026-11-30'::date $$;

  create function public.scoring_date_at(uuid, timestamptz)
  returns date language sql stable
  as $$ select ($2 at time zone 'UTC')::date $$;
`);

await db.exec(migration);

await as(db, 'service_role');

await as(db, 'postgres');
await reset();
await checkins(A, 7, '2026-11-24');

await as(db, 'service_role');

const expected = await rolling('2026-12-01');

await as(db, 'postgres');

await db.exec(`
  grant select on all tables in schema public
    to authenticated;
  grant execute on function
    public.scoring_current_date(uuid),
    public.scoring_display_boundary(uuid,date)
    to authenticated;

  revoke all on function
    public.scoring_date_at(uuid,timestamptz)
    from public, anon, authenticated;

  grant execute on function
    public.scoring_date_at(uuid,timestamptz)
    to service_role;

  alter table public.user_profile enable row level security;

  create policy rolling_fixture_owner
    on public.user_profile for select
    to authenticated
    using (user_id = auth.uid());
`);

await as(db, 'authenticated', A);

let originalPermissionFailure = false;

try {
  await db.query(
    'select * from public.dad_score_view where user_id = auth.uid()'
  );
} catch (error) {
  originalPermissionFailure =
    error.code === '42501' &&
    error.message.includes('scoring_date_at');
}

check('Original migration reproduces production permission failure',
  originalPermissionFailure);

await as(db, 'postgres');

await db.exec(readFileSync(
  new URL(
    '../../../supabase/migrations/20261130130000_rolling_score_access.sql',
    import.meta.url
  ),
  'utf8'
));

await as(db, 'authenticated', A);

const permissions = (await db.query(`
  select has_function_privilege(
    current_user,
    'public.scoring_date_at(uuid,timestamptz)',
    'EXECUTE'
  ) as allowed
`)).rows[0];

check('Internal scoring date function remains restricted',
  permissions.allowed === false);

let crossAccountBlocked = false;

try {
  await db.query(`
    select public.scoring_date_at_owned('${B}', now())
  `);
} catch (error) {
  crossAccountBlocked = error.code === '42501';
}

check('Cross-account scoring date access is blocked',
  crossAccountBlocked);

const rows = (await db.query(
  'select * from public.dad_score_view where user_id = auth.uid()'
)).rows;

check('Current score view exposes only the signed-in account',
  rows.length === 1 && rows[0].user_id === A);

const row = rows[0];

check('Current score view matches rolling calculation',
  Boolean(row) &&
  near(row.mind_score, n(expected.mind_score)) &&
  near(row.body_score, n(expected.body_score)) &&
  near(row.bond_score, Math.round(n(expected.bond_score))),
  JSON.stringify(row));

check('Seven check-ins remain worth 70 points',
  Boolean(row) &&
  near(row.mind_score, 70) &&
  near(row.body_score, 70) &&
  near(row.bond_score, 70));

check('Overall score remains correctly calculated',
  Boolean(row) && n(row.total_score) === 70);

check('Established account has baseline available',
  row?.baseline_available === true);

await as(db, 'postgres');

await db.exec(`
  update public.user_profile
  set created_at = '2026-11-27 12:00:00+00'
  where user_id = '${A}';
`);

await as(db, 'authenticated', A);

const newUser = (await db.query(
  'select * from public.dad_score_view where user_id = auth.uid()'
)).rows[0];

check('New account does not expose premature trends',
  newUser?.baseline_available === false &&
  newUser?.mind_week_change === null &&
  newUser?.body_week_change === null &&
  newUser?.bond_week_change === null);


await as(db, 'authenticated', B);

const secondAccount = (await db.query(
  'select * from public.dad_score_view where user_id = auth.uid()'
)).rows;

check('Permission fix also works for a second account',
  secondAccount.length === 1 &&
  secondAccount[0].user_id === B);

await db.close();
done();
