import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function load(path, globals = {}) {
  const module = { exports: {} };
  const source = readFileSync(path, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    Error,
    ...globals,
  });

  return module.exports;
}

function setup(options = {}) {
  const calls = { emails: 0, logs: [] };

  const mail = load('src/lib/email/resend.ts', {
    process: {
      env: {
        RESEND_API_KEY: options.missingKey
          ? undefined : 'synthetic-key',
      },
    },
    fetch: async () => {
      calls.emails++;
      return options.providerFailure
        ? new Response('{}', { status: 503 })
        : Response.json({ id: 'synthetic-email' });
    },
  });

  const safe = load('src/lib/safeError.ts');

  const db = {
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: 'synthetic-user',
            email: 'dad@example.invalid',
          },
        },
      }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          limit: () => ({
            maybeSingle: async () => ({
              data: { id: 'synthetic-schedule' },
              error: null,
            }),
          }),
        }),
      }),
    }),
  };

  const dependencies = {
    'next/server': {
      NextResponse: { json: Response.json.bind(Response) },
    },
    '@/utils/supabase/server': {
      createServerSupabaseClient: async () => db,
    },
    '@/utils/supabase/admin': {
      createAdminSupabaseClient: () => db,
    },
    '@/lib/coParenting/inviteToken': {
      signInviteToken: () => 'synthetic-token',
    },
    '@/lib/email/resend': mail,
    '@/lib/site-url': {
      getSiteUrl: () => 'https://example.invalid',
    },
    '@/lib/safeError': safe,
  };

  const route = load(
    'src/app/api/co-parenting/invite/route.ts',
    {
      require(name) {
        assert.ok(Object.hasOwn(dependencies, name));
        return dependencies[name];
      },
      console: {
        error: (...args) => calls.logs.push(args),
      },
    }
  );

  return {
    calls,
    execute: (email = 'parent@example.invalid') =>
      route.POST(new Request(
        'https://example.invalid/api/co-parenting/invite',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email }),
        }
      )),
  };
}

test('missing mail configuration returns generic 502', async () => {
  const { calls, execute } = setup({ missingKey: true });
  const response = await execute();

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: 'We could not send that invite.',
  });
  assert.equal(calls.emails, 0);
  assert.ok(calls.logs.length > 0);
});

test('provider failure returns generic 502', async () => {
  const { calls, execute } = setup({ providerFailure: true });
  const response = await execute();

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: 'We could not send that invite.',
  });
  assert.equal(calls.emails, 1);
  assert.ok(calls.logs.length > 0);
});

test('successful invite retains existing response', async () => {
  const { calls, execute } = setup();
  const response = await execute();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.emails, 1);
});

test('invalid email is rejected without sending', async () => {
  const { calls, execute } = setup();
  const response = await execute('invalid-email');

  assert.equal(response.status, 400);
  assert.equal(calls.emails, 0);
});

test('self invite is rejected without sending', async () => {
  const { calls, execute } = setup();
  const response = await execute('dad@example.invalid');

  assert.equal(response.status, 400);
  assert.equal(calls.emails, 0);
});
