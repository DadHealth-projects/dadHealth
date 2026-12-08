import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import jwt from 'jsonwebtoken';
import { createHmac } from 'node:crypto';

const require = createRequire(import.meta.url);
const masterKey = 'synthetic-admin-master-key';
const signingKey = 'synthetic-session-signing-key-for-tests-only';

const derivedSigningKey = createHmac('sha256', signingKey)
  .update('admin-session-signing-v1\0', 'utf8')
  .update(masterKey, 'utf8')
  .digest();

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

  const payload = jwt.verify(token, derivedSigningKey, {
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

  const now = Math.floor(Date.now() / 1000);

  const valid = jwt.sign(
    { purpose: 'admin_session', iat: now },
    derivedSigningKey,
    { algorithm: 'HS256', expiresIn: 28800 },
  );

  assert.equal(session.verifyAdminSession(valid), true);

  const tokens = [
    ['expired', jwt.sign({
      purpose: 'admin_session',
      iat: now - 28860,
    }, derivedSigningKey, {
      algorithm: 'HS256',
      expiresIn: 28800,
    })],
    ['wrong purpose', jwt.sign({
      purpose: 'other',
      iat: now,
    }, derivedSigningKey, {
      expiresIn: 28800,
    })],
    ['wrong signature', jwt.sign({
      purpose: 'admin_session',
      iat: now,
    }, 'wrong-signing-key', {
      expiresIn: 28800,
    })],
    ['missing expiry', jwt.sign({
      purpose: 'admin_session',
      iat: now,
    }, derivedSigningKey)],
    ['unsupported algorithm', jwt.sign({
      purpose: 'admin_session',
      iat: now,
    }, derivedSigningKey, {
      algorithm: 'HS384',
      expiresIn: 28800,
    })],
    ['future issued', jwt.sign({
      purpose: 'admin_session',
      iat: now + 3600,
    }, derivedSigningKey, {
      expiresIn: 28800,
    })],
    ['excessive lifetime', jwt.sign({
      purpose: 'admin_session',
      iat: now,
    }, derivedSigningKey, {
      expiresIn: 57600,
    })],
    ['previous signing scheme', jwt.sign({
      purpose: 'admin_session',
      iat: now,
    }, signingKey, {
      expiresIn: 28800,
    })],
  ];

  for (const [scenario, token] of tokens) {
    assert.equal(
      session.verifyAdminSession(token),
      false,
      scenario,
    );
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

async function loadAuthRoute(overrides = {}, rateOptions = {}) {
  const session = await loadSession(overrides);
  const source = await readFile(
    new URL('../src/app/api/admin/auth/route.ts', import.meta.url),
    'utf8',
  );

  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  const state = {
    cookie: undefined,
    options: undefined,
    writes: 0,
    deletes: 0,
    rateCalls: 0,
    keyChecks: 0,
  };

  const cookieStore = {
    get(name) {
      assert.equal(name, 'admin_session');
      return state.cookie === undefined
        ? undefined
        : { value: state.cookie };
    },
    set(name, value, options) {
      assert.equal(name, 'admin_session');
      state.cookie = value;
      state.options = options;
      state.writes++;
    },
    delete(name) {
      assert.equal(name, 'admin_session');
      state.cookie = undefined;
      state.deletes++;
    },
  };

  const mocks = {
    'next/server': {
      NextResponse: {
        json(body, options = {}) {
          return Response.json(body, options);
        },
      },
    },
    'next/headers': {
      cookies: async () => cookieStore,
    },
    '@/lib/admin/session': {
      ...session,
      verifyAdminKey(value) {
        state.keyChecks++;
        return session.verifyAdminKey(value);
      },
    },
    '@/lib/admin/rate-limit': {
      async consumeAdminLoginRateLimit() {
        state.rateCalls++;

        if (rateOptions.fail) {
          throw new Error('Synthetic rate-limit failure');
        }

        return rateOptions.result ?? {
          allowed: true,
          retryAfterSeconds: 0,
        };
      },
    },
  };

  const exports = {};

  runInNewContext(compiled, {
    exports,
    process: {
      env: { NODE_ENV: 'production', ...overrides },
    },
    require(name) {
      assert.ok(name in mocks, `Unexpected dependency: ${name}`);
      return mocks[name];
    },
  });

  return { route: exports, state, session };
}

function loginRequest(body) {
  return new Request('https://example.test/api/admin/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('admin login issues a valid signed cookie with secure attributes', async () => {
  const { route, state, session } = await loadAuthRoute();

  const response = await route.POST(loginRequest({ key: masterKey }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(state.writes, 1);
  assert.notEqual(state.cookie, masterKey);
  assert.equal(session.verifyAdminSession(state.cookie), true);

  assert.deepEqual({ ...state.options }, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    maxAge: 28800,
    path: '/',
  });

  const check = await route.GET();
  assert.equal(check.status, 200);
  assert.deepEqual(await check.json(), { ok: true });
  assert.equal(check.headers.get('Cache-Control'), 'private, no-store');
});

test('admin login rejects invalid credentials without issuing cookies', async () => {
  const { route, state } = await loadAuthRoute();

  for (const key of ['', 'incorrect']) {
    const response = await route.POST(loginRequest({ key }));
    assert.equal(response.status, 401);
  }

  assert.equal(state.writes, 0);
  assert.equal(state.cookie, undefined);
});

test('admin login rejects malformed requests without issuing cookies', async () => {
  const { route, state } = await loadAuthRoute();

  for (const body of [null, [], {}, { key: 123 }, { key: {} }]) {
    const response = await route.POST(loginRequest(body));
    assert.equal(response.status, 400);
  }

  const malformed = new Request('https://example.test/api/admin/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{invalid',
  });

  assert.equal((await route.POST(malformed)).status, 400);
  assert.equal(state.writes, 0);
});

test('admin session endpoint rejects legacy, expired and invalid cookies', async () => {
  const { route, state } = await loadAuthRoute();

  const expired = jwt.sign(
    {
      purpose: 'admin_session',
      iat: Math.floor(Date.now() / 1000) - 28860,
    },
    derivedSigningKey,
    { algorithm: 'HS256', expiresIn: 28800 },
  );

  for (const cookie of [
    undefined, '', masterKey, 'invalid.token', expired,
  ]) {
    state.cookie = cookie;
    assert.equal((await route.GET()).status, 401);
  }

  assert.equal(state.writes, 0);
});

test('admin authentication endpoints fail closed without signing configuration', async () => {
  const { route, state } = await loadAuthRoute({
    ADMIN_SESSION_SECRET: undefined,
  });

  state.cookie = masterKey;

  assert.equal((await route.GET()).status, 503);
  assert.equal(
    (await route.POST(loginRequest({ key: masterKey }))).status,
    503,
  );
  assert.equal(state.writes, 0);
});

test('admin logout removes the browser session and subsequent access is denied', async () => {
  const { route, state } = await loadAuthRoute();

  assert.equal(
    (await route.POST(loginRequest({ key: masterKey }))).status,
    200,
  );
  assert.equal((await route.GET()).status, 200);

  const response = await route.DELETE();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(state.deletes, 1);
  assert.equal(state.cookie, undefined);
  assert.equal((await route.GET()).status, 401);
});


test('rate-limited login never parses credentials or issues a session', async () => {
  const { route, state } = await loadAuthRoute({}, {
    result: {
      allowed: false,
      retryAfterSeconds: 300,
    },
  });

  let bodyReads = 0;

  const response = await route.POST({
    async json() {
      bodyReads++;
      return { key: 'unused' };
    },
  });

  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '300');
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(state.rateCalls, 1);
  assert.equal(bodyReads, 0);
  assert.equal(state.keyChecks, 0);
  assert.equal(state.writes, 0);
  assert.equal(state.cookie, undefined);
});

test('rate-limit failure returns 503 without processing credentials', async () => {
  const { route, state } = await loadAuthRoute({}, {
    fail: true,
  });

  let bodyReads = 0;

  const response = await route.POST({
    async json() {
      bodyReads++;
      return { key: 'unused' };
    },
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(state.rateCalls, 1);
  assert.equal(bodyReads, 0);
  assert.equal(state.keyChecks, 0);
  assert.equal(state.writes, 0);

  const body = await response.json();

  assert.equal(
    body.error,
    'Administrator login temporarily unavailable',
  );
});

test('malformed login consumes one attempt without verifying credentials', async () => {
  const { route, state } = await loadAuthRoute();

  const request = new Request(
    'https://example.test/api/admin/auth',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    },
  );

  const response = await route.POST(request);

  assert.equal(response.status, 400);
  assert.equal(state.rateCalls, 1);
  assert.equal(state.keyChecks, 0);
  assert.equal(state.writes, 0);
});

test('incorrect credentials consume exactly one login attempt', async () => {
  const { route, state } = await loadAuthRoute();

  const response = await route.POST(
    loginRequest({ key: 'incorrect-synthetic-key' }),
  );

  assert.equal(response.status, 401);
  assert.equal(state.rateCalls, 1);
  assert.equal(state.keyChecks, 1);
  assert.equal(state.writes, 0);
});

test('allowed login checks the rate limit before reading credentials', async () => {
  const { route, state } = await loadAuthRoute();

  let bodyReads = 0;

  const response = await route.POST({
    async json() {
      assert.equal(state.rateCalls, 1);
      assert.equal(state.keyChecks, 0);
      bodyReads++;

      return { key: 'synthetic-admin-master-key' };
    },
  });

  assert.equal(response.status, 200);
  assert.equal(bodyReads, 1);
  assert.equal(state.rateCalls, 1);
  assert.equal(state.keyChecks, 1);
  assert.equal(state.writes, 1);
});

test('missing authentication configuration avoids rate-limit access', async () => {
  const { route, state } = await loadAuthRoute({
    ADMIN_SESSION_SECRET: undefined,
  });

  const response = await route.POST(
    loginRequest({ key: 'synthetic-admin-master-key' }),
  );

  assert.equal(response.status, 503);
  assert.equal(state.rateCalls, 0);
  assert.equal(state.keyChecks, 0);
  assert.equal(state.writes, 0);
});

test('session checks and logout do not consume login attempts', async () => {
  const { route, state } = await loadAuthRoute();

  const before = await route.GET();

  assert.equal(before.status, 401);
  assert.equal(state.rateCalls, 0);

  const login = await route.POST(
    loginRequest({ key: 'synthetic-admin-master-key' }),
  );

  assert.equal(login.status, 200);
  assert.equal(state.rateCalls, 1);

  const authenticated = await route.GET();

  assert.equal(authenticated.status, 200);
  assert.equal(state.rateCalls, 1);

  const logout = await route.DELETE();

  assert.equal(logout.status, 200);
  assert.equal(state.rateCalls, 1);
  assert.equal(state.deletes, 1);

  const after = await route.GET();

  assert.equal(after.status, 401);
  assert.equal(state.rateCalls, 1);
});

test('rotating the master credential invalidates previous sessions', async () => {
  const original = await loadSession();

  const newMasterKey = 'rotated-synthetic-admin-master-key';

  const rotated = await loadSession({
    ADMIN_SECRET_KEY: newMasterKey,
  });

  const oldToken = original.createAdminSession();
  const newToken = rotated.createAdminSession();

  assert.equal(original.verifyAdminSession(oldToken), true);
  assert.equal(rotated.verifyAdminKey(masterKey), false);
  assert.equal(rotated.verifyAdminKey(newMasterKey), true);
  assert.equal(rotated.verifyAdminSession(newToken), true);

  assert.equal(
    rotated.verifyAdminSession(oldToken),
    false,
    'Master credential rotation must invalidate old sessions',
  );

  assert.equal(
    original.verifyAdminSession(newToken),
    false,
    'Sessions issued under the new credential must reject the old configuration',
  );
});
