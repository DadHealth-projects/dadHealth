import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createHmac } from 'node:crypto';
import * as crypto from 'node:crypto';
import * as net from 'node:net';
import ts from 'typescript';

const signingKey = 'synthetic-admin-rate-limit-secret-for-tests';

const source = await readFile(
  new URL('../src/lib/admin/rate-limit.ts', import.meta.url),
  'utf8',
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

function loadLimiter({
  env = {},
  configured = true,
  response = {
    data: [{ allowed: true, retry_after_seconds: 0 }],
    error: null,
  },
  rpcFailure = false,
  clientFailure = false,
} = {}) {
  const calls = [];
  let clientCreations = 0;

  const mocks = {
    'server-only': {},
    'node:crypto': crypto,
    'node:net': net,
    './session': {
      isAdminAuthConfigured: () => configured,
    },
    '@/utils/supabase/admin': {
      createAdminSupabaseClient() {
        clientCreations++;

        if (clientFailure) {
          throw new Error('Synthetic client failure');
        }

        return {
          async rpc(name, args) {
            calls.push({ name, args });

            if (rpcFailure) {
              throw new Error('Synthetic RPC failure');
            }

            return response;
          },
        };
      },
    },
  };

  const exports = {};

  runInNewContext(compiled, {
    exports,
    URL,
    process: {
      env: {
        NODE_ENV: 'production',
        VERCEL: '1',
        ADMIN_SESSION_SECRET: signingKey,
        ...env,
      },
    },
    require(name) {
      assert.ok(name in mocks, `Unexpected dependency: ${name}`);
      return mocks[name];
    },
  });

  return {
    consume: exports.consumeAdminLoginRateLimit,
    calls,
    clientCreations: () => clientCreations,
  };
}

function request(ip) {
  const headers = new Headers();

  if (ip !== undefined) {
    headers.set('x-forwarded-for', ip);
  }

  return new Request('https://example.test/api/admin/auth', {
    method: 'POST',
    headers,
  });
}

function expectedHash(ip) {
  return createHmac('sha256', signingKey)
    .update('admin-login-ip-v1\0' + ip, 'utf8')
    .digest('hex');
}

test('trusted IPv4 sends only a domain-separated hash', async () => {
  const limiter = loadLimiter();
  const result = await limiter.consume(request('192.0.2.10'));

  assert.equal(result.allowed, true);
  assert.equal(result.retryAfterSeconds, 0);
  assert.equal(limiter.clientCreations(), 1);
  assert.equal(limiter.calls.length, 1);

  const call = limiter.calls[0];

  assert.equal(call.name, 'consume_admin_login_rate_limit');
  assert.equal(Object.keys(call.args).join(','), 'p_ip_hash');
  assert.equal(call.args.p_ip_hash, expectedHash('192.0.2.10'));
  assert.match(call.args.p_ip_hash, /^[0-9a-f]{64}$/);
});

test('equivalent IPv6 addresses share one bucket', async () => {
  const limiter = loadLimiter();

  for (const ip of [
    '2001:db8::1',
    '2001:0DB8:0000:0000:0000:0000:0000:0001',
    '2001:db8:0:0:0:0:0:1',
  ]) {
    await limiter.consume(request(ip));
  }

  assert.equal(limiter.calls.length, 3);

  for (const call of limiter.calls) {
    assert.equal(call.args.p_ip_hash, expectedHash('2001:db8::1'));
  }
});

test('IPv4-mapped IPv6 shares the IPv4 bucket', async () => {
  const limiter = loadLimiter();

  for (const ip of [
    '192.0.2.10',
    '::ffff:192.0.2.10',
    '::FFFF:c000:020a',
  ]) {
    await limiter.consume(request(ip));
  }

  assert.equal(limiter.calls.length, 3);

  for (const call of limiter.calls) {
    assert.equal(call.args.p_ip_hash, expectedHash('192.0.2.10'));
  }
});

test('different IP addresses produce different buckets', async () => {
  const limiter = loadLimiter();

  await limiter.consume(request('192.0.2.10'));
  await limiter.consume(request('192.0.2.11'));

  assert.notEqual(
    limiter.calls[0].args.p_ip_hash,
    limiter.calls[1].args.p_ip_hash,
  );
});

test('invalid or ambiguous production IPs fail before database access', async () => {
  const limiter = loadLimiter();

  for (const ip of [
    undefined,
    '',
    'unknown',
    '192.0.2.10, 192.0.2.11',
    '192.0.2.10:443',
    '999.0.0.1',
    '192.000.2.10',
    '[2001:db8::1]',
    'fe80::1%eth0',
  ]) {
    await assert.rejects(
      limiter.consume(request(ip)),
      /Trusted administrator client IP unavailable/,
    );
  }

  assert.equal(limiter.calls.length, 0);
  assert.equal(limiter.clientCreations(), 0);
});

test('untrusted production deployment fails closed', async () => {
  const limiter = loadLimiter({ env: { VERCEL: undefined } });

  await assert.rejects(
    limiter.consume(request('192.0.2.10')),
    /Untrusted administrator login proxy/,
  );

  assert.equal(limiter.clientCreations(), 0);
});

test('missing or invalid session configuration fails closed', async () => {
  for (const options of [
    { env: { ADMIN_SESSION_SECRET: undefined } },
    { env: { ADMIN_SESSION_SECRET: '' } },
    { configured: false },
  ]) {
    const limiter = loadLimiter(options);

    await assert.rejects(
      limiter.consume(request('192.0.2.10')),
      /Administrator rate limiter is not configured/,
    );

    assert.equal(limiter.clientCreations(), 0);
  }
});

test('local development uses a fixed loopback bucket', async () => {
  const limiter = loadLimiter({
    env: { NODE_ENV: 'development', VERCEL: undefined },
  });

  await limiter.consume(request());
  await limiter.consume(request('192.0.2.10'));

  assert.equal(limiter.calls.length, 2);

  for (const call of limiter.calls) {
    assert.equal(call.args.p_ip_hash, expectedHash('127.0.0.1'));
  }
});

test('valid denial returns the database retry interval', async () => {
  for (const seconds of [1, 300, 900]) {
    const limiter = loadLimiter({
      response: {
        data: [{ allowed: false, retry_after_seconds: seconds }],
        error: null,
      },
    });

    const result = await limiter.consume(request('192.0.2.10'));

    assert.equal(result.allowed, false);
    assert.equal(result.retryAfterSeconds, seconds);
    assert.equal(limiter.calls.length, 1);
  }
});

test('malformed RPC responses fail closed', async () => {
  for (const data of [
    null,
    [],
    {},
    [null],
    [{}],
    [{ allowed: 'true', retry_after_seconds: 0 }],
    [{ allowed: true, retry_after_seconds: 1 }],
    [{ allowed: false, retry_after_seconds: 0 }],
    [{ allowed: false, retry_after_seconds: -1 }],
    [{ allowed: false, retry_after_seconds: 901 }],
    [{ allowed: false, retry_after_seconds: 1.5 }],
    [{ allowed: false, retry_after_seconds: '60' }],
    [{ allowed: false, retry_after_seconds: null }],
    [
      { allowed: true, retry_after_seconds: 0 },
      { allowed: true, retry_after_seconds: 0 },
    ],
  ]) {
    const limiter = loadLimiter({
      response: { data, error: null },
    });

    await assert.rejects(
      limiter.consume(request('192.0.2.10')),
      /Administrator rate-limit verification failed/,
    );

    assert.equal(limiter.calls.length, 1);
  }
});

test('database errors cannot produce an allowed result', async () => {
  const limiter = loadLimiter({
    response: {
      data: [{ allowed: true, retry_after_seconds: 0 }],
      error: { message: 'Synthetic database error' },
    },
  });

  await assert.rejects(
    limiter.consume(request('192.0.2.10')),
    /Administrator rate-limit verification failed/,
  );

  assert.equal(limiter.calls.length, 1);
});

test('client and transport failures propagate without retries', async () => {
  const client = loadLimiter({ clientFailure: true });

  await assert.rejects(
    client.consume(request('192.0.2.10')),
    /Synthetic client failure/,
  );

  assert.equal(client.clientCreations(), 1);
  assert.equal(client.calls.length, 0);

  const transport = loadLimiter({ rpcFailure: true });

  await assert.rejects(
    transport.consume(request('192.0.2.10')),
    /Synthetic RPC failure/,
  );

  assert.equal(transport.calls.length, 1);
});
