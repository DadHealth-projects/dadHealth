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


// V4 live view integration.
// Exercise actual scoring functions and existing permissions.

await as(db, 'postgres');

await db.exec(`
  create table public.deleted_test_accounts (
    user_id uuid primary key
  );

  create function public.privacy_current_account_available()
  returns boolean language sql stable as $$
    select auth.uid() is not null
      and not exists (
        select 1 from public.deleted_test_accounts
        where user_id = auth.uid()
      );
  $$;

  alter table public.workout_sessions
    add column if not exists duration_minutes numeric;

  alter table public.sleep_logs
    add column if not exists source text default 'manual';

  alter table public.body_metrics
    add column if not exists source text default 'manual';

  update public.user_profile
    set created_at = '2026-11-01 12:00:00+00';
`);

const v4Sql = readFileSync(
  new URL(
    '../../../supabase/migrations/20261205100000_daily_health_scoring_v4.sql',
    import.meta.url
  ),
  'utf8'
);

const engineEnd = v4Sql.indexOf(
  'create or replace function public.get_daily_health_breakdown()'
);

const activationStart = v4Sql.indexOf(
  'create table public.daily_health_score_model_config'
);

const activationEnd = v4Sql.indexOf(
  '-- Preserve the existing historical calculation exactly.'
);

if (
  engineEnd < 0 ||
  activationStart < engineEnd ||
  activationEnd < activationStart
) {
  throw new Error('V4 migration boundaries missing');
}

const healthSql = readFileSync(
  new URL(
    '../../../supabase/migrations/20261204100000_final_health_integration.sql',
    import.meta.url
  ),
  'utf8'
);

const movementMatch = healthSql.match(
  /create\s+(?:or\s+replace\s+)?function\s+public\.calculate_daily_body_movement\s*\([\s\S]*?\bas\s+(\$[a-zA-Z_0-9]*\$)[\s\S]*?\1\s*;/i
);

if (!movementMatch) {
  throw new Error('Daily movement function extraction failed');
}

await db.exec(movementMatch[0]);

await db.exec(
  v4Sql.slice(0, engineEnd) + '\ncommit;'
);

await db.exec(
  'begin;\n' +
  v4Sql.slice(activationStart, activationEnd) +
  '\ncommit;'
);

await reset();
await checkins(A, 7, '2026-11-24');

await as(db, 'authenticated', A);

const inactiveV4 = (await db.query(`
  select * from public.dad_score_view
`)).rows;

check('V4 inactive view preserves owner access',
  inactiveV4.length === 1 &&
  inactiveV4[0].user_id === A);

check('V4 inactive view preserves legacy scores',
  near(inactiveV4[0]?.mind_score, 70) &&
  near(inactiveV4[0]?.body_score, 70) &&
  near(inactiveV4[0]?.bond_score, 70));

await as(db, 'postgres');

await db.exec(`
  update public.daily_health_score_model_config
    set effective_week_start = '2026-11-30';
`);

await as(db, 'authenticated', A);

const activeV4 = (await db.query(`
  select * from public.dad_score_view
`)).rows[0];

check('V4 active view applies scaled scoring',
  near(activeV4?.mind_score, 66.5) &&
  near(activeV4?.body_score, 66.5) &&
  near(activeV4?.bond_score, 67) &&
  near(activeV4?.total_score, 67));

check('V4 suppresses comparisons at activation',
  activeV4?.mind_week_change === null &&
  activeV4?.body_week_change === null &&
  activeV4?.bond_week_change === null);

await as(db, 'authenticated', B);

const otherV4 = (await db.query(`
  select * from public.dad_score_view
`)).rows;

check('V4 preserves account isolation',
  otherV4.length === 1 &&
  otherV4[0].user_id === B);

await as(db, 'postgres');


check('Inactive V4 exposes legacy model metadata',
  inactiveV4[0]?.score_model_version === 'body_bond_70_30_v3');

check('Active V4 exposes correct model metadata',
  activeV4?.score_model_version === 'daily_health_70_30_95_v4');

// V4 historical and report integration.

await as(db, 'postgres');

const migrationSource = name => readFileSync(
  new URL('../../../supabase/migrations/' + name, import.meta.url),
  'utf8'
);

function extractFunction(source, name) {
  const pattern = new RegExp(
    'create\\s+(?:or\\s+replace\\s+)?function\\s+public\\.' +
    name +
    '\\s*\\([\\s\\S]*?\\bas\\s+(\\$[a-zA-Z_0-9]*\\$)[\\s\\S]*?\\1\\s*;',
    'i'
  );

  const match = source.match(pattern);

  if (!match) {
    throw new Error('Missing function: ' + name);
  }

  return match[0];
}

const reportSource = migrationSource(
  '20261115110000_weekly_report_release_0600.sql'
);

const releaseSource = migrationSource(
  '20261130140000_weekly_report_release_1800.sql'
);

const historicalSource = migrationSource(
  '20261111130000_body_bond_70_30_scoring.sql'
);

await db.exec(`
  alter table public.mind_reset_sessions
    add column if not exists completed_at timestamptz;

  create table if not exists public.weekly_report_snapshots (
    user_id uuid not null,
    reporting_week_start date not null,
    payload jsonb not null,
    primary key (user_id, reporting_week_start)
  );

  create table if not exists public.user_streaks (
    user_id uuid primary key,
    streak_count integer
  );

  create table if not exists public.user_streak_freezes (
    user_id uuid,
    missed_date date
  );
`);

await db.exec(extractFunction(
  reportSource,
  'validate_weekly_report_observation'
));

await db.exec(extractFunction(
  migrationSource('20261013100000_score_baseline_availability.sql'),
  'is_dad_score_baseline_available'
));

await db.exec(extractFunction(
  reportSource,
  'build_weekly_report_candidate'
));

await db.exec(extractFunction(
  releaseSource,
  'weekly_report_release_at'
));

// Reproduce the current release schedule in the isolated fixture.
const releaseValidator = extractFunction(
  reportSource,
  'validate_weekly_report_observation'
).replace(
  /\(\(p_week\s*\+\s*6\)::timestamp\s*\+\s*interval '6 hours'\)\s*at time zone 'Europe\/London'/,
  'public.weekly_report_release_at(p_week)'
);

const releaseCandidate = extractFunction(
  reportSource,
  'build_weekly_report_candidate'
).replace(
  /\(\(wk\s*\+\s*6\)::timestamp\s*\+\s*interval '6 hours'\)\s*at time zone 'Europe\/London'/,
  'public.weekly_report_release_at(wk)'
);

if (!releaseValidator.includes('public.weekly_report_release_at(p_week)') ||
    !releaseCandidate.includes('public.weekly_report_release_at(wk)')) {
  throw new Error('Release fixture replacement failed');
}

await db.exec(releaseValidator);
await db.exec(releaseCandidate);

await db.exec(extractFunction(
  historicalSource,
  'calculate_dad_score_period'
));

await reset();
await checkins(A, 7, '2026-11-23');
await checkins(A, 7, '2026-11-30');

await as(db, 'service_role');

const legacyBefore = (await db.query(`
  select * from public.calculate_dad_score_period(
    '${A}', '2026-11-23', '2026-11-30',
    '2026-11-23T00:00Z', '2026-11-30T00:00Z'
  )
`)).rows[0];

const reportBefore = (await db.query(`
  select public.build_weekly_report_candidate(
    '${A}', '2026-11-23', '2026-11-29T18:00Z'
  ) as result
`)).rows[0].result;

check('Legacy report available before V4 migration',
  reportBefore.state === 'available');

await as(db, 'postgres');

await db.query(`
  insert into public.weekly_report_snapshots
    (user_id, reporting_week_start, payload)
  values ($1, $2, $3::jsonb)
`, [A, '2026-11-23', JSON.stringify(reportBefore.snapshot)]);

const remainingStart = v4Sql.indexOf(
  '-- Preserve the existing historical calculation exactly.'
);

if (remainingStart < 0) {
  throw new Error('Historical migration boundary missing');
}

// Daily health breakdown and its V2 wrapper are exercised
// separately in dailyHealthScoringV4.database.mjs.
const remainingEnd = v4Sql.indexOf(
  '-- 6. Model-aware daily health breakdown.'
);

if (remainingEnd <= remainingStart) {
  throw new Error('Historical migration end boundary missing');
}

await db.exec(
  'begin;\n' +
  v4Sql.slice(remainingStart, remainingEnd) +
  '\ncommit;'
);

await as(db, 'service_role');

const legacyAfter = (await db.query(`
  select * from public.calculate_dad_score_period(
    '${A}', '2026-11-23', '2026-11-30',
    '2026-11-23T00:00Z', '2026-11-30T00:00Z'
  )
`)).rows[0];

check('V4 preserves historical calculation',
  JSON.stringify(legacyBefore) === JSON.stringify(legacyAfter));

const historicalV4 = (await db.query(`
  select * from public.calculate_dad_score_period(
    '${A}', '2026-11-30', '2026-12-07',
    '2026-11-30T00:00Z', '2026-12-07T00:00Z'
  )
`)).rows[0];

check('V4 historical period applies scaled scores',
  near(historicalV4.mind_score, 66.5) &&
  near(historicalV4.body_score, 66.5) &&
  near(historicalV4.bond_score, 66.5));

const reportV4 = (await db.query(`
  select public.build_weekly_report_candidate(
    '${A}', '2026-11-30', '2026-12-06T18:00Z'
  ) as result
`)).rows[0].result;

check('V4 report is available at Sunday 6 PM UK',
  reportV4.state === 'available');

check('V4 report uses correct scoring model',
  reportV4.snapshot?.period?.scoringModel?.startsWith(
    'daily_health_70_30_95_v4:'
  ));

check('V4 report scores match canonical calculation',
  near(reportV4.snapshot?.pillars?.mind?.score?.value, 66.5) &&
  near(reportV4.snapshot?.pillars?.body?.score?.value, 66.5) &&
  near(reportV4.snapshot?.pillars?.bond?.score?.value, 66.5));

check('V4 report suppresses cross-model comparison',
  reportV4.snapshot?.comparison?.state === 'unavailable' &&
  reportV4.snapshot?.comparison?.reason === 'model_mismatch');

const earlyReport = (await db.query(`
  select public.build_weekly_report_candidate(
    '${A}', '2026-11-30', '2026-12-06T17:59:59Z'
  ) as result
`)).rows[0].result;

check('V4 report unavailable before Sunday release',
  earlyReport.reason === 'before_release');

await as(db, 'postgres');

const savedReport = (await db.query(`
  select payload from public.weekly_report_snapshots
  where user_id = '${A}'
    and reporting_week_start = '2026-11-23'
`)).rows[0].payload;

check('V4 migration preserves saved report snapshot',
  JSON.stringify(savedReport) ===
  JSON.stringify(reportBefore.snapshot));

let activationBlocked = false;

try {
  await db.exec(`
    update public.daily_health_score_model_config
    set effective_week_start = '2026-11-23'
  `);
} catch (error) {
  activationBlocked = error.code === '23514';
}

check('Retroactive V4 activation is blocked',
  activationBlocked);


// Reproduce the service-role read permissions required by
// the security-invoker history view in this isolated fixture.
await as(db, 'postgres');

await db.exec(`
  grant select on
    public.user_profile,
    public.activity_score_config,
    public.mind_score_model_config,
    public.body_bond_score_model_config,
    public.dad_score_model_config,
    public.daily_health_score_model_config
  to service_role;
`);

// Calendar history must use elapsed calendar dates, not rolling dates.
async function setHistoryToday(day) {
  await as(db, 'postgres');

  await db.exec(`
    create or replace function public.scoring_current_date(uuid)
    returns date language sql stable
    as $$ select '${day}'::date $$;
  `);

  await as(db, 'service_role');
}

async function readHistoryWeek(week) {
  return (await db.query(`
    select *
    from public.dad_score_history_view
    where user_id = '${A}'
      and week_start = '${week}'
  `)).rows[0];
}

const calendarCases = [
  ['2026-11-30', 9.5, 10, 'Monday'],
  ['2026-12-01', 19, 19, 'Tuesday'],
  ['2026-12-03', 38, 38, 'Thursday'],
  ['2026-12-06', 66.5, 67, 'Sunday'],
];

for (const [day, expectedPillar, expectedTotal, label] of calendarCases) {
  await setHistoryToday(day);

  const point = await readHistoryWeek('2026-11-30');

  check(`V4 calendar history ${label} uses elapsed dates`,
    Boolean(point) &&
    near(point.mind_score, expectedPillar) &&
    near(point.body_score, expectedPillar) &&
    near(point.bond_score, expectedPillar) &&
    near(point.total_score, expectedTotal),
    JSON.stringify(point));
}

await setHistoryToday('2026-11-30');

const mondayHistory = await readHistoryWeek('2026-11-30');

check('V4 calendar history excludes future check-ins',
  near(mondayHistory.mind_score, 9.5) &&
  near(mondayHistory.body_score, 9.5) &&
  near(mondayHistory.bond_score, 9.5));

check('V4 calendar history exposes correct model metadata',
  mondayHistory.score_model_version ===
    'daily_health_70_30_95_v4');

const mondayRolling = (await db.query(`
  select *
  from public.calculate_dad_score_rolling_v4(
    '${A}', '2026-12-01'
  )
`)).rows[0];

check('V4 live rolling score does not reset on Monday',
  near(mondayRolling.mind_score, 66.5) &&
  near(mondayRolling.body_score, 66.5) &&
  near(mondayRolling.bond_score, 66.5));

const previousWeek = await readHistoryWeek('2026-11-23');

check('Calendar history preserves the previous scoring model',
  previousWeek.score_model_version !==
    'daily_health_70_30_95_v4');

check('Calendar history preserves legacy pillar calculations',
  near(previousWeek.mind_score, n(legacyBefore.mind_score)) &&
  near(previousWeek.body_score, n(legacyBefore.body_score)) &&
  near(previousWeek.bond_score, n(legacyBefore.bond_score)));

await setHistoryToday('2026-12-07');

const completedWeek = await readHistoryWeek('2026-11-30');

check('Completed V4 calendar week retains its full score',
  near(completedWeek.mind_score, 66.5) &&
  near(completedWeek.body_score, 66.5) &&
  near(completedWeek.bond_score, 66.5));

const nextWeek = await readHistoryWeek('2026-12-07');

check('New calendar week preserves its canonical boundary',
  Boolean(nextWeek) &&
  !nextWeek.mind_has_data &&
  !nextWeek.body_has_data &&
  !nextWeek.bond_has_data);

for (const role of ['anon', 'authenticated']) {
  await as(db, role, A);

  let denied = false;

  try {
    await db.query(`
      select * from public.dad_score_history_view
    `);
  } catch (error) {
    denied = error.code === '42501';
  }

  check(`Calendar history rejects direct ${role} access`,
    denied);
}

await setHistoryToday('2026-11-30');


// V4 report observation regression checks.
await as(db, 'service_role');

check('V4 report cutoff metadata is correct',
  Date.parse(reportV4.snapshot?.cutoffAt) ===
  Date.parse('2026-12-06T18:00:00Z'));

check('V4 report delivery metadata is correct',
  Date.parse(reportV4.snapshot?.deliveryAt) ===
  Date.parse('2026-12-06T18:00:00Z'));

check('V4 report capture metadata is correct',
  Date.parse(reportV4.snapshot?.capturedAt) ===
  Date.parse('2026-12-06T18:00:00Z'));

const delayedReport = (await db.query(`
  select public.build_weekly_report_candidate(
    '${A}', '2026-11-30', '2026-12-06T18:15Z'
  ) as result
`)).rows[0].result;

check('V4 report supports delayed capture',
  delayedReport.state === 'available');

check('V4 delayed capture preserves scheduled delivery',
  Date.parse(delayedReport.snapshot?.deliveryAt) ===
  Date.parse('2026-12-06T18:00:00Z'));

check('V4 delayed capture uses actual observation cutoff',
  Date.parse(delayedReport.snapshot?.cutoffAt) ===
  Date.parse('2026-12-06T18:15:00Z'));

const afterWeekReport = (await db.query(`
  select public.build_weekly_report_candidate(
    '${A}', '2026-11-30', '2026-12-07T01:00Z'
  ) as result
`)).rows[0].result;

check('V4 report cutoff cannot exceed reporting week',
  afterWeekReport.state === 'available' &&
  Date.parse(afterWeekReport.snapshot?.cutoffAt) ===
  Date.parse('2026-12-07T00:00:00Z'));

check('V4 delayed report preserves canonical pillar scores',
  near(afterWeekReport.snapshot?.pillars?.mind?.score?.value, 66.5) &&
  near(afterWeekReport.snapshot?.pillars?.body?.score?.value, 66.5) &&
  near(afterWeekReport.snapshot?.pillars?.bond?.score?.value, 66.5));


// Verify seasonal UK release boundaries.
await as(db, 'service_role');

const seasonalRelease = (await db.query(`
  select
    public.weekly_report_release_at('2026-12-07') as winter,
    public.weekly_report_release_at('2027-06-07') as summer
`)).rows[0];

check('V4 winter release uses GMT',
  Date.parse(seasonalRelease.winter) ===
  Date.parse('2026-12-13T18:00:00Z'));

check('V4 summer release uses BST',
  Date.parse(seasonalRelease.summer) ===
  Date.parse('2027-06-13T17:00:00Z'));

// Verify rejection of future Mind Reset contributions.
await as(db, 'postgres');

await db.exec('begin');

try {
  await resets(A, 1);

  await db.exec(`
    update public.mind_reset_sessions
    set activity_date = '2026-12-06',
        completed_at = '2026-12-06T18:01:00Z'
    where user_id = '${A}'
  `);

  await as(db, 'service_role');

  const futureResetReport = (await db.query(`
    select public.build_weekly_report_candidate(
      '${A}', '2026-11-30', '2026-12-06T18:00Z'
    ) as result
  `)).rows[0].result;

  check('V4 report rejects future Mind Reset completion',
    futureResetReport.state === 'unavailable' &&
    futureResetReport.reason === 'future_contribution',
    JSON.stringify(futureResetReport));

} finally {
  await db.exec('rollback');
}

await as(db, 'postgres');


// Verify report observation across account timezones.
await as(db, 'postgres');

const timezoneCases = [
  {
    zone: 'America/Los_Angeles',
    label: 'western',
    cutoff: '2026-12-06T18:00:00Z',
    weekEnd: '2026-12-07T08:00:00Z',
  },
  {
    zone: 'Australia/Sydney',
    label: 'eastern',
    cutoff: '2026-12-06T13:00:00Z',
    weekEnd: '2026-12-06T13:00:00Z',
  },
];

for (const scenario of timezoneCases) {
  await as(db, 'postgres');
  await db.exec('begin');

  try {
    await db.exec(`
      create or replace function
        public.scoring_timezone_at(uuid,timestamptz)
      returns text language sql stable
      as $$ select '${scenario.zone}'::text $$;

      create or replace function
        public.scoring_week_boundary(uuid,date)
      returns timestamptz language sql stable
      as $$
        select $2::timestamp at time zone '${scenario.zone}'
      $$;

      create or replace function
        public.scoring_date_at(uuid,timestamptz)
      returns date language sql stable
      as $$
        select ($2 at time zone '${scenario.zone}')::date
      $$;
    `);

    await as(db, 'service_role');

    const boundary = (await db.query(`
      select public.scoring_week_boundary(
        '${A}', '2026-12-07'
      ) as week_end
    `)).rows[0];

    check(`V4 ${scenario.label} timezone week boundary`,
      Date.parse(boundary.week_end) ===
      Date.parse(scenario.weekEnd));

    const candidate = (await db.query(`
      select public.build_weekly_report_candidate(
        '${A}', '2026-11-30', '2026-12-06T18:00Z'
      ) as result
    `)).rows[0].result;

    check(`V4 ${scenario.label} timezone report is available`,
      candidate.state === 'available',
      JSON.stringify(candidate));

    check(`V4 ${scenario.label} timezone preserves UK delivery`,
      Date.parse(candidate.snapshot?.deliveryAt) ===
      Date.parse('2026-12-06T18:00:00Z'));

    check(`V4 ${scenario.label} timezone uses correct cutoff`,
      Date.parse(candidate.snapshot?.cutoffAt) ===
      Date.parse(scenario.cutoff));

    check(`V4 ${scenario.label} timezone preserves pillar scores`,
      near(candidate.snapshot?.pillars?.mind?.score?.value, 66.5) &&
      near(candidate.snapshot?.pillars?.body?.score?.value, 66.5) &&
      near(candidate.snapshot?.pillars?.bond?.score?.value, 66.5));

    // Add an account-local Monday check-in.
    await as(db, 'postgres');
    await checkins(A, 1, '2026-12-07');
    await as(db, 'service_role');

    const nextDayCandidate = (await db.query(`
      select public.build_weekly_report_candidate(
        '${A}', '2026-11-30', '2026-12-06T18:00Z'
      ) as result
    `)).rows[0].result;

    check(`V4 ${scenario.label} report excludes next-week check-in`,
      nextDayCandidate.state === 'available' &&
      near(nextDayCandidate.snapshot?.pillars?.mind?.score?.value, 66.5) &&
      near(nextDayCandidate.snapshot?.pillars?.body?.score?.value, 66.5) &&
      near(nextDayCandidate.snapshot?.pillars?.bond?.score?.value, 66.5),
      JSON.stringify(nextDayCandidate));

  } finally {
    await db.exec('rollback');
  }
}

await as(db, 'postgres');

await db.close();
done();
