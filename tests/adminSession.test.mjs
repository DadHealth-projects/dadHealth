import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import jwt from 'jsonwebtoken';

const require = createRequire(import.meta.url);
const masterKey = 'synthetic-admin-master-key';
const signingKey = 'synthetic-session-signing-key-for-tests-only';

async function loadSession(overrides = {}) {
  const source = await readFile(
    new URL('../src/lib/admin/session.ts', import.meta.url),
    'utf8',
  );

  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  runInNewContext(compiled, {
    exports,
    Buffer,
    process: {
      env: {
        ADMIN_SECRET_KEY: masterKey,
        ADMIN_SESSION_SECRET: signingKey,
        ...overrides,
      },
    },
    require(name) {
      if (name === 'server-only') return {};
      assert.ok(
        ['node:crypto', 'jsonwebtoken'].includes(name),
        `Unexpected dependency: ${name}`,
      );
      return require(name);
    },
  });

  return exports;
}

test('admin login accepts only the configured master credential', async () => {
  const session = await loadSession();

  assert.equal(session.verifyAdminKey(masterKey), true);

  for (const value of [
    undefined, null, '', 'incorrect', 123, {}, [masterKey],
  ]) {
    assert.equal(session.verifyAdminKey(value), false);
  }
});

test('admin session is signed, separate from master key and expires in eight hours', async () => {
  const session = await loadSession();
  const token = session.createAdminSession();

  assert.equal(typeof token, 'string');
  assert.notEqual(token, masterKey);
  assert.equal(token.includes(masterKey), false);

  const payload = jwt.verify(token, signingKey, {
    algorithms: ['HS256'],
  });

  assert.equal(payload.purpose, 'admin_session');
  assert.equal(payload.exp - payload.iat, 28800);
  assert.equal(JSON.stringify(payload).includes(masterKey), false);
  assert.equal(JSON.stringify(payload).includes(signingKey), false);
  assert.equal(session.verifyAdminSession(token), true);
});

test('admin session rejects missing, malformed, legacy and tampered credentials', async () => {
  const session = await loadSession();
  const token = session.createAdminSession();
  const [header, body, signature] = token.split('.');
  const changed = signature[0] === 'a' ? 'b' : 'a';
  const tampered = `${header}.${body}.${changed}${signature.slice(1)}`;

  for (const value of [
    undefined, null, '', masterKey, 'invalid.token',
    tampered, `${token}.extra`, 123, {},
  ]) {
    assert.equal(session.verifyAdminSession(value), false);
  }
});

test('admin session rejects expired, wrong-purpose and incorrectly signed tokens', async () => {
  const session = await loadSession();

  const tokens = [
    jwt.sign({ purpose: 'admin_session' }, signingKey, {
      expiresIn: -1,
    }),
    jwt.sign({ purpose: 'other' }, signingKey, {
      expiresIn: 3600,
    }),
    jwt.sign({ purpose: 'admin_session' }, 'wrong-signing-key', {
      expiresIn: 3600,
    }),
    jwt.sign({ purpose: 'admin_session' }, signingKey),
    jwt.sign({ purpose: 'admin_session' }, signingKey, {
      algorithm: 'HS384',
      expiresIn: 3600,
    }),
    jwt.sign({
      purpose: 'admin_session',
      iat: Math.floor(Date.now() / 1000) + 3600,
    }, signingKey, {
      expiresIn: 28800,
    }),
    jwt.sign({ purpose: 'admin_session' }, signingKey, {
      expiresIn: 57600,
    }),
  ];

  for (const token of tokens) {
    assert.equal(session.verifyAdminSession(token), false);
  }
});

test('admin authentication fails closed with missing or unsafe configuration', async () => {
  const valid = await loadSession();
  const token = valid.createAdminSession();

  for (const overrides of [
    { ADMIN_SECRET_KEY: undefined },
    { ADMIN_SECRET_KEY: '' },
    { ADMIN_SESSION_SECRET: undefined },
    { ADMIN_SESSION_SECRET: '' },
    { ADMIN_SESSION_SECRET: 'short' },
    {
      ADMIN_SECRET_KEY: signingKey,
      ADMIN_SESSION_SECRET: signingKey,
    },
  ]) {
    const session = await loadSession(overrides);

    assert.equal(
      session.verifyAdminKey(
        overrides.ADMIN_SECRET_KEY ?? masterKey,
      ),
      false,
    );

    assert.equal(session.verifyAdminSession(token), false);
    assert.throws(() => session.createAdminSession());
  }
});

test('rotating the signing secret invalidates previous sessions', async () => {
  const original = await loadSession();
  const rotated = await loadSession({
    ADMIN_SESSION_SECRET: 'different-synthetic-signing-key-for-tests',
  });

  const token = original.createAdminSession();

  assert.equal(original.verifyAdminSession(token), true);
  assert.equal(rotated.verifyAdminSession(token), false);
  assert.equal(
    rotated.verifyAdminSession(rotated.createAdminSession()),
    true,
  );
});
