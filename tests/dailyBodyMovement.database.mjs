import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const DAY = '2026-12-04';

const migration = readFileSync(
  new URL(
    '../supabase/migrations/20261204100000_final_health_integration.sql',
    import.meta.url
  ),
  'utf8'
);

async function fresh() {
  const db = new PGlite();

  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;

    create table public.body_metrics (
      user_id uuid not null,
      metric_type text not null,
      value numeric not null,
      source text not null default 'manual',
      recorded_at timestamptz not null,
      unique (user_id, metric_type, recorded_at)
    );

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

    create function public.scoring_date_at(
      p_user_id uuid,
      p_at timestamptz
    )
    returns date
    language sql stable
    as $$
      select (p_at at time zone 'Europe/London')::date;
    $$;
  `);

  const sections = migration.split(
    /^-- [1-4]\. .+$/m
  );

  assert.equal(sections.length, 5);

  await db.exec(sections[3]);
  return db;
}

async function calculate(db, user = A, date = DAY) {
  const result = await db.query(`
    select *
    from public.calculate_daily_body_movement($1, $2)
  `, [user, date]);

  return Object.fromEntries(
    Object.entries(result.rows[0]).map(
      ([key, value]) => [key, Number(value)]
    )
  );
}

async function manual(db, minutes, user = A, date = DAY,
                      pillar = 'body', type = 'walking') {
  await db.query(`
    insert into public.activity_logs
      (user_id, pillar, activity_type, activity_date, duration_minutes)
    values ($1, $2, $3, $4, $5)
  `, [user, pillar, type, date, minutes]);
}

async function workout(db, minutes, user = A,
                       time = '2026-12-04T12:00:00Z') {
  await db.query(`
    insert into public.workout_sessions
      (user_id, duration_minutes, performed_at)
    values ($1, $2, $3)
  `, [user, minutes, time]);
}

async function metric(db, type, value, user = A, date = DAY) {
  await db.query(`
    insert into public.body_metrics
      (user_id, metric_type, value, recorded_at)
    values ($1, $2, $3, $4)
    on conflict (user_id, metric_type, recorded_at)
    do update set value = excluded.value
  `, [user, type, value, `${date}T00:00:00Z`]);
}

test('daily Body movement: empty day returns zero', async () => {
  const db = await fresh();
  try {
    const result = await calculate(db);
    assert.equal(result.effective_minutes, 0);
    assert.equal(result.movement_points, 0);
  } finally {
    await db.close();
  }
});

test('manual exercise uses duration rather than intensity', async () => {
  const db = await fresh();
  try {
    await manual(db, 15);
    assert.equal((await calculate(db)).movement_points, 1);

    await manual(db, 15);
    assert.equal((await calculate(db)).movement_points, 2);

    await manual(db, 60);
    assert.equal((await calculate(db)).movement_points, 2);
  } finally {
    await db.close();
  }
});

test('same workout across three sources does not stack', async () => {
  const db = await fresh();
  try {
    await manual(db, 15);
    await workout(db, 15);
    await metric(db, 'active_mins', 15);

    const result = await calculate(db);

    assert.equal(result.manual_minutes, 15);
    assert.equal(result.workout_minutes, 15);
    assert.equal(result.imported_minutes, 15);
    assert.equal(result.effective_minutes, 15);
    assert.equal(result.movement_points, 1);
  } finally {
    await db.close();
  }
});

test('steps and exercise share one daily movement allowance', async () => {
  const db = await fresh();
  try {
    await metric(db, 'steps', 7500);
    assert.equal((await calculate(db)).movement_points, 1.5);

    await manual(db, 15);
    assert.equal((await calculate(db)).movement_points, 1.5);

    await metric(db, 'active_mins', 30);
    assert.equal((await calculate(db)).movement_points, 2);

    await metric(db, 'steps', 12000);
    assert.equal((await calculate(db)).movement_points, 2);
  } finally {
    await db.close();
  }
});

test('corrected imports recalculate without accumulating credit', async () => {
  const db = await fresh();
  try {
    await metric(db, 'active_mins', 30);
    assert.equal((await calculate(db)).movement_points, 2);

    await metric(db, 'active_mins', 15);
    assert.equal((await calculate(db)).movement_points, 1);

    await metric(db, 'active_mins', 0);
    assert.equal((await calculate(db)).movement_points, 0);

    await manual(db, 15);
    assert.equal((await calculate(db)).movement_points, 1);
  } finally {
    await db.close();
  }
});

test('movement calculation isolates accounts and dates', async () => {
  const db = await fresh();
  try {
    await manual(db, 30, B);
    await workout(db, 30, B);
    await metric(db, 'steps', 10000, B);

    await manual(db, 30, A, '2026-12-03');
    await workout(db, 30, A, '2026-12-03T12:00:00Z');
    await metric(db, 'steps', 10000, A, '2026-12-03');

    assert.equal((await calculate(db, A)).movement_points, 0);
    assert.equal((await calculate(db, B)).movement_points, 2);
    assert.equal(
      (await calculate(db, A, '2026-12-03')).movement_points,
      2
    );
  } finally {
    await db.close();
  }
});

test('Mini Partners retains Body credit without unrelated Bond activity', async () => {
  const db = await fresh();
  try {
    await manual(db, 30, A, DAY, 'bond', 'bedtime_routine');
    assert.equal((await calculate(db)).movement_points, 0);

    await manual(db, 15, A, DAY, 'bond', 'mini_partners');
    assert.equal((await calculate(db)).movement_points, 1);
  } finally {
    await db.close();
  }
});

test('internal movement function is not directly exposed to app users', async () => {
  const db = await fresh();
  try {
    const result = await db.query(`
      select
        has_function_privilege(
          'anon',
          'public.calculate_daily_body_movement(uuid,date)',
          'EXECUTE'
        ) as anon_access,
        has_function_privilege(
          'authenticated',
          'public.calculate_daily_body_movement(uuid,date)',
          'EXECUTE'
        ) as authenticated_access,
        has_function_privilege(
          'service_role',
          'public.calculate_daily_body_movement(uuid,date)',
          'EXECUTE'
        ) as service_access
    `);

    assert.equal(result.rows[0].anon_access, false);
    assert.equal(result.rows[0].authenticated_access, false);
    assert.equal(result.rows[0].service_access, true);
  } finally {
    await db.close();
  }
});


async function breakdownFixture() {
  const db = await fresh();

  await db.exec(`
    create schema auth;

    create function auth.uid()
    returns uuid
    language sql stable
    as $$
      select nullif(
        current_setting('request.jwt.claim.sub', true), ''
      )::uuid;
    $$;

    create table public.deleted_test_accounts (
      user_id uuid primary key
    );

    create function public.privacy_current_account_available()
    returns boolean
    language sql stable
    as $$
      select auth.uid() is not null
        and not exists (
          select 1
          from public.deleted_test_accounts
          where user_id = auth.uid()
        );
    $$;

    create function public.scoring_current_date(p_user_id uuid)
    returns date
    language sql stable
    as $$
      select '2026-12-04'::date;
    $$;

    create table public.sleep_logs (
      user_id uuid not null,
      date date not null,
      hours numeric not null,
      source text not null,
      unique (user_id, date)
    );
  `);

  const start = migration.indexOf(
    'create function public.get_daily_health_breakdown()'
  );
  const end = migration.lastIndexOf('commit;');

  assert.ok(start >= 0 && end > start);

  await db.exec(migration.slice(start, end));

  return db;
}

async function breakdown(db, user = A) {
  await db.query(
    "select set_config('request.jwt.claim.sub', $1, false)",
    [user]
  );

  await db.exec('set role authenticated');

  try {
    const result = await db.query(
      'select * from public.get_daily_health_breakdown()'
    );
    return result.rows;
  } finally {
    await db.exec('reset role');
  }
}

test('health breakdown returns seven ordered account dates', async () => {
  const db = await breakdownFixture();

  try {
    const rows = await breakdown(db);

    assert.equal(rows.length, 7);

    const dates = rows.map(row =>
      new Date(row.activity_date).toISOString().slice(0, 10)
    );

    assert.deepEqual(dates, [
      '2026-12-04',
      '2026-12-03',
      '2026-12-02',
      '2026-12-01',
      '2026-11-30',
      '2026-11-29',
      '2026-11-28',
    ]);
  } finally {
    await db.close();
  }
});

test('health breakdown distinguishes missing records from recorded zero', async () => {
  const db = await breakdownFixture();

  try {
    let rows = await breakdown(db);

    assert.equal(rows[0].steps, null);
    assert.equal(rows[0].sleep_hours, null);
    assert.equal(rows[0].imported_minutes, null);
    assert.equal(Number(rows[0].activity_points), 0);

    await metric(db, 'steps', 0);
    await metric(db, 'active_mins', 0);

    rows = await breakdown(db);

    assert.equal(Number(rows[0].steps), 0);
    assert.equal(rows[0].steps_source, 'manual');
    assert.equal(Number(rows[0].imported_minutes), 0);
    assert.equal(Number(rows[0].activity_points), 0);
  } finally {
    await db.close();
  }
});

test('health breakdown matches shared movement and sleep calculation', async () => {
  const db = await breakdownFixture();

  try {
    await metric(db, 'steps', 8000);
    await metric(db, 'active_mins', 60);
    await manual(db, 60);
    await workout(db, 60);

    await db.exec(`
      update public.body_metrics
      set source = 'apple_health';

      insert into public.sleep_logs
        (user_id, date, hours, source)
      values ('${A}', '${DAY}', 7.5, 'apple_health');
    `);

    const [row] = await breakdown(db);

    assert.equal(Number(row.steps), 8000);
    assert.equal(Number(row.sleep_hours), 7.5);
    assert.equal(Number(row.imported_minutes), 60);
    assert.equal(Number(row.manual_minutes), 60);
    assert.equal(Number(row.workout_minutes), 60);
    assert.equal(Number(row.effective_minutes), 60);

    assert.equal(row.steps_source, 'apple_health');
    assert.equal(row.sleep_source, 'apple_health');
    assert.equal(row.imported_source, 'apple_health');

    assert.equal(Number(row.movement_points), 2);
    assert.equal(Number(row.sleep_points), 1.875);
    assert.equal(Number(row.activity_points), 3.875);
  } finally {
    await db.close();
  }
});

test('health breakdown respects corrections and four-point daily cap', async () => {
  const db = await breakdownFixture();

  try {
    await metric(db, 'steps', 15000);
    await metric(db, 'active_mins', 90);

    await db.exec(`
      insert into public.sleep_logs
        (user_id, date, hours, source)
      values ('${A}', '${DAY}', 10, 'apple_health');
    `);

    let [row] = await breakdown(db);

    assert.equal(Number(row.activity_points), 4);

    await metric(db, 'steps', 5000);
    await metric(db, 'active_mins', 0);

    await db.exec(`
      update public.sleep_logs
      set hours = 6, source = 'manual'
      where user_id = '${A}' and date = '${DAY}';
    `);

    [row] = await breakdown(db);

    assert.equal(Number(row.movement_points), 1);
    assert.equal(Number(row.sleep_points), 1.5);
    assert.equal(Number(row.activity_points), 2.5);
    assert.equal(row.sleep_source, 'manual');
  } finally {
    await db.close();
  }
});

test('health breakdown isolates authenticated accounts', async () => {
  const db = await breakdownFixture();

  try {
    await metric(db, 'steps', 10000, B);
    await workout(db, 60, B);

    await db.exec(`
      insert into public.sleep_logs
        (user_id, date, hours, source)
      values ('${B}', '${DAY}', 8, 'manual');
    `);

    const [a] = await breakdown(db, A);
    const [b] = await breakdown(db, B);

    assert.equal(a.steps, null);
    assert.equal(a.sleep_hours, null);
    assert.equal(Number(a.workout_minutes), 0);
    assert.equal(Number(a.activity_points), 0);

    assert.equal(Number(b.steps), 10000);
    assert.equal(Number(b.sleep_hours), 8);
    assert.equal(Number(b.activity_points), 4);
  } finally {
    await db.close();
  }
});

test('health breakdown rejects deleted accounts and missing sessions', async () => {
  const db = await breakdownFixture();

  try {
    await db.exec(`
      insert into public.deleted_test_accounts
      values ('${A}');
    `);

    await assert.rejects(
      breakdown(db, A),
      error => error.code === '42501'
    );

    await assert.rejects(
      breakdown(db, ''),
      error => error.code === '42501'
    );

    const rows = await breakdown(db, B);
    assert.equal(rows.length, 7);
  } finally {
    await db.close();
  }
});

test('health breakdown is executable only by authenticated app users', async () => {
  const db = await breakdownFixture();

  try {
    const result = await db.query(`
      select
        has_function_privilege(
          'anon',
          'public.get_daily_health_breakdown()',
          'EXECUTE'
        ) as anon_access,
        has_function_privilege(
          'authenticated',
          'public.get_daily_health_breakdown()',
          'EXECUTE'
        ) as authenticated_access
    `);

    assert.equal(result.rows[0].anon_access, false);
    assert.equal(result.rows[0].authenticated_access, true);

    await db.exec('set role anon');

    try {
      await assert.rejects(
        db.query('select * from public.get_daily_health_breakdown()'),
        error => error.code === '42501'
      );
    } finally {
      await db.exec('reset role');
    }
  } finally {
    await db.close();
  }
});

test('health breakdown ignores invalid legacy sleep without changing stored records', async () => {
  const db = await breakdownFixture();

  try {
    await db.exec(`
      insert into public.sleep_logs
        (user_id, date, hours, source)
      values
        ('${A}', '2026-12-04', 78, 'manual'),
        ('${A}', '2026-12-03', 78, 'manual'),
        ('${A}', '2026-12-02', 75, 'manual'),
        ('${A}', '2026-12-01', 76, 'manual'),
        ('${A}', '2026-11-30', 74, 'manual'),
        ('${A}', '2026-11-29', 7.5, 'manual'),
        ('${A}', '2026-11-28', 0, 'manual'),
        ('${B}', '2026-12-04', 8, 'apple_health');
    `);

    let rows = await breakdown(db, A);

    assert.equal(rows.length, 7);

    for (const row of rows.slice(0, 5)) {
      assert.equal(row.sleep_hours, null);
      assert.equal(row.sleep_source, null);
      assert.equal(Number(row.sleep_points), 0);
      assert.equal(Number(row.activity_points), 0);
    }

    assert.equal(Number(rows[5].sleep_hours), 7.5);
    assert.equal(rows[5].sleep_source, 'manual');
    assert.equal(Number(rows[5].sleep_points), 1.875);

    assert.equal(Number(rows[6].sleep_hours), 0);
    assert.equal(rows[6].sleep_source, 'manual');
    assert.equal(Number(rows[6].sleep_points), 0);

    const stored = await db.query(`
      select hours
      from public.sleep_logs
      where user_id = '${A}' and hours > 24
      order by date desc;
    `);

    assert.deepEqual(
      stored.rows.map(row => Number(row.hours)),
      [78, 78, 75, 76, 74]
    );

    await db.exec(`
      update public.sleep_logs
      set hours = 7.8
      where user_id = '${A}'
        and date = '2026-12-04';
    `);

    rows = await breakdown(db, A);

    assert.equal(rows.length, 7);
    assert.equal(Number(rows[0].sleep_hours), 7.8);
    assert.equal(rows[0].sleep_source, 'manual');
    assert.equal(Number(rows[0].sleep_points), 1.95);
    assert.equal(Number(rows[0].activity_points), 1.95);

    const [other] = await breakdown(db, B);

    assert.equal(Number(other.sleep_hours), 8);
    assert.equal(other.sleep_source, 'apple_health');
    assert.equal(Number(other.sleep_points), 2);
  } finally {
    await db.close();
  }
});

async function legacyMinutes(
  db, minutes, user = A,
  time = '2026-12-04T10:30:00Z',
  source = 'manual'
) {
  await db.query(`
    insert into public.body_metrics
      (user_id, metric_type, value, recorded_at, source)
    values ($1, 'active_mins', $2, $3, $4)
  `, [user, minutes, time, source]);
}

test('legacy manual active minutes retain movement credit', async () => {
  const db = await fresh();

  try {
    await legacyMinutes(db, 15);

    const result = await calculate(db);

    assert.equal(result.manual_minutes, 15);
    assert.equal(result.imported_minutes, 0);
    assert.equal(result.effective_minutes, 15);
    assert.equal(result.movement_points, 1);
  } finally {
    await db.close();
  }
});

test('legacy manual active minutes do not stack across sources', async () => {
  const db = await fresh();

  try {
    await legacyMinutes(db, 15);

    await legacyMinutes(
      db, 20, A, '2026-12-04T11:30:00Z'
    );

    await manual(db, 20);
    await workout(db, 20);
    await metric(db, 'active_mins', 20);

    let result = await calculate(db);

    // Two separate legacy completions total 35 minutes.
    // Other exercise sources must not stack with them.
    assert.equal(result.manual_minutes, 35);
    assert.equal(result.workout_minutes, 20);
    assert.equal(result.imported_minutes, 20);
    assert.equal(result.effective_minutes, 35);
    assert.equal(result.movement_points, 2);

    await manual(db, 10);

    result = await calculate(db);

    assert.equal(result.manual_minutes, 35);
    assert.equal(result.effective_minutes, 35);
    assert.equal(result.movement_points, 2);

    await manual(db, 10);

    result = await calculate(db);

    assert.equal(result.manual_minutes, 40);
    assert.equal(result.effective_minutes, 40);
    assert.equal(result.movement_points, 2);
  } finally {
    await db.close();
  }
});

test('legacy manual active minutes isolate accounts and dates', async () => {
  const db = await fresh();

  try {
    await legacyMinutes(db, 15);

    await legacyMinutes(
      db, 30, B, '2026-12-04T10:30:00Z'
    );

    await legacyMinutes(
      db, 30, A, '2026-12-03T23:59:00Z'
    );

    await legacyMinutes(
      db, 60, A, '2026-12-04T12:00:00Z',
      'apple_health'
    );

    assert.equal(
      (await calculate(db, A)).effective_minutes, 15
    );

    assert.equal(
      (await calculate(db, B)).effective_minutes, 30
    );

    assert.equal(
      (await calculate(db, A, '2026-12-03'))
        .effective_minutes, 30
    );

    assert.equal(
      (await calculate(db, A, '2026-12-02'))
        .effective_minutes, 0
    );

    // London summer time: 23:30 UTC belongs to the next day.
    await legacyMinutes(
      db, 15, A, '2026-07-01T23:30:00Z'
    );

    assert.equal(
      (await calculate(db, A, '2026-07-01'))
        .effective_minutes, 0
    );

    assert.equal(
      (await calculate(db, A, '2026-07-02'))
        .effective_minutes, 15
    );
  } finally {
    await db.close();
  }
});

test('health breakdown includes legacy manual exercise correctly', async () => {
  const db = await breakdownFixture();

  try {
    await legacyMinutes(db, 15);
    await legacyMinutes(db, 30, B);

    const rows = await breakdown(db, A);

    assert.equal(rows.length, 7);
    assert.equal(Number(rows[0].manual_minutes), 15);
    assert.equal(rows[0].imported_minutes, null);
    assert.equal(rows[0].imported_source, null);
    assert.equal(Number(rows[0].effective_minutes), 15);
    assert.equal(Number(rows[0].movement_points), 1);
    assert.equal(Number(rows[0].activity_points), 1);

    const [other] = await breakdown(db, B);

    assert.equal(Number(other.manual_minutes), 30);
    assert.equal(Number(other.movement_points), 2);

    const stored = await db.query(`
      select count(*)::integer as count
      from public.body_metrics
      where metric_type = 'active_mins'
        and source = 'manual'
    `);

    assert.equal(stored.rows[0].count, 2);
  } finally {
    await db.close();
  }
});
