import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';

function load(path, env) {
  const exports = {};
  const source = readFileSync(
    new URL('../' + path, import.meta.url), 'utf8'
  );

  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022
      }
    }).outputText,
    {
      exports,
      Buffer,
      process: { env },
      require: id => {
        assert.equal(id, 'node:crypto');
        return { ...crypto, default: crypto };
      }
    }
  );

  return exports;
}

test('wearable encryption rejects missing dedicated key', () => {
  const api = load('src/lib/wearables/tokens.ts', {
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role'
  });

  assert.throws(
    () => api.encryptWearableToken('fixture-token'),
    /Missing WEARABLE_TOKEN_ENCRYPTION_KEY/
  );
});

test('dedicated key preserves existing v1 encryption format', () => {
  const api = load('src/lib/wearables/tokens.ts', {
    WEARABLE_TOKEN_ENCRYPTION_KEY: 'fixture-dedicated-key'
  });

  const encrypted = api.encryptWearableToken('fixture-token');
  assert.equal(encrypted.split('.').length, 4);
  assert.ok(encrypted.startsWith('v1.'));
  assert.ok(!encrypted.includes('fixture-token'));
  assert.notEqual(
    encrypted,
    api.encryptWearableToken('fixture-token')
  );
});

test('OAuth state rejects service-role fallback', () => {
  const api = load('src/lib/wearables/oauth-state.ts', {
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role'
  });

  assert.throws(
    () => api.createOAuthState('fitbit', 'fixture-user'),
    /Missing OAUTH_STATE_SECRET or WEARABLE_TOKEN_ENCRYPTION_KEY/
  );
});

test('OAuth state works with dedicated wearable key', () => {
  const api = load('src/lib/wearables/oauth-state.ts', {
    WEARABLE_TOKEN_ENCRYPTION_KEY: 'fixture-dedicated-key'
  });

  const state = api.createOAuthState('fitbit', 'fixture-user');

  assert.equal(
    api.verifyOAuthState(state, 'fitbit').userId,
    'fixture-user'
  );
  assert.equal(api.verifyOAuthState(state, 'garmin'), null);
});

test('Next configuration rejects missing dedicated key', () => {
  const env = { ...process.env };
  delete env.WEARABLE_TOKEN_ENCRYPTION_KEY;
  env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-service-role';

  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', 'await import("./next.config.mjs")'],
    { env, encoding: 'utf8' }
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing WEARABLE_TOKEN_ENCRYPTION_KEY/);
});

test('Next configuration accepts dedicated key', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', 'await import("./next.config.mjs")'],
    {
      env: {
        ...process.env,
        WEARABLE_TOKEN_ENCRYPTION_KEY: 'fixture-dedicated-key'
      },
      encoding: 'utf8'
    }
  );

  assert.equal(result.status, 0);
});
