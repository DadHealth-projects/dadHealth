import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// In-memory Postgres only. Load the actual score functions, including the
// non-manual and Mind helpers that the V4-only fixture stubs out.
const db = new PGlite();
const read = name => readFileSync(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8');
const calendar = read('20261111120000_mind_participation_and_scoring_calendar');
const v4 = read('20261205100000_daily_health_scoring_v4');
function definition(sql, name) {
  const start = sql.indexOf('function public.' + name + '(');
  assert.ok(start >= 0, name);
  const body = sql.slice(start).match(/^[\s\S]*?\bas\s+(\$\w*\$)[\s\S]*?\1;/i);
  assert.ok(body, name);
  return 'create ' + body[0];
}

before(async () => {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql as $$select null::uuid$$;
    create function auth.role() returns text language sql as $$select 'service_role'::text$$;
    set timezone = 'UTC';
    create table user_profile(user_id uuid primary key, timezone text);
    create table scoring_timezone_history(user_id uuid, effective_at timestamptz, effective_week_start date, timezone text);
    create table mind_score_model_config(model_version text, effective_week_start date);
    insert into mind_score_model_config values ('mind_70_30_v2','2026-11-23');
    create table activity_logs(user_id uuid, activity_date date, pillar text, activity_type text,
      duration_minutes integer, intensity text, category text, logged_at timestamptz default now(),
      id uuid default gen_random_uuid(), client_request_id uuid default gen_random_uuid(), unique(user_id,client_request_id));
    create table mood_logs(user_id uuid, date date, mood_value int, energy_level int,
      connection_level int, stress_level int, mood_scale_version int, unique(user_id,date));
    create table sleep_logs(user_id uuid, date date, hours numeric, unique(user_id,date));
    create table body_metrics(user_id uuid, recorded_at timestamptz, metric_type text, value numeric,
      source text, unique(user_id,metric_type,recorded_at));
    create table workout_sessions(user_id uuid, performed_at timestamptz, duration_minutes int);
    create table mind_reset_sessions(user_id uuid, activity_date date);
    create table journal_entries(user_id uuid, created_at timestamptz, scoring_date date);
    create table bond_logs(user_id uuid, created_at timestamptz, quality int);
    create table co_parenting_schedules(user_id uuid, custody_dates date[]);
    create table present_dad_sessions(user_id uuid, completed_at timestamptz, status text);
  `);
  for (const name of ['scoring_timezone_at', 'scoring_week_boundary', 'scoring_date_at',
    'scoring_display_boundary', 'calculate_mind_activity_points_v2']) await db.exec(definition(calendar, name));
  await db.exec(definition(read('20260928140000_manual_activity_logging'), 'calculate_manual_activity_period'));
  await db.exec(read('20261126100000_m3_body_missing_data_points'));
  await db.exec(definition(read('20261130120000_rolling_dad_score'), 'calculate_dad_score_rolling'));
  await db.exec(definition(read('20261204100000_final_health_integration'), 'calculate_daily_body_movement'));
  for (const name of ['calculate_daily_sleep_points', 'calculate_dad_score_period_v4', 'calculate_dad_score_rolling_v4']) {
    await db.exec(definition(v4, name));
  }
  await db.exec(definition(read('20261130140000_weekly_report_release_1800'), 'weekly_report_release_at'));
  await db.exec('grant select, insert on all tables in schema public to service_role');
  await db.exec(read('20261225100000_inactive_daily_scoring_v5'));
  await db.exec('set role service_role');
});
after(() => db.close());

const end = '2026-12-14';
let seq = 0;
const owner = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12,'0');
async function seed(id, { checks = 0, energy = true, connection = true, sessions = 0, duration = 30,
  steps, minutes, sleep, healthDays = 7, journals = 0, resets = 0, present = 0,
  manualDays = 0, manualMinutes = 30, intensity = 'light', support = 0, remote = 0,
  sameDay = false, bond = 0, mini = 0, quality = 0 }) {
  await db.query("insert into scoring_timezone_history values ($1,'2026-01-05','2026-01-05','Europe/London')", [id]);
  const day = sameDay ? "date '2026-12-07'" : "date '2026-12-07' + i";
  async function add(table, count, values) {
    if (count) await db.query(`insert into ${table} select $1::uuid, ${table === 'mood_logs' ? "date '2026-12-07' + i" : day}, ${values}
      from generate_series(0, $2::int - 1) i`, [id, count]);
  }
  await add('mood_logs', checks, `2, ${energy ? 3 : 'null'}, ${connection ? 3 : 'null'}, null, 2`);
  await add('workout_sessions', sessions, duration);
  if (steps != null) await add('body_metrics', healthDays, `'steps', ${steps}, 'apple_health'`);
  if (minutes != null) await add('body_metrics', healthDays, `'active_mins', ${minutes}, 'apple_health'`);
  if (sleep != null) await add('sleep_logs', healthDays, sleep);
  await add('journal_entries', journals, day);
  if (resets) await db.query(`insert into mind_reset_sessions select $1, ${day} from generate_series(0,$2::int - 1) i`,[id,resets]);
  await add('present_dad_sessions', present, "'completed'");
  await add('bond_logs', quality, '4');
  const logs = 'activity_logs(user_id,activity_date,pillar,activity_type,duration_minutes,intensity,category)';
  await add(logs, manualDays, `'body','${intensity === 'hard' ? 'gym' : 'walking'}',${manualMinutes},'${intensity}',null`);
  await add(logs, support, "'mind','therapy',45,null,'professional_support'");
  await add(logs, remote, "'bond','phone_call',20,null,'remote'");
  await add(logs, bond, "'bond','walk',30,null,'active'");
  await add(logs, mini, "'bond','mini_partners',30,null,'active'");
}

async function score(id, version, until = end) {
  const fn = 'calculate_dad_score_rolling' + (version === 3 ? '' : '_v' + version);
  const total = version === 5 ? 'total_score' :
    'case when mind_has_data or body_has_data or bond_has_data then round((mind_score+body_score+bond_score)/3.0) end';
  const { rows: [r] } = await db.query(`select *, ${total} as overall from public.${fn}($1,$2)`,[id,until]);
  const raw = ['mind','body','bond'].map(k => r[k+'_has_data'] ? Number(r[k+'_score']) : null);
  if (version === 5) {
    assert.equal(r.score_model_version,'daily_health_70_30_95_v5');
    for (const k of ['mind','body','bond']) assert.equal(r[k+'_score'] !== null, r[k+'_has_data']);
    assert.ok(raw.every(v => v === null || (v >= 0 && v <= 95)));
    if (raw.includes(null)) {
      assert.equal(r.overall,null);
      assert.equal(r.weakest_pillar,null);
    } else {
      assert.equal(Number(r.overall),Math.round(raw.reduce((a,b)=>a+b)/3));
      assert.equal(r.weakest_pillar,['mind','body','bond'][raw.indexOf(Math.min(...raw))]);
    }
  }
  const display = [...raw.map(v => v === null ? '-' : Math.round(v)), r.overall ?? '-'].join('/');
  return {raw,display};
}

const week = { checks:7 };
const gym = { ...week, manualDays:1, manualMinutes:60, intensity:'hard' };
const healthy = { ...week, steps:10000, sleep:8 };
const scenarios = [
  ['empty', {},
    '-/-/-/- -/-/-/- -/-/-/-'],
  ['zero', { steps:0, healthDays:1 },
    '-/0/-/0 -/0/-/0 -/0/-/-'],
  ['day one', { checks:1 },
    '10/10/10/10 10/10/10/10 10/10/10/10'],
  ['check-ins', week,
    '70/70/70/70 67/67/67/67 67/67/67/67'],
  ['gym once', { ...week, sessions:1 },
    '70/72/70/71 67/69/67/67 67/69/67/67'],
  ['gym overlap', { ...gym, sessions:1, duration:60, steps:10000, minutes:60, sleep:8, healthDays:1 },
    '70/100/70/80 67/71/67/68 67/71/67/68'],
  ['seven journals', { ...week, journals:7 },
    '100/70/100/90 95/67/95/86 81/67/67/71'],
  ['seven journals one day', { ...week, journals:7, sameDay:true },
    '74/70/100/81 71/67/95/77 69/67/67/67'],
  ['seven sessions one day', { ...week, present:7, sameDay:true },
    '70/70/100/80 67/67/95/76 67/67/71/68'],
  ['professional support', { ...week, support:4 },
    '100/70/70/80 95/67/67/76 83/67/67/72'],
  ['remote', { ...week, remote:7 },
    '70/70/100/80 67/67/95/76 67/67/95/76'],
  ['manual walks', { ...week, manualDays:7 },
    '70/100/70/80 67/81/67/71 67/81/67/71'],
  ['wearable minutes', { ...week, minutes:30 },
    '70/73/70/71 67/81/67/71 67/81/67/71'],
  ['same movement three sources', { ...week, minutes:30, manualDays:7, sessions:7 },
    '70/100/70/80 67/81/67/71 67/81/67/71'],
  ['typical', { checks:4, sessions:1, resets:1, remote:2 },
    '44/42/49/45 42/40/46/43 42/40/46/43'],
  ['moderate', { checks:5, steps:6000, sleep:7, sessions:2, resets:3, bond:3 },
    '63/66/69/66 60/70/66/65 60/70/60/63'],
  ['consistent', { ...week, manualDays:5, sleep:7, resets:5, remote:5 },
    '91/99/91/94 87/89/87/88 87/89/87/88'],
  ['exceptional', { ...healthy, resets:7, remote:7 },
    '100/85/100/95 95/95/95/95 95/95/95/95'],
  ['maximum', { ...healthy, minutes:90, steps:20000, sleep:9, sessions:7, duration:60,
    manualDays:7, journals:7, support:7, resets:7, present:7, remote:7, quality:7 },
    '100/100/100/100 95/95/95/95 95/95/95/95'],
  ['missing Mind', { sessions:1, bond:1 },
    '-/2/6/3 -/2/6/3 -/2/4/-'],
  ['missing Body', { ...week, energy:false },
    '70/-/70/47 67/-/67/44 67/-/67/-'],
  ['missing Bond', { ...week, connection:false },
    '70/70/-/47 67/67/-/44 67/67/-/-'],
  ['six full days', { ...healthy, healthDays:6, resets:6, present:6 },
    '96/85/97/93 91/91/92/91 91/91/91/91'],
  ['rounds down', { ...healthy, sleep:7.71 },
    '70/85/70/75 67/94/67/76 67/94/67/76'],
  ['rounds up', { ...healthy, sleep:7.72 },
    '70/85/70/75 67/95/67/76 67/95/67/76'],
];

for (const [name, data, expected] of scenarios) {
  test(name + ' | V3 V4 V5 (Mind/Body/Bond/overall)', async t => {
    const id = owner();
    await seed(id, data);
    const scores = [];
    for (const version of [3,4,5]) scores.push((await score(id,version)).display);
    t.diagnostic(scores.join(' '));
    assert.equal(scores.join(' '), expected);
  });
}

test('V5 takes the highest Mind credit per day across sources', async () => {
  const id = owner();

  await seed(id, { checks: 7, journals: 7 });

  const before = await score(id, 5);
  assert.equal(before.display, '81/67/67/71');

  await db.query(
    "insert into activity_logs(user_id,activity_date,pillar,activity_type,duration_minutes,category) select $1::uuid,date '2026-12-07'+i,'mind','walking',15,'nature_recovery' from generate_series(0,6) i",
    [id]
  );

  assert.deepEqual(await score(id, 5), before);

  await db.query(
    "insert into mind_reset_sessions values ($1,'2026-12-07')",
    [id]
  );

  assert.equal((await score(id, 5)).display, '83/67/67/72');
});

test('journal sensitivity with seven check-ins and no other activities', async () => {
  const id = owner();
  await seed(id,{checks:7,journals:7});
  assert.equal((await score(id,5)).display,'81/67/67/71');
  // Alternate weighting lives only in this in-memory transaction.
  const source = read('20261225100000_inactive_daily_scoring_v5');
  const anchor = 'then 2 else 0 end)) as mind_activity';
  assert.equal(source.split(anchor).length,2);
  await db.exec('begin; reset role');
  try {
    await db.exec(definition(source,'calculate_dad_score_rolling_v5')
      .replace('create function','create or replace function')
      .replace(anchor,'then 4 else 0 end)) as mind_activity'));
    assert.equal((await score(id,5)).display,'95/67/67/76');
  } finally {
    await db.exec('rollback');
  }
  assert.equal((await score(id,5)).display,'81/67/67/71');
});

test('candidate is service-only and cannot replace a live view or selector', async () => {
  const { rows } = await db.query(`
    select rolname, has_function_privilege(rolname, 'calculate_dad_score_rolling_v5(uuid,date)', 'execute') as allowed
    from pg_roles where rolname in ('anon','authenticated','service_role') order by rolname`);
  assert.deepEqual(rows.map(r=>r.allowed),[false,false,true]);
  await assert.rejects(db.query("select * from calculate_dad_score_rolling_v5(null, current_date)"), /Invalid scoring period/);
  assert.doesNotMatch(read('20261225100000_inactive_daily_scoring_v5'),
    /create or replace|alter table|insert into|update public|create view|create trigger/i);
});

test('separate sessions combine, overlapping imports cannot stack, accounts stay isolated', async () => {
  const id = owner();
  await seed(id,{manualDays:1,manualMinutes:15});
  const partial = (await score(id,5)).raw[1];
  await db.query("insert into activity_logs(user_id,activity_date,pillar,activity_type,duration_minutes,intensity) values ($1,'2026-12-07','body','yoga',15,'light')",[id]);
  const full = (await score(id,5)).raw[1];
  assert.ok(Math.abs(full - 2*partial) < 1e-8);
  await db.query("insert into body_metrics values ($1,'2026-12-07','active_mins',30,'apple_health')",[id]);
  assert.equal((await score(id,5)).raw[1], full);
  assert.equal((await score(owner(),5)).display,'-/-/-/-');
  assert.equal((await score(id,5,'2026-12-15')).display,'-/-/-/-');
});

test('contact counts once per day, including remote, Mini Partners and quality logs', async () => {
  for (const activity of [{present:1}, {quality:1}, {remote:1}, {mini:1}, {present:1, remote:1, quality:1}]) {
    const id = owner();
    await seed(id,activity);
    const [mind,body,bond] = (await score(id,5)).raw;
    assert.equal(mind,null);
    assert.equal(body !== null, Boolean(activity.mini));
    assert.ok(Math.abs(bond - 30*4/28*0.95) < 1e-8);
  }
});

test('nonqualifying logs, cancelled sessions and invalid sleep do not imply participation', async () => {
  const id = owner();
  await seed(id,{sleep:25});
  await db.query("insert into present_dad_sessions values ($1,'2026-12-09','cancelled')",[id]);
  await db.query("insert into activity_logs(user_id,activity_date,pillar,activity_type,duration_minutes,category) values ($1,'2026-12-09','bond','phone_call',10,'remote')",[id]);
  assert.equal((await score(id,5)).display,'-/-/-/-');
});

test('Sunday 18:00 London release and seven local days survive both DST changes', async () => {
  const id = owner();
  await seed(id,{});
  for (const [monday, hours, utcHour] of [['2027-03-22',167,17], ['2027-10-25',169,18]]) {
    const { rows:[row] } = await db.query(`
      select extract(epoch from (scoring_display_boundary($1,$2::date+7)-scoring_display_boundary($1,$2::date)))/3600 as hours,
        extract(hour from weekly_report_release_at($2::date) at time zone 'UTC') as utc_hour`,[id,monday]);
    assert.equal(Number(row.hours),hours);
    assert.equal(Number(row.utc_hour),utcHour);
    await db.query(`insert into present_dad_sessions
      select $1,scoring_display_boundary($1,$2::date+7)+offset_time,'completed'
      from (values (interval '-1 second'), (interval '0 seconds')) x(offset_time)`,[id,monday]);
    const { rows:[r] } = await db.query('select bond_score from calculate_dad_score_rolling_v5($1,$2::date+7)',[id,monday]);
    assert.ok(Math.abs(Number(r.bond_score)-30*4/28*0.95) < 1e-8);
  }
});
