import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(
  new URL('../src/app/api/generate-meal-plan/route.ts', import.meta.url),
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
  const calls = { provider: 0, quota: 0, inserts: [], errors: [] };


  let quotaCount = 0;

  const admin = {
    async rpc(name, args) {
      calls.quota++;
      assert.equal(name, 'consume_ai_generation_rate_limit');
      assert.equal(args.p_user_id, userId);
      assert.equal(args.p_generation_type, 'meal_plan');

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
      assert.equal(table, 'meal_plans');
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
    constructor() { calls.providerCreated = true; }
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
              : JSON.stringify(plan),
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
        ...options.env,
      },
    },
    console: { error(...args) { calls.errors.push(args); }, log() {}, warn() {} },
    require(name) {
      assert.ok(
        Object.hasOwn(dependencies, name),
        'Unexpected dependency: ' + name
      );
      return dependencies[name];
    },
  });

  const request = new Request(
    'https://fixture.invalid/api/generate-meal-plan',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer synthetic-token',
        'Content-Type': 'application/json',
        'X-Request-Id': 'meal-plan-regression',
      },
      body: JSON.stringify({
        calorieTarget: 2200,
        dietaryPreference: 'none',
        preferences: '',
        mealsPerDay: 4,
        adults: 1,
        ...options.body,
      }),
    }
  );

  return {
    calls,
    execute: () => module.exports.POST(request),
  };
}

test('provider billing error never returns a fallback plan', async () => {
  const providerError = Object.assign(
    new Error('Your credit balance is too low'),
    { status: 400 }
  );

  const { calls, execute } = setup({ providerError });
  const response = await execute();
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.equal(body.code, 'provider_unavailable');
  assert.equal(body.requestId, 'meal-plan-regression');
  assert.equal(body.plan, undefined);
  assert.equal(body.grocery_list, undefined);
  assert.equal(body.source, undefined);
  assert.doesNotMatch(body.error, /credit|billing|balance/i);
  assert.equal(calls.provider, 1);
  assert.equal(calls.inserts.length, 0);
});

test('successful generation saves and returns the provider plan', async () => {
  const { calls, execute } = setup();
  const response = await execute();
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.source, 'ai_generated');
  assert.deepEqual(body.plan, plan);
  assert.equal(calls.provider, 1);
  assert.equal(calls.inserts.length, 1);
  assert.equal(calls.inserts[0].user_id, userId);
  assert.equal(calls.inserts[0].source, 'ai_generated');
});

for (const scenario of [
  { name: 'Unauthorized user', unauthorized: true, status: 401 },
  { name: 'Free user', free: true, status: 403 },
  { name: 'Entitlement failure', entitlementError: true, status: 503 },
]) {
  test(scenario.name + ' cannot generate or save a plan', async () => {
    const { calls, execute } = setup(scenario);
    const response = await execute();

    assert.equal(response.status, scenario.status);
    assert.equal(calls.provider, 0);
    assert.equal(calls.inserts.length, 0);
  });
}

test('invalid provider JSON never saves a plan', async () => {
  const { calls, execute } = setup({ invalidJson: true });
  const response = await execute();
  const body = await response.json();

  assert.equal(response.status, 502);
  assert.equal(body.plan, undefined);
  assert.equal(calls.inserts.length, 0);
});

test('failed database write never reports successful generation', async () => {
  const { calls, execute } = setup({ writeError: true });
  const response = await execute();
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.equal(body.plan, undefined);
  assert.equal(calls.inserts.length, 1);
});


for (const key of [
  'ANTHROPIC_API_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
]) {
  test('missing ' + key + ' returns a generic 503', async () => {
    const { calls, execute } = setup({
      env: { [key]: undefined },
    });

    const response = await execute();
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.deepEqual(body, {
      error: 'Meal plans are temporarily unavailable.',
    });
    assert.doesNotMatch(JSON.stringify(body),
      /ANTHROPIC_API_KEY|NEXT_PUBLIC_SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY/);
    assert.ok(JSON.stringify(calls.errors).includes(key));
    assert.equal(calls.provider, 0);
    assert.equal(calls.inserts.length, 0);
  });
}


for (const [name, body] of [
  ['oversized preferences', { preferences: 'x'.repeat(20000) }],
  ['301-character preferences', { preferences: 'x'.repeat(301) }],
  ['invalid preference type', { preferences: 123 }],
  ['calories below minimum', { calorieTarget: 1199 }],
  ['calories above maximum', { calorieTarget: 4501 }],
  ['invalid calorie type', { calorieTarget: '2200' }],
  ['meals below minimum', { mealsPerDay: 1 }],
  ['meals above maximum', { mealsPerDay: 6 }],
  ['fractional meals', { mealsPerDay: 2.5 }],
  ['adults below minimum', { adults: 0 }],
  ['adults above maximum', { adults: 7 }],
  ['fractional adults', { adults: 1.5 }],
]) {
  test('BUG-06: rejects ' + name + ' before generation', async () => {
    const { calls, execute } = setup({ body });
    const response = await execute();

    assert.equal(response.status, 400);
    assert.equal(calls.quota, 0);
    assert.equal(calls.providerCreated, undefined);
    assert.equal(calls.provider, 0);
    assert.equal(calls.inserts.length, 0);
  });
}

for (const [name, body] of [
  ['minimum values', {
    calorieTarget: 1200,
    mealsPerDay: 2,
    adults: 1,
    preferences: '',
  }],
  ['maximum values', {
    calorieTarget: 4500,
    mealsPerDay: 5,
    adults: 6,
    preferences: 'x'.repeat(300),
  }],
  ['normal preferences', {
    preferences: 'High protein, no fish',
  }],
]) {
  test('BUG-06: accepts ' + name, async () => {
    const { calls, execute } = setup({ body });
    const response = await execute();

    assert.equal(response.status, 200);
    assert.equal(calls.quota, 1);
    assert.equal(calls.provider, 1);
    assert.equal(calls.inserts.length, 1);
  });
}
