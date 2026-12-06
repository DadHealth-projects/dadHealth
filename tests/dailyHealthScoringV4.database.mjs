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


const v4Migration = readFileSync(
  new URL(
    '../supabase/migrations/20261205100000_daily_health_scoring_v4.sql',
    import.meta.url
  ),
  'utf8'
);

async function scoringFixture() {
  const db = await fresh();

  await db.exec(`
    create schema auth;

    create function auth.uid()
    returns uuid language sql stable as $$
      select nullif(
        current_setting('request.jwt.claim.sub', true), ''
      )::uuid;
    $$;

    create function auth.role()
    returns text language sql stable as $$
      select current_setting('request.jwt.claim.role', true);
    $$;

    create table public.mood_logs (
      user_id uuid not null,
      date date not null,
      mood_value numeric,
      energy_level numeric,
      connection_level numeric
    );

    create table public.sleep_logs (
      user_id uuid not null,
      date date not null,
      hours numeric not null,
      source text not null default 'manual',
      unique (user_id, date)
    );

    create function public.calculate_manual_activity_period(
      uuid, date, date
    )
    returns table (
      body_manual_points numeric,
      bond_manual_points numeric,
      body_manual_has_data boolean,
      bond_manual_has_data boolean
    )
    language sql stable as $$
      select 0::numeric, 0::numeric, false, false;
    $$;

    create function public.calculate_dad_score_nonmanual_period_v2(
      uuid, date, date, timestamptz, timestamptz
    )
    returns table (
      body_score numeric,
      bond_score numeric,
      body_has_data boolean,
      bond_has_data boolean
    )
    language sql stable as $$
      select 0::numeric, 0::numeric, false, false;
    $$;

    create function public.calculate_mind_activity_points_v2(
      uuid, date, date
    )
    returns numeric language sql stable as $$
      select 0::numeric;
    $$;

    create function public.scoring_display_boundary(uuid, date)
    returns timestamptz language sql stable as $$
      select $2::timestamp at time zone 'UTC';
    $$;
  `);

  const end = v4Migration.indexOf(
    'create or replace function public.get_daily_health_breakdown()'
  );

  assert.ok(end > 0);

  await db.exec(v4Migration.slice(0, end) + '\ncommit;');

  await db.exec(`
    select set_config(
      'request.jwt.claim.role', 'service_role', false
    );
  `);

  return db;
}

async function score(db, user = A, end = '2026-12-05') {
  const result = await db.query(`
    select *
    from public.calculate_dad_score_rolling_v4($1, $2)
  `, [user, end]);

  return result.rows[0];
}

async function checkins(db, user = A) {
  await db.query(`
    insert into public.mood_logs
      (user_id, date, mood_value, energy_level, connection_level)
    select $1, '2026-11-28'::date + n, 4, 4, 4
    from generate_series(0, 6) n
  `, [user]);
}

async function sleepWeek(db, hours, user = A) {
  await db.query(`
    insert into public.sleep_logs (user_id, date, hours)
    select $1, '2026-11-28'::date + n, $2
    from generate_series(0, 6) n
  `, [user, hours]);
}

async function stepsWeek(db, steps, user = A) {
  await db.query(`
    insert into public.body_metrics
      (user_id, metric_type, value, recorded_at)
    select $1, 'steps', $2,
      ('2026-11-28'::date + n)::timestamp at time zone 'UTC'
    from generate_series(0, 6) n
  `, [user, steps]);
}

function near(actual, expected) {
  assert.ok(
    Math.abs(Number(actual) - expected) < 0.00001,
    `Expected ${expected}, received ${actual}`
  );
}

async function scenario(name, run) {
  await test(name, async () => {
    const db = await scoringFixture();
    try {
      await run(db);
    } finally {
      await db.close();
    }
  });
}

await scenario('Empty account has zero scores', async db => {
  const result = await score(db);
  near(result.mind_score, 0);
  near(result.body_score, 0);
  near(result.bond_score, 0);
  assert.equal(result.body_has_data, false);
});

await scenario('Seven check-ins produce 66.5 per pillar', async db => {
  await checkins(db);
  const result = await score(db);
  near(result.mind_score, 66.5);
  near(result.body_score, 66.5);
  near(result.bond_score, 66.5);
});

await scenario('Daily 10000 steps produce 80.75 with check-ins', async db => {
  await checkins(db);
  await stepsWeek(db, 10000);
  near((await score(db)).body_score, 80.75);
});

await scenario('Daily eight-hour sleep produces 80.75 with check-ins', async db => {
  await checkins(db);
  await sleepWeek(db, 8);
  near((await score(db)).body_score, 80.75);
});

await scenario('Full Body participation reaches 95', async db => {
  await checkins(db);
  await stepsWeek(db, 10000);
  await sleepWeek(db, 8);
  near((await score(db)).body_score, 95);
});

await scenario('Health activity alone reaches 28.5', async db => {
  await stepsWeek(db, 10000);
  await sleepWeek(db, 8);
  near((await score(db)).body_score, 28.5);
});

await scenario('Five walks and seven nights of seven-hour sleep', async db => {
  await checkins(db);
  await sleepWeek(db, 7);

  await db.query(`
    insert into public.activity_logs
      (user_id, pillar, activity_type, activity_date, duration_minutes)
    select $1, 'body', 'walking', '2026-11-28'::date + n, 30
    from generate_series(0, 4) n
  `, [A]);

  near(
    (await score(db)).body_score,
    (70 + 30 * 22.25 / 28) * 0.95
  );
});

await scenario('Steps and duplicate workout sources do not stack', async db => {
  await metric(db, 'steps', 10000);
  await metric(db, 'active_mins', 60);
  await manual(db, 60);
  await workout(db, 60);

  near((await score(db)).body_score, 30 * 2 / 28 * 0.95);
});

await scenario('Invalid legacy sleep earns no credit', async db => {
  await sleepWeek(db, 78);
  const result = await score(db);
  near(result.body_score, 0);
  assert.equal(result.body_has_data, false);
});

await scenario('Corrected sleep recalculates the score', async db => {
  await sleepWeek(db, 8);
  near((await score(db)).body_score, 14.25);

  await db.query(`
    update public.sleep_logs set hours = 4
    where user_id = $1
  `, [A]);

  near((await score(db)).body_score, 7.125);
});

await scenario('Other accounts cannot contribute to the score', async db => {
  await checkins(db, B);
  await stepsWeek(db, 10000, B);
  await sleepWeek(db, 8, B);

  near((await score(db, A)).body_score, 0);
  near((await score(db, B)).body_score, 95);
});

await scenario('Rolling window excludes dates outside seven days', async db => {
  await metric(db, 'steps', 10000, A, '2026-11-27');
  await metric(db, 'steps', 10000, A, '2026-12-05');

  near((await score(db)).body_score, 0);

  await metric(db, 'steps', 10000, A, '2026-11-28');

  near((await score(db)).body_score, 30 * 2 / 28 * 0.95);
});

await scenario('Duplicate check-ins do not increase participation', async db => {
  await checkins(db);
  await checkins(db);
  near((await score(db)).body_score, 66.5);
});

await scenario('Authenticated users cannot execute inactive model directly', async db => {
  const result = await db.query(`
    select
      has_function_privilege(
        'authenticated',
        'public.calculate_dad_score_rolling_v4(uuid,date)',
        'EXECUTE'
      ) as authenticated_access,
      has_function_privilege(
        'anon',
        'public.calculate_dad_score_rolling_v4(uuid,date)',
        'EXECUTE'
      ) as anon_access
  `);

  assert.equal(result.rows[0].authenticated_access, false);
  assert.equal(result.rows[0].anon_access, false);
});


async function activationFixture() {
  const db = await scoringFixture();

  const legacy = readFileSync(
    new URL(
      '../supabase/migrations/20261130120000_rolling_dad_score.sql',
      import.meta.url
    ),
    'utf8'
  );

  const legacyEnd = legacy.indexOf(
    '-- Current scores use rolling periods.'
  );

  assert.ok(legacyEnd > 0);

  await db.exec(
    legacy.slice(0, legacyEnd) + '\ncommit;'
  );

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

    grant usage on schema auth to authenticated;
  `);

  const activation = readFileSync(
    new URL(
      '../supabase/migrations/20261205100000_daily_health_scoring_v4.sql',
      import.meta.url
    ),
    'utf8'
  );

  const end = activation.indexOf(
    'create or replace view public.dad_score_view'
  );

  assert.ok(end > 0);

  await db.exec(
    'begin;\n' + activation.slice(
      activation.indexOf(
        'create table public.daily_health_score_model_config'
      ),
      end
    ) + '\ncommit;'
  );

  await db.exec(`
    create function public.scoring_current_date(uuid)
    returns date language sql stable as $$
      select '2026-12-04'::date;
    $$;
  `);

  const breakdownStart = activation.indexOf(
    'create or replace function public.get_daily_health_breakdown()'
  );

  const breakdownEnd = activation.indexOf(
    '-- 2. Model activation and live scoring'
  );

  assert.ok(breakdownStart > 0);
  assert.ok(breakdownEnd > breakdownStart);

  await db.exec(
    activation.slice(breakdownStart, breakdownEnd)
  );

  const wrapperStart = activation.indexOf(
    'create function public.get_daily_health_breakdown_v2()'
  );

  assert.ok(wrapperStart > 0);

  await db.exec(
    activation.slice(
      wrapperStart,
      activation.lastIndexOf('commit;')
    )
  );

  return db;
}

async function activeScore(db, user = A, end = '2026-12-05') {
  const result = await db.query(`
    select *
    from public.calculate_dad_score_rolling_active($1, $2)
  `, [user, end]);

  return result.rows[0];
}

async function activate(db, date = '2026-11-30') {
  await db.query(`
    update public.daily_health_score_model_config
    set effective_week_start = $1
  `, [date]);
}

async function activationScenario(name, run) {
  await test(name, async () => {
    const db = await activationFixture();

    try {
      await run(db);
    } finally {
      await db.close();
    }
  });
}

await activationScenario(
  'Inactive V4 preserves legacy scoring',
  async db => {
    await checkins(db);

    const result = await activeScore(db);

    near(result.mind_score, 70);
    near(result.body_score, 70);
    near(result.bond_score, 70);
  }
);

await activationScenario(
  'Activated V4 scales all three pillars',
  async db => {
    await checkins(db);
    await activate(db);

    const result = await activeScore(db);

    near(result.mind_score, 66.5);
    near(result.body_score, 66.5);
    near(result.bond_score, 66.5);
  }
);

await activationScenario(
  'Future activation preserves current scoring',
  async db => {
    await checkins(db);
    await activate(db, '2026-12-07');

    near((await activeScore(db)).body_score, 70);
  }
);

await activationScenario(
  'Activation boundary preserves earlier rolling periods',
  async db => {
    await checkins(db);
    await activate(db);

    const before = await activeScore(
      db, A, '2026-11-30'
    );

    const after = await activeScore(
      db, A, '2026-12-01'
    );

    near(before.body_score, 20);
    near(after.body_score, 28.5);
  }
);

await activationScenario(
  'Authenticated owner can read active score',
  async db => {
    await checkins(db);
    await activate(db);

    await db.query(`
      select set_config(
        'request.jwt.claim.sub', $1, false
      )
    `, [A]);

    await db.exec(`
      select set_config(
        'request.jwt.claim.role', 'authenticated', false
      );
      set role authenticated;
    `);

    try {
      near((await activeScore(db)).body_score, 66.5);
    } finally {
      await db.exec('reset role');
    }
  }
);

await activationScenario(
  'Authenticated user cannot read another account',
  async db => {
    await db.query(`
      select set_config(
        'request.jwt.claim.sub', $1, false
      )
    `, [A]);

    await db.exec(`
      select set_config(
        'request.jwt.claim.role', 'authenticated', false
      );
      set role authenticated;
    `);

    try {
      await assert.rejects(
        activeScore(db, B),
        error => error.code === '42501'
      );
    } finally {
      await db.exec('reset role');
    }
  }
);

await activationScenario(
  'Deleted account cannot read active score',
  async db => {
    await db.query(`
      insert into public.deleted_test_accounts
      values ($1)
    `, [A]);

    await db.query(`
      select set_config(
        'request.jwt.claim.sub', $1, false
      )
    `, [A]);

    await db.exec(`
      select set_config(
        'request.jwt.claim.role', 'authenticated', false
      );
      set role authenticated;
    `);

    try {
      await assert.rejects(
        activeScore(db),
        error => error.code === '42501'
      );
    } finally {
      await db.exec('reset role');
    }
  }
);

await activationScenario(
  'Anonymous users cannot execute active scoring',
  async db => {
    await db.exec('set role anon');

    try {
      await assert.rejects(
        activeScore(db),
        error => error.code === '42501'
      );
    } finally {
      await db.exec('reset role');
    }
  }
);


async function healthBreakdownAs(db, user = A, legacy = false) {
  await db.exec('reset role');

  await db.query(`
    select
      set_config('request.jwt.claim.sub', $1, false),
      set_config('request.jwt.claim.role', 'authenticated', false)
  `, [user]);

  await db.exec('set role authenticated');

  try {
    const name = legacy
      ? 'get_daily_health_breakdown'
      : 'get_daily_health_breakdown_v2';

    return (await db.query(
      `select * from public.${name}()`
    )).rows;
  } finally {
    await db.exec('reset role');
  }
}

await activationScenario(
  'Health breakdown preserves legacy model before activation',
  async db => {
    const rows = await healthBreakdownAs(db);

    assert.equal(rows.length, 7);

    assert.ok(rows.every(row =>
      row.score_model_version === 'body_bond_70_30_v3'
    ));
  }
);

await activationScenario(
  'Future activation does not expose V4 health contributions',
  async db => {
    await activate(db, '2026-12-07');

    const rows = await healthBreakdownAs(db);

    assert.ok(rows.every(row =>
      row.score_model_version === 'body_bond_70_30_v3'
    ));
  }
);

await activationScenario(
  'Active health breakdown returns actual V4 contribution points',
  async db => {
    await activate(db);
    await metric(db, 'steps', 8000);
    await metric(db, 'active_mins', 60);
    await manual(db, 60);
    await workout(db, 60);

    await db.query(`
      insert into public.sleep_logs (user_id, date, hours)
      values ($1, $2, 7.5)
    `, [A, DAY]);

    const rows = await healthBreakdownAs(db);

    assert.equal(rows.length, 7);

    assert.ok(rows.every(row =>
      row.score_model_version === 'daily_health_70_30_95_v4'
    ));

    near(rows[0].steps, 8000);
    near(rows[0].effective_minutes, 60);
    near(rows[0].movement_points, 2);
    near(rows[0].sleep_points, 1.875);
    near(rows[0].activity_points, 3.875);
  }
);

await activationScenario(
  'Health breakdown contributions match the rolling Body score',
  async db => {
    await activate(db);
    await checkins(db);
    await stepsWeek(db, 8000);
    await sleepWeek(db, 7.5);

    const rows = await healthBreakdownAs(db);

    const points = rows.reduce(
      (sum, row) => sum + Number(row.activity_points),
      0
    );

    await db.exec(`
      select set_config(
        'request.jwt.claim.role', 'service_role', false
      );
    `);

    const result = await activeScore(db);

    near(points, 24.325);
    near(result.body_score, (70 + 30 * points / 28) * 0.95);
  }
);

await activationScenario(
  'Health breakdown isolates account data',
  async db => {
    await activate(db);
    await metric(db, 'steps', 10000, B);
    await sleepWeek(db, 8, B);

    const own = await healthBreakdownAs(db, A);
    const other = await healthBreakdownAs(db, B);

    near(own[0].activity_points, 0);
    assert.equal(own[0].steps, null);

    near(other[0].steps, 10000);
    near(other[0].activity_points, 4);
  }
);

await activationScenario(
  'Anonymous users cannot execute either health breakdown RPC',
  async db => {
    const result = await db.query(`
      select
        has_function_privilege(
          'anon',
          'public.get_daily_health_breakdown()',
          'EXECUTE'
        ) as legacy_access,
        has_function_privilege(
          'anon',
          'public.get_daily_health_breakdown_v2()',
          'EXECUTE'
        ) as v2_access
    `);

    assert.equal(result.rows[0].legacy_access, false);
    assert.equal(result.rows[0].v2_access, false);
  }
);

await activationScenario(
  'Deleted accounts cannot read health breakdown data',
  async db => {
    await db.query(`
      insert into public.deleted_test_accounts (user_id)
      values ($1)
    `, [A]);

    await assert.rejects(
      healthBreakdownAs(db, A),
      { code: '42501' }
    );

    await assert.rejects(
      healthBreakdownAs(db, A, true),
      { code: '42501' }
    );
  }
);

await activationScenario(
  'Original health breakdown response remains backward compatible',
  async db => {
    await activate(db);
    await metric(db, 'steps', 8000);

    const legacy = await healthBreakdownAs(db, A, true);
    const current = await healthBreakdownAs(db);

    assert.equal(legacy.length, 7);
    assert.equal(current.length, 7);

    assert.deepEqual(
      legacy,
      current.map(({ score_model_version, ...row }) => row)
    );
  }
);
