import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(
  new URL('../src/app/api/generate-workout/route.ts', import.meta.url),
  'utf8'
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

const userId = '11111111-1111-4111-8111-111111111111';

const plan = Array.from({ length: 5 }, (_, index) => ({
  day: 'Day ' + (index + 1),
  meals: {
    lunch: {
      name: 'Synthetic test meal',
      ingredients: ['Rice', 'Chicken'],
      macros: { protein: 30, carbs: 40, fat: 10 },
      prep_time: '20 min',
    },
  },
}));

function setup(options = {}) {
  const calls = { provider: 0, inserts: [] };


  let quotaCount = 0;

  const admin = {
    async rpc(name, args) {
      assert.equal(name, 'consume_ai_generation_rate_limit');
      assert.equal(args.p_user_id, userId);
      assert.equal(args.p_generation_type, 'workout');

      if (options.quotaError) {
        return {
          data: null,
          error: { message: 'Synthetic quota failure' }
        };
      }

      if (options.malformedQuota) {
        return { data: [], error: null };
      }

      quotaCount++;
      const allowed = quotaCount <= 10;

      return {
        data: [{
          allowed,
          retry_after_seconds: allowed ? 0 : 3600
        }],
        error: null
      };
    },

    auth: {
      async getUser() {
        return {
          data: {
            user: options.unauthorized ? null : { id: userId },
          },
        };
      },
    },
    from(table) {
      assert.equal(table, 'workouts');
      return {
        insert(row) {
          calls.inserts.push(row);
          return {
            select() {
              return {
                async single() {
                  return {
                    data: options.writeError
                      ? null
                      : { id: 'synthetic-plan', ...row },
                    error: options.writeError
                      ? new Error('Database unavailable')
                      : null,
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  class MockAnthropic {
    constructor(config) {
      calls.providerConfig = config;
    }

    messages = {
      async create() {
        calls.provider += 1;
        if (options.providerError) {
          throw options.providerError;
        }
        return {
          content: [{
            type: 'text',
            text: options.invalidJson
              ? 'invalid response'
              : JSON.stringify([{
    name: 'Synthetic squat',
    sets: 3,
    reps_or_duration: '10 reps',
    rest_period: '45 sec',
    muscle_group: 'legs',
    beginner_modification: 'Chair squat'
  }]),
          }],
        };
      },
    };
  }

  const dependencies = {
    'next/server': {
      NextResponse: {
        json(body, options = {}) {
          return Response.json(body, {
            status: options.status ?? 200,
            headers: options.headers,
          });
        },
      },
    },
    '@anthropic-ai/sdk': MockAnthropic,
    '@supabase/supabase-js': {
      createClient: () => admin,
    },
    '@/lib/native-subscriptions/store': {
      async getSubscriptionSummary() {
        if (options.entitlementError) {
          throw new Error('Entitlement unavailable');
        }
        return { isPro: !options.free };
      },
    },
    '@/utils/supabase/admin': {
      createAdminSupabaseClient: () => admin,
    },
    '@/utils/supabase/server': {
      createServerSupabaseClient: async () => admin,
    },
    '@/lib/safeError': {
      safeError: () => ({ message: 'Synthetic test error' }),
    },
  };

  const module = { exports: {} };

  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    process: {
      env: {
        ANTHROPIC_API_KEY: 'synthetic-key',
        NEXT_PUBLIC_SUPABASE_URL: 'https://fixture.invalid',
        SUPABASE_SERVICE_ROLE_KEY: 'synthetic-role-key',
      },
    },
    console: { error() {}, log() {}, warn() {}, info() {} },
    require(name) {
      assert.ok(
        Object.hasOwn(dependencies, name),
        'Unexpected dependency: ' + name
      );
      return dependencies[name];
    },
  });

  const request = () => new Request(
    'https://fixture.invalid/api/generate-workout',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer synthetic-token',
        'Content-Type': 'application/json',
        'X-Request-Id': 'meal-plan-regression',
      },
      body: JSON.stringify({
    durationMins: 20,
    equipment: 'none',
    focus: 'full_body'
  }),
    }
  );

  return {
    calls,
    maxDuration: module.exports.maxDuration,
    execute: () => module.exports.POST(request()),
  };
}



test('BUG-12: workout rejects the eleventh request', async () => {
  const { calls, execute } = setup();
  const statuses = [];

  for (let i = 0; i < 11; i++) {
    const response = await execute();
    statuses.push(response.status);

    if (i === 10) {
      const body = await response.json();
      assert.equal(body.code, 'rate_limited');
      assert.equal(response.headers.get('Retry-After'), '3600');
    }
  }

  console.log('Statuses:', statuses);
  console.log('Mock provider calls:', calls.provider);
  console.log('Mock database inserts:', calls.inserts.length);

  assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
  assert.equal(calls.provider, 10);
  assert.equal(calls.inserts.length, 10);
});

for (const scenario of [
  { name: 'Database failure', quotaError: true },
  { name: 'Malformed quota response', malformedQuota: true }
]) {
  test(scenario.name + ' prevents workout generation', async () => {
    const { calls, execute } = setup(scenario);
    const response = await execute();

    assert.equal(response.status, 503);
    assert.equal(calls.provider, 0);
    assert.equal(calls.inserts.length, 0);
  });
}

test('Concurrent workout requests respect the mocked allowance', async () => {
  const { calls, execute } = setup();

  const responses = await Promise.all(
    Array.from({ length: 11 }, () => execute())
  );

  assert.equal(responses.filter(r => r.status === 200).length, 10);
  assert.equal(responses.filter(r => r.status === 429).length, 1);
  assert.equal(calls.provider, 10);
  assert.equal(calls.inserts.length, 10);
});


test('BUG-04: workout provider uses bounded timeout and no retries', async () => {
  const { calls, execute, maxDuration } = setup();
  const response = await execute();

  assert.equal(response.status, 200);
  assert.equal(calls.providerConfig.timeout, 40000);
  assert.equal(calls.providerConfig.maxRetries, 0);
  assert.equal(maxDuration, 60);
  assert.equal(calls.provider, 1);
  assert.equal(calls.inserts.length, 1);
});

test('BUG-04: provider timeout returns an error without saving a workout', async () => {
  const { calls, execute } = setup({
    providerError: new Error('Synthetic provider timeout')
  });

  const response = await execute();
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.equal(body.code, 'generation_failed');
  assert.equal(calls.provider, 1);
  assert.equal(calls.inserts.length, 0);
});
