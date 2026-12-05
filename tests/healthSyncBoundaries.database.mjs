// Opt-in isolated proof of migration 20261126121000 (health sync boundaries) on in-process
// PostgreSQL (PGlite), on top of migration 06 (20261125140000, identical to production, comment-
// insensitive fingerprint checked 27 Nov 2026) and the live RLS shape of body_metrics, sleep_logs
// and user_integrations. Never connects to any server.
//   npm i --no-save @electric-sql/pglite@0.2 && node --test tests/healthSyncBoundaries.database.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let PGlite = null;
try { ({ PGlite } = await import('@electric-sql/pglite')); } catch { /* opt-in */ }
const skip = !PGlite && 'PGlite not installed (opt-in)';
const read = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const M06 = read('20261125140000_m3_health_sleep_corrections.sql');
const M121 = read('20261126121000_health_sync_boundaries.sql');

const FINAL_HEALTH = read(
  '20261204100000_final_health_integration.sql'
);

function healthSection(number) {
  const sections = FINAL_HEALTH.split(
    /^-- [1-4]\. .+$/m
  );

  if (sections.length !== 5 || number < 1 || number > 4) {
    throw new Error('Unexpected consolidated migration structure');
  }

  return sections[number]
    .replace(/^commit;\s*$/m, '')
    .trim();
}

const A = '00000000-0000-4000-8000-00000000000a', B = '00000000-0000-4000-8000-00000000000b';
const LA = '10000000-0000-4000-8000-00000000000a', LB = '10000000-0000-4000-8000-00000000000b';

async function fresh(apply121 = true) {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
    grant usage on schema auth to anon, authenticated, service_role; grant execute on all functions in schema auth to anon, authenticated, service_role;
    grant usage on schema public to anon, authenticated, service_role;
    create table public.account_deletion_tombstones(user_id uuid primary key);
    create function public.privacy_current_account_available() returns boolean language sql stable security definer set search_path=pg_catalog,public
      as $$ select auth.uid() is not null and not exists (select 1 from public.account_deletion_tombstones where user_id = auth.uid()) $$;
    grant execute on function public.privacy_current_account_available() to authenticated, service_role;
    create table public.user_integrations(id uuid primary key, user_id uuid not null, provider text not null, last_sync_at timestamptz, unique(user_id, provider));
    create table public.body_metrics(user_id uuid not null, metric_type text not null, value numeric, recorded_at timestamptz not null, source text,
      unique(user_id, metric_type, recorded_at));
    create table public.sleep_logs(user_id uuid not null, date date not null, hours numeric, source text, unique(user_id, date));

    create function public.guard_account_privacy_write()
    returns trigger
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    as $guard$
    declare owner_id uuid; old_owner uuid;
    begin
      owner_id := nullif(to_jsonb(new)->>tg_argv[0],'')::uuid;

      if tg_op = 'UPDATE' then
        old_owner := nullif(to_jsonb(old)->>tg_argv[0],'')::uuid;
      end if;

      if owner_id is null and tg_table_name = 'posts' then
        owner_id := auth.uid();
      end if;

      if owner_id is not null then
        perform pg_advisory_xact_lock_shared(
          hashtextextended(
            'account-privacy:' || owner_id::text, 0
          )
        );

        if exists (
          select 1 from public.account_deletion_tombstones
          where user_id = owner_id
        ) then
          raise exception 'Account unavailable'
            using errcode = '42501';
        end if;
      end if;

      if old_owner is not null
        and old_owner is distinct from owner_id
        and coalesce(auth.role(),'') <> 'service_role'
        and exists (
          select 1 from public.account_deletion_tombstones
          where user_id = old_owner
        )
      then
        raise exception 'Account unavailable'
          using errcode = '42501';
      end if;

      return new;
    end;
    $guard$;

    create trigger account_privacy_write
    before insert or update on public.sleep_logs
    for each row
    execute function public.guard_account_privacy_write('user_id');

    -- Live RLS: own-row CRUD plus the restrictive deleted-session guard; table grants to authenticated.
    do $$ declare t text; begin foreach t in array array['user_integrations','body_metrics','sleep_logs'] loop
      execute format('alter table public.%I enable row level security', t);
      execute format('create policy own on public.%I for all using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
      execute format('create policy privacy_deleted_session on public.%I as restrictive for all to authenticated using (public.privacy_current_account_available()) with check (public.privacy_current_account_available())', t);
      execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    end loop; end $$;
    insert into auth.users values ('${A}'), ('${B}');
    insert into public.user_integrations values ('${LA}', '${A}', 'apple_health', null), ('${LB}', '${B}', 'health_connect', null);
    ${M06}
    grant execute on function public.upsert_apple_health_daily_data(jsonb, jsonb), public.upsert_health_connect_daily_data(jsonb, jsonb) to anon, authenticated, service_role;
    ${apply121 ? M121 : ''}`);
  return db;
}
async function as(db, sub) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${sub ?? ''}', false), set_config('request.jwt.claim.role', '${sub ? 'authenticated' : 'anon'}', false);`);
  await db.exec(`set role ${sub ? 'authenticated' : 'anon'}`);
}
const metrics = (day, steps) => JSON.stringify([{ metric_type: 'steps', value: steps, recorded_at: `${day}T12:00:00Z` }]);
const sleep = (day, hours) => JSON.stringify([{ date: day, hours }]);
async function table(db) {
  await db.exec('reset role');
  const m = (await db.query('select user_id::text u, metric_type, value::text v, source from public.body_metrics order by 1,2,recorded_at')).rows;
  const s = (await db.query('select user_id::text u, date::text d, hours::text h, source from public.sleep_logs order by 1,2')).rows;
  const i = (await db.query('select user_id::text u, last_sync_at is not null synced from public.user_integrations order by 1')).rows;
  return { m, s, i };
}

test('health sync boundaries: owner-bound, manual-safe, same-provider clearing, completeness, old builds, deletion', { skip }, async () => {
  const db = await fresh();
  // Manual records the import must never overwrite.
  await db.exec(`insert into public.body_metrics values ('${A}', 'steps', 999, '2026-11-20T08:00:00Z', 'manual');
    insert into public.sleep_logs values ('${A}', '2026-11-21', 6, 'manual'), ('${A}', '2026-11-22', 7.5, 'apple_health')`);
  await as(db, A);
  const r = (await db.query(`select public.sync_native_health_daily_data('apple_health', '${LA}', $1, $2, false) v`,
    [JSON.stringify([...JSON.parse(metrics('2026-11-20', 5000)), ...JSON.parse(metrics('2026-11-23', 8000))]),
     JSON.stringify([{ date: '2026-11-21', hours: 8 }, { date: '2026-11-22', hours: 0 }, { date: '2026-11-23', hours: 7 }])])).rows[0].v;
  assert.equal(r.metrics_written, 1, 'manual day protected'); assert.equal(r.sleep_written, 1); assert.equal(r.sleep_cleared, 1);
  assert.equal(r.synced_at, null, 'partial read: no completeness stamp');
  let t = await table(db);
  assert.deepEqual(t.s.map(x => [x.d, x.h, x.source]), [['2026-11-21', '6', 'manual'], ['2026-11-23', '7', 'apple_health']]);
  assert.equal(t.m.find(x => x.v === '999').source, 'manual');
  assert.equal(t.i.find(x => x.u === A).synced, false);
  await as(db, A);
  const full = (await db.query(`select public.sync_native_health_daily_data('apple_health', '${LA}', '[]', '[]', true) v`)).rows[0].v;
  assert.ok(full.synced_at, 'complete read stamps the connection');

  // Another member's connection, the wrong provider, or no session: rejected.
  await assert.rejects(db.query(`select public.sync_native_health_daily_data('health_connect', '${LB}', '[]', '[]', true)`), /integration_not_connected/);
  await assert.rejects(db.query(`select public.sync_native_health_daily_data('health_connect', '${LA}', '[]', '[]', true)`), /integration_not_connected/);
  // Under the member's own RLS, another member's connection is invisible: rejected without revealing it.
  await assert.rejects(db.query(`select public.write_health_daily_totals('${LB}', '[]', '[]', true)`), /integration_not_connected|Not authorised/);
  await as(db, null);
  await assert.rejects(db.query(`select public.sync_native_health_daily_data('apple_health', '${LA}', '[]', '[]', true)`), /permission denied/);
  await assert.rejects(db.query(`select public.write_health_daily_totals('${LA}', '[]', '[]', true)`), /permission denied/);
  await assert.rejects(db.query(`select public.upsert_apple_health_daily_data('[]', '[]')`), /permission denied/, 'anonymous execute removed');

  // Validation: Apple/Health Connect cannot send resting heart rate; impossible values rejected.
  await as(db, A);
  for (const [m, s] of [[`[{"metric_type":"resting_hr","value":60,"recorded_at":"2026-11-23T00:00:00Z"}]`, '[]'],
    [`[{"metric_type":"steps","value":-1,"recorded_at":"2026-11-23T00:00:00Z"}]`, '[]'], ['[]', `[{"date":"2026-11-23","hours":25}]`],
    ['[]', `[{"date":"2026-11-23","hours":"NaN"}]`], ['{}', '[]']]) {
    await assert.rejects(db.query(`select public.sync_native_health_daily_data('apple_health', '${LA}', $1, $2, false)`, [m, s]), /Invalid health totals/);
  }

  // Old builds: the legacy function still works for the owner (now with the same guards), and
  // still rejects without a live connection.
  const legacy = (await db.query(`select public.upsert_apple_health_daily_data($1, $2) v`, [metrics('2026-11-24', 4000), sleep('2026-11-24', 6.5)])).rows[0].v;
  assert.equal(legacy.metrics_written, 1); assert.equal(legacy.sleep_written, 1);
  await as(db, B);
  await assert.rejects(db.query(`select public.upsert_apple_health_daily_data('[]', '[]')`), /integration_not_connected/, 'B has no Apple connection');

  // Deleted account (tombstoned): uploads rejected even with a live connection row.
  await db.exec(`reset role; insert into public.account_deletion_tombstones values ('${A}')`);
  await as(db, A);
  await assert.rejects(db.query(`select public.sync_native_health_daily_data('apple_health', '${LA}', '[]', '[]', true)`), /integration_not_connected|Account unavailable/);
  await db.close();
});

test('same upload gives the same stored rows as migration 06 for an old build', { skip }, async () => {
  const run = async apply => {
    const db = await fresh(apply);
    await db.exec(`insert into public.sleep_logs values ('${A}', '2026-11-21', 6, 'manual'), ('${A}', '2026-11-22', 7.5, 'apple_health'), ('${A}', '2026-11-25', 7, 'health_connect')`);
    await as(db, A);
    await db.query('select public.upsert_apple_health_daily_data($1, $2)', [metrics('2026-11-23', 8000),
      JSON.stringify([{ date: '2026-11-21', hours: 8 }, { date: '2026-11-22', hours: 0 }, { date: '2026-11-25', hours: 0 }, { date: '2026-11-23', hours: 7 }])]);
    const t = await table(db); await db.close(); return { m: t.m, s: t.s };
  };
  assert.deepEqual(await run(true), await run(false));
});


test('manual sleep corrections: precedence, stale replay and ownership', { skip }, async () => {
  const db = await fresh();

  try {
    await db.exec(`
      alter table public.sleep_logs
        add column created_at timestamptz default now(),
        add column quality integer;

      insert into public.sleep_logs
        (user_id, date, hours, source, quality)
      values
        ('${A}', '2026-11-23', 7, 'apple_health', 4),
        ('${B}', '2026-11-23', 6, 'health_connect', null);
    `);

    await db.exec(healthSection(1));

    const save = async (hours, timestamp, owner = A) =>
      (await db.query(
        'select public.save_manual_sleep($1::uuid, $2::date, $3::numeric, $4::timestamptz) as written',
        [owner, '2026-11-23', hours, timestamp]
      )).rows[0].written;

    const older = '2026-11-23T08:00:00Z';
    const newer = '2026-11-23T09:00:00Z';

    await as(db, A);

    assert.equal(await save(8, older), true);
    assert.equal(await save(6.5, newer), true);
    assert.equal(await save(9, older), false);
    assert.equal(await save(6.5, newer), false);

    await db.query(
      `select public.sync_native_health_daily_data(
        'apple_health', '${LA}', '[]', $1, false
      )`,
      [sleep('2026-11-23', 10)]
    );

    await db.query(
      `select public.sync_native_health_daily_data(
        'apple_health', '${LA}', '[]', $1, false
      )`,
      [sleep('2026-11-23', 0)]
    );

    const rows = (await db.query(`
      select hours::text, source, quality
      from public.sleep_logs
      where date = '2026-11-23'
    `)).rows;

    assert.deepEqual(rows, [
      { hours: '6.5', source: 'manual', quality: 4 }
    ]);

    assert.equal(
      await save(0, '2026-11-23T10:00:00Z'),
      true
    );

    for (const hours of [-1, 13, 'NaN', 'Infinity']) {
      await assert.rejects(
        save(hours, newer),
        /Invalid manual sleep entry/
      );
    }

    await assert.rejects(
      save(8, 'infinity'),
      /Invalid manual sleep entry/
    );

    await assert.rejects(
      save(8, '2099-01-01T00:00:00Z'),
      /Invalid manual sleep entry/
    );

    await as(db, B);
    await assert.rejects(
      save(8, newer, A),
      /Not authorised/
    );
    assert.equal(await save(8, newer, B), true);

    const own = (await db.query(`
      select hours::text, source
      from public.sleep_logs
      where date = '2026-11-23'
    `)).rows;

    assert.deepEqual(own, [
      { hours: '8', source: 'manual' }
    ]);

    await as(db, null);
    await assert.rejects(
      save(8, newer),
      /permission denied/
    );

    await db.exec(`
      reset role;
      insert into public.account_deletion_tombstones
      values ('${A}');
    `);

    await as(db, A);

    await assert.rejects(
      save(8, '2026-11-23T11:00:00Z'),
      /row-level security|Account unavailable/
    );

    await db.exec('reset role');

    const final = (await db.query(`
      select user_id::text, hours::text, source
      from public.sleep_logs
      where date = '2026-11-23'
      order by user_id
    `)).rows;

    assert.deepEqual(final, [
      { user_id: A, hours: '0', source: 'manual' },
      { user_id: B, hours: '8', source: 'manual' }
    ]);

  } finally {
    await db.close();
  }
});


test('manual sleep legacy direct writes preserve protected corrections', { skip }, async () => {
  const db = await fresh();

  try {
    await db.exec(`
      alter table public.sleep_logs
        add column created_at timestamptz default now(),
        add column quality integer;

      insert into public.sleep_logs
        (user_id, date, hours, source, created_at)
      values
        ('${A}', '2026-11-23', 6, 'manual',
         '2026-11-23T07:00:00Z');
    `);

    await db.exec(
      healthSection(1)
    );

    await as(db, A);

    // Older builds can still edit unprotected records.
    await db.query(`
      update public.sleep_logs
      set hours = 7
      where user_id = '${A}'
        and date = '2026-11-23'
        and source = 'manual'
    `);

    const getHours = async () =>
      (await db.query(`
        select hours::text as hours
        from public.sleep_logs
        where user_id = '${A}'
          and date = '2026-11-23'
      `)).rows[0].hours;

    assert.equal(await getHours(), '7');

    // A new app correction protects the record.
    const corrected = await db.query(`
      select public.save_manual_sleep(
        '${A}',
        '2026-11-23',
        8,
        '2026-11-23T09:00:00Z'
      ) as written
    `);

    assert.equal(corrected.rows[0].written, true);

    // Legacy writes cannot overwrite the correction.
    await assert.rejects(
      db.query(`
        update public.sleep_logs
        set hours = 5
        where user_id = '${A}'
          and date = '2026-11-23'
          and source = 'manual'
      `),
      /Newer manual sleep correction required/
    );

    // The protection timestamp cannot be cleared.
    await assert.rejects(
      db.query(`
        update public.sleep_logs
        set manual_recorded_at = null
        where user_id = '${A}'
          and date = '2026-11-23'
      `),
      /Newer manual sleep correction required/
    );

    // Protected records cannot be converted to imports.
    await assert.rejects(
      db.query(`
        update public.sleep_logs
        set source = 'apple_health'
        where user_id = '${A}'
          and date = '2026-11-23'
      `),
      /Newer manual sleep correction required/
    );

    assert.equal(await getHours(), '8');

    // A newer valid correction remains possible.
    const newer = await db.query(`
      select public.save_manual_sleep(
        '${A}',
        '2026-11-23',
        7.5,
        '2026-11-23T10:00:00Z'
      ) as written
    `);

    assert.equal(newer.rows[0].written, true);
    assert.equal(await getHours(), '7.5');

  } finally {
    await db.close();
  }
});

test('manual steps corrections: precedence and ownership', async () => {
  const db = await fresh();

  try {
    await db.exec(`
      alter table public.body_metrics
        add column if not exists created_at timestamptz default now();

      create or replace function public.scoring_current_date(uuid)
      returns date
      language sql
      stable
      as $$ select date '2026-12-04' $$;
    `);

    await db.exec(healthSection(2));

    await db.query(`
      insert into public.body_metrics
        (user_id, metric_type, value, recorded_at, source)
      values ($1, 'steps', 8000, '2026-12-04T00:00:00Z', 'apple_health')
    `, [A]);

    await as(db, A);

    const save = async (
      steps,
      timestamp,
      owner = A,
      date = '2026-12-04'
    ) => {
      const result = await db.query(`
        select public.save_manual_steps(
          $1::uuid,
          $2::date,
          $3::integer,
          $4::timestamptz
        ) as saved
      `, [owner, date, steps, timestamp]);

      return result.rows[0].saved;
    };

    const older = '2026-12-04T08:00:00Z';
    const newer = '2026-12-04T09:00:00Z';
    const latest = '2026-12-04T10:00:00Z';

    assert.equal(await save(9000, older), true);
    assert.equal(await save(7500, newer), true);
    assert.equal(await save(9000, older), false);
    assert.equal(await save(9500, newer), false);

    const current = await db.query(`
      select value, source
      from public.body_metrics
      where user_id = $1
        and metric_type = 'steps'
    `, [A]);

    assert.equal(current.rows.length, 1);
    assert.equal(Number(current.rows[0].value), 7500);
    assert.equal(current.rows[0].source, 'manual');

    await assert.rejects(
      save(-1, latest),
      /Invalid manual steps entry/
    );

    await assert.rejects(
      save(100001, latest),
      /Invalid manual steps entry/
    );

    await assert.rejects(
      save(5000, latest, A, '2026-12-05'),
      /Invalid manual steps entry/
    );

    await assert.rejects(
      save(5000, latest, A, '2026-11-26'),
      /Invalid manual steps entry/
    );

    await assert.rejects(
      save(5000, 'infinity'),
      /Invalid manual steps entry/
    );

    await assert.rejects(
      save(5000, latest, B),
      /Not authorised/
    );

    await assert.rejects(
      db.query(`
        update public.body_metrics
        set value = 100
        where user_id = $1
          and metric_type = 'steps'
      `, [A]),
      /Newer manual steps correction required/
    );

    await assert.rejects(
      db.query(`
        insert into public.body_metrics
          (user_id, metric_type, value, recorded_at, source)
        values
          ($1, 'steps', 1000, '2026-12-04T12:00:00Z', 'manual')
      `, [A]),
      /Steps require a daily timestamp/
    );


    // Manual steps import protection.
    for (const importedSteps of [8500, 0, 12000]) {
      await db.query(`
        select public.upsert_apple_health_daily_data(
          $1::jsonb,
          $2::jsonb
        )
      `, [
        JSON.stringify([{
          metric_type: 'steps',
          value: importedSteps,
          recorded_at: '2026-12-04T00:00:00Z'
        }]),
        JSON.stringify([])
      ]);

      const preserved = await db.query(`
        select value, source
        from public.body_metrics
        where user_id = $1
          and metric_type = 'steps'
      `, [A]);

      assert.equal(preserved.rows.length, 1);
      assert.equal(Number(preserved.rows[0].value), 7500);
      assert.equal(preserved.rows[0].source, 'manual');
    }

    assert.equal(await save(0, latest), true);

    const final = await db.query(`
      select value, source
      from public.body_metrics
      where user_id = $1
        and metric_type = 'steps'
    `, [A]);

    assert.equal(final.rows.length, 1);
    assert.equal(Number(final.rows[0].value), 0);
    assert.equal(final.rows[0].source, 'manual');
  } finally {
    await db.close();
  }
});

test('repeated native step imports replace daily totals', async () => {
  const db = await fresh();

  try {
    await as(db, A);

    const upload = async (steps) => {
      await db.query(`
        select public.upsert_apple_health_daily_data(
          $1::jsonb,
          $2::jsonb
        )
      `, [
        JSON.stringify([{
          metric_type: 'steps',
          value: steps,
          recorded_at: '2026-12-04T00:00:00Z'
        }]),
        JSON.stringify([])
      ]);

      const result = await db.query(`
        select value, source
        from public.body_metrics
        where user_id = $1
          and metric_type = 'steps'
          and recorded_at = '2026-12-04T00:00:00Z'
      `, [A]);

      assert.equal(result.rows.length, 1);
      assert.equal(Number(result.rows[0].value), steps);
      assert.equal(result.rows[0].source, 'apple_health');
    };

    await upload(8000);
    await upload(8000);
    await upload(8500);
    await upload(6500);
    await upload(0);
    await upload(7000);
  } finally {
    await db.close();
  }
});


test('consolidated health migration and provider-safe corrections', { skip }, async () => {
  const db = await fresh();

  try {
    const HC = '10000000-0000-4000-8000-00000000000c';

    await db.exec(`
      alter table public.sleep_logs
        add column created_at timestamptz default now(),
        add column quality integer;

      alter table public.body_metrics
        add column created_at timestamptz default now();

      create table public.activity_logs (
        user_id uuid not null,
        pillar text not null,
        activity_type text not null,
        activity_date date not null,
        duration_minutes integer
      );

      create table public.workout_sessions (
        user_id uuid not null,
        duration_minutes integer,
        performed_at timestamptz not null
      );

      create function public.scoring_current_date(uuid)
      returns date language sql stable
      as $$ select date '2026-12-04' $$;

      create function public.scoring_date_at(uuid, timestamptz)
      returns date language sql stable
      as $$ select ($2 at time zone 'Europe/London')::date $$;

      insert into public.user_integrations
      values ('${HC}', '${A}', 'health_connect', null);
    `);

    // Apply the complete migration, not individual sections.
    await db.exec(FINAL_HEALTH);

    const day = '2026-12-04';

    await as(db, A);

    const sync = async (provider, connection, type, value) => {
      return (await db.query(`
        select public.sync_native_health_daily_data(
          $1, $2, $3::jsonb, '[]'::jsonb, false
        ) as result
      `, [
        provider,
        connection,
        JSON.stringify([{
          metric_type: type,
          value,
          recorded_at: `${day}T00:00:00Z`
        }])
      ])).rows[0].result;
    };

    const get = async type => {
      return (await db.query(`
        select value::text, source
        from public.body_metrics
        where user_id = $1
          and metric_type = $2
          and recorded_at = $3
      `, [A, type, `${day}T00:00:00Z`])).rows;
    };

    for (const [type, initial, corrected] of [
      ['steps', 8000, 6000],
      ['active_mins', 30, 15]
    ]) {
      await sync('apple_health', LA, type, initial);

      const ignored = await sync(
        'health_connect', HC, type, 0
      );

      assert.equal(ignored.metrics_written, 0);

      assert.deepEqual(await get(type), [{
        value: String(initial),
        source: 'apple_health'
      }]);

      await sync('apple_health', LA, type, corrected);

      assert.deepEqual(await get(type), [{
        value: String(corrected),
        source: 'apple_health'
      }]);

      await sync('apple_health', LA, type, 0);

      assert.deepEqual(await get(type), [{
        value: '0',
        source: 'apple_health'
      }]);

      await sync('health_connect', HC, type, initial);

      await sync('apple_health', LA, type, 0);

      assert.deepEqual(await get(type), [{
        value: String(initial),
        source: 'health_connect'
      }]);

      await sync('health_connect', HC, type, 0);

      assert.deepEqual(await get(type), [{
        value: '0',
        source: 'health_connect'
      }]);
    }

    // Manual correction remains authoritative.
    const saved = await db.query(`
      select public.save_manual_steps(
        $1::uuid,
        $2::date,
        7500,
        '2026-12-04T09:00:00Z'::timestamptz
      ) as written
    `, [A, day]);

    assert.equal(saved.rows[0].written, true);

    for (const [provider, connection] of [
      ['apple_health', LA],
      ['health_connect', HC]
    ]) {
      await sync(provider, connection, 'steps', 0);
      await sync(provider, connection, 'steps', 10000);
    }

    assert.deepEqual(await get('steps'), [{
      value: '7500',
      source: 'manual'
    }]);

    // Confirm the movement function works after full migration.
    await db.exec('reset role');

    const movement = await db.query(`
      select movement_points
      from public.calculate_daily_body_movement(
        $1::uuid, $2::date
      )
    `, [A, day]);

    assert.equal(
      Number(movement.rows[0].movement_points),
      1.5
    );

  } finally {
    await db.close();
  }
});

test('health export preserves correction timestamps, nulls and ownership', { skip }, async () => {
  const db = await fresh();

  try {
    const original = read(
      '20261118161000_account_export_capture.sql'
    );

    const originalFunction = original.match(
      /create function public\.account_export_dataset\(p_user_id uuid\) returns jsonb[\s\S]*?end \$\$;/
    )?.[0];

    const updatedFunction = FINAL_HEALTH.match(
      /create or replace function public\.account_export_dataset_before_moderation\(p_user_id uuid\) returns jsonb[\s\S]*?end \$\$;/
    )?.[0];

    assert.ok(originalFunction);
    assert.ok(updatedFunction);

    // Build synthetic tables from the existing explicit
    // export catalogue. No production data or connections.
    const catalogue = [...originalFunction.matchAll(
      /\('([a-z_]+)',array\[([^\]]+)\]\)/g
    )];

    assert.ok(catalogue.length > 30);

    for (const [, table, fields] of catalogue) {
      await db.exec(`
        create table if not exists public.${table} (
          user_id uuid not null
        )
      `);

      for (const [, field] of fields.matchAll(/'([a-z_]+)'/g)) {
        await db.exec(`
          alter table public.${table}
          add column if not exists ${field} text
        `);
      }

      await db.exec(`
        alter table public.${table}
        add column export_fixture_key
          bigint generated always as identity primary key
      `).catch(async error => {
        if (!/multiple primary keys/i.test(error.message)) {
          throw error;
        }
      });
    }

    await db.exec(`
      alter table public.sleep_logs
        add column manual_recorded_at timestamptz;

      alter table public.body_metrics
        add column manual_recorded_at timestamptz;

      create table public.dad_dates (
        user_id uuid, id text, icon text, name text,
        age_range text, budget text, duration_minutes text,
        time_of_day text, source text, booking_url text,
        address text, requires_booking text,
        description text, distance_miles text
      );

      create table public.posts (
        id text, user_id uuid, content text,
        tag text, anonymous boolean, created_at timestamptz
      );

      create table public.anonymous_post_owners (
        post_id text, user_id uuid
      );

      create table public.comments (
        id text, user_id uuid, post_id text,
        content text, created_at timestamptz
      );

      create table public.co_parenting_schedules (
        id text, user_id uuid, co_parent_user_id uuid
      );

      create schema storage;

      create table storage.objects (
        id text, bucket_id text, name text,
        owner_id text, created_at timestamptz
      );

      ${originalFunction}
      ${updatedFunction}

      revoke all on function
        public.account_export_dataset_before_moderation(uuid)
      from public, anon, authenticated, service_role;
    `);

    const stamp = '2026-12-04T09:00:00Z';

    await db.exec(`
      insert into public.sleep_logs
        (user_id, date, hours, source, manual_recorded_at)
      values
        ('${A}', '2026-12-04', 7.5, 'manual', '${stamp}'),
        ('${A}', '2026-12-03', 8, 'apple_health', null),
        ('${B}', '2026-12-04', 6, 'health_connect', null);

      insert into public.body_metrics
        (user_id, metric_type, value, recorded_at,
         source, manual_recorded_at)
      values
        ('${A}', 'steps', 7500, '2026-12-04T00:00:00Z',
         'manual', '${stamp}'),
        ('${A}', 'steps', 8000, '2026-12-03T00:00:00Z',
         'apple_health', null),
        ('${B}', 'steps', 12345, '2026-12-04T00:00:00Z',
         'health_connect', null);
    `);

    const capture = async (name, owner) =>
      (await db.query(
        `select public.${name}($1::uuid) as payload`,
        [owner]
      )).rows[0].payload;

    const before = await capture('account_export_dataset', A);
    const after = await capture(
      'account_export_dataset_before_moderation', A
    );

    for (const section of ['sleep_logs', 'body_metrics']) {
      const rows = after.sections[section];

      assert.equal(rows.length, 2);

      const manual = rows.find(r => r.source === 'manual');
      const imported = rows.find(r => r.source === 'apple_health');

      assert.ok(manual);
      assert.ok(imported);

      assert.equal(
        new Date(manual.manual_recorded_at).toISOString(),
        new Date(stamp).toISOString()
      );

      assert.equal(imported.manual_recorded_at, null);

      for (const row of rows) {
        delete row.manual_recorded_at;
      }
    }

    // All existing exported sections and values remain identical.
    assert.deepEqual(after.sections, before.sections);
    assert.deepEqual(
      after.fieldExplanations, before.fieldExplanations
    );
    assert.equal(after.formatVersion, before.formatVersion);

    const other = await capture(
      'account_export_dataset_before_moderation', B
    );

    assert.equal(other.sections.sleep_logs.length, 1);
    assert.equal(other.sections.body_metrics.length, 1);
    assert.equal(other.sections.body_metrics[0].value, 12345);

    for (const role of ['anon', 'authenticated', 'service_role']) {
      const permission = await db.query(`
        select has_function_privilege(
          $1,
          'public.account_export_dataset_before_moderation(uuid)',
          'EXECUTE'
        ) as allowed
      `, [role]);

      assert.equal(permission.rows[0].allowed, false);
    }
  } finally {
    await db.close();
  }
});
