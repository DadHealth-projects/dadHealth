import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const source = (path) => readFile(new URL(path, root), 'utf8');

test('Health Connect schema supports native connections without provider tokens', async () => {
  const schema = await source('supabase/schema.sql');
  assert.match(schema, /check \(source in \('manual', 'garmin', 'fitbit', 'apple_health', 'health_connect'\)\)/);
  assert.match(schema, /check \(provider in \('garmin', 'fitbit', 'apple_health', 'health_connect'\)\)/);
  assert.match(schema, /provider in \('apple_health', 'health_connect'\) and access_token is null and refresh_token is null/);
  assert.match(schema, /access_token text,/);
});

test('Current forward health RPC preserves authentication, manual totals and connection serialization', async () => {
  const migration = await source('supabase/migrations/20261126121000_health_sync_boundaries.sql');
  assert.match(migration, /auth\.uid\(\) is null/);
  assert.match(migration, /user_id=auth\.uid\(\) and provider=p_provider/);
  assert.match(migration, /for update/);
  assert.match(migration, /b\.source='manual'/);
  assert.match(migration, /where body_metrics\.source<>'manual'/);
  assert.match(migration, /where sleep_logs\.source<>'manual'/);
  assert.match(migration, /from public,anon/);
  assert.match(migration, /to authenticated/);
  assert.doesNotMatch(migration, /notification_delivery|notification_log|cron\.schedule|invoke_wearable_sync/);
});

test('Health Connect remains outside the Garmin and Fitbit server cron', async () => {
  const wearableSync = await source('supabase/functions/wearable-sync/index.ts');

  assert.match(wearableSync, /\.in\("provider", \["garmin", "fitbit"\]\)/);
  assert.doesNotMatch(wearableSync, /health_connect/);
});

test('Wearable sync authentication fails closed', async () => {
  const { stripTypeScriptTypes } = await import('node:module');
  const { runInNewContext } = await import('node:vm');
  const { createHash, timingSafeEqual } = await import('node:crypto');
  const wearableSync = await source('supabase/functions/wearable-sync/index.ts');

  const cases = [
    [undefined, undefined, 503],
    [undefined, 'Bearer synthetic-secret', 503],
    ['', undefined, 503],
    ['', 'Bearer synthetic-secret', 503],
    ['synthetic-secret', undefined, 401],
    ['synthetic-secret', 'Bearer incorrect', 401],
    ['synthetic-secret', 'synthetic-secret', 401],
    ['synthetic-secret', 'Bearer synthetic-secret', 200],
    ['synthetic-secret', 'Bearer synthetic-secreu', 401],
    ['synthetic-secret', 'Bearer synthetic-secret-extra', 401],
  ];

  const executable = stripTypeScriptTypes(
    wearableSync.replace(/^import .*;$/gm, '')
  );

  for (const [secret, header, expected] of cases) {
    let handler;
    let databaseReads = 0;
    let providerRequests = 0;

    runInNewContext(executable, {
      createHash,
      timingSafeEqual,
      URL,
      Response,
      console,

      fetch() {
        providerRequests++;
        assert.fail('Unexpected provider request');
      },

      createClient() {
        return {
          from(table) {
            databaseReads++;

            assert.equal(table, 'user_integrations');

            return {
              select() {
                return {
                  async in(column, providers) {
                    assert.equal(column, 'provider');

                    assert.deepEqual(
                      Array.from(providers),
                      ['garmin', 'fitbit']
                    );

                    return { data: [], error: null };
                  },
                };
              },
            };
          },
        };
      },

      Deno: {
        env: {
          get(name) {
            if (name === 'WEARABLE_SYNC_SECRET') {
              return secret;
            }

            if (name === 'SUPABASE_URL') {
              return 'https://example.invalid';
            }

            if (name === 'SUPABASE_SERVICE_ROLE_KEY') {
              return 'test-only';
            }

            if (name === 'WEARABLE_TOKEN_ENCRYPTION_KEY') {
              return 'fixture-dedicated-key';
            }

            return undefined;
          },
        },

        serve(callback) {
          handler = callback;
        },
      },
    });

    assert.equal(typeof handler, 'function');

    const headers = new Headers();

    if (header !== undefined) {
      headers.set('authorization', header);
    }

    const response = await handler(
      new Request('https://example.invalid', { headers })
    );

    assert.equal(
      response.status,
      expected,
      'Unexpected HTTP response for authentication case'
    );

    assert.equal(
      databaseReads,
      expected === 200 ? 1 : 0,
      'Unexpected database access'
    );

    assert.equal(
      providerRequests,
      0,
      'Unexpected provider access'
    );

    const body = await response.json();

    if (expected === 503) {
      assert.equal(body.error, 'Service unavailable');
    } else if (expected === 401) {
      assert.equal(body.error, 'Unauthorized');
    } else {
      assert.deepEqual(body.results, []);
    }
  }
});

test('Wearable sync refuses startup without dedicated encryption key', async () => {
  const { stripTypeScriptTypes } = await import('node:module');
  const { runInNewContext } = await import('node:vm');

  const wearableSync = await source('supabase/functions/wearable-sync/index.ts');
  const executable = stripTypeScriptTypes(
    wearableSync.replace(/^import .*;$/gm, '')
  );

  for (const missingKey of [undefined, '']) {
    let clientCreated = false;
    let serverStarted = false;

    assert.throws(() => runInNewContext(executable, {
      createClient() {
        clientCreated = true;
      },
      Deno: {
        env: {
          get(name) {
            return {
              SUPABASE_URL: 'https://example.invalid',
              SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role',
              WEARABLE_TOKEN_ENCRYPTION_KEY: missingKey
            }[name];
          }
        },
        serve() {
          serverStarted = true;
        }
      }
    }), /Missing WEARABLE_TOKEN_ENCRYPTION_KEY/);

    assert.equal(clientCreated, false);
    assert.equal(serverStarted, false);
  }
});
