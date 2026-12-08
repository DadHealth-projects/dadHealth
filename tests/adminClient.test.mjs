import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = readFileSync(
  new URL('../src/lib/admin/client.ts', import.meta.url),
  'utf8',
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

function response(status, body = {}) {
  return Response.json(body, { status });
}

function loadClient(handler) {
  const exports = {};
  const calls = [];
  const events = [];
  const window = new EventTarget();

  runInNewContext(compiled, {
    exports,
    window,
    Event,
    Headers,
    FormData,
    fetch: async (path, options) => {
      calls.push({ path, options });
      return handler(path, options);
    },
  });

  window.addEventListener(
    exports.ADMIN_AUTH_REJECTED_EVENT,
    event => events.push(event.type),
  );

  return { ...exports, calls, events };
}

test('JSON requests include credentials and preserve body', async () => {
  const client = loadClient(() => response(200));
  const body = JSON.stringify({ title: 'Synthetic draft' });

  await client.adminFetch('/api/admin/recipes', {
    method: 'POST',
    body,
  });

  assert.equal(client.calls.length, 1);

  const { options } = client.calls[0];

  assert.equal(options.credentials, 'include');
  assert.equal(options.method, 'POST');
  assert.equal(options.body, body);
  assert.equal(
    options.headers.get('Content-Type'),
    'application/json',
  );
  assert.equal(client.events.length, 0);
});

test('multipart uploads preserve browser-generated boundary', async () => {
  const client = loadClient(() => response(200));
  const body = new FormData();

  body.set(
    'file',
    new Blob(['synthetic image bytes'], {
      type: 'image/png',
    }),
    'synthetic.png',
  );

  for (const path of [
    '/api/admin/upload',
    '/api/admin/happenings/upload',
  ]) {
    await client.adminFetch(path, {
      method: 'POST',
      body,
    });
  }

  assert.equal(client.calls.length, 2);

  for (const { path, options } of client.calls) {
    assert.equal(options.credentials, 'include');
    assert.equal(options.body, body);
    assert.equal(options.headers.has('Content-Type'), false);

    const request = new Request(
      'https://example.test' + path,
      options,
    );

    assert.match(
      request.headers.get('Content-Type'),
      /^multipart\/form-data; boundary=/,
    );

    const parsed = await request.formData();
    assert.equal(parsed.get('file').name, 'synthetic.png');
  }
});

test('explicit request headers are preserved', async () => {
  const client = loadClient(() => response(200));

  await client.adminFetch('/api/admin/recipes', {
    headers: new Headers({
      'Content-Type': 'application/custom+json',
      'X-Test-Header': 'synthetic',
    }),
  });

  const headers = client.calls[0].options.headers;

  assert.equal(
    headers.get('Content-Type'),
    'application/custom+json',
  );

  assert.equal(headers.get('X-Test-Header'), 'synthetic');
});

test('authorization rejection emits event and preserves response', async () => {
  const client = loadClient(() =>
    response(403, { error: 'Forbidden' }),
  );

  const result = await client.adminFetch(
    '/api/admin/recipes',
  );

  assert.equal(client.events.length, 1);
  assert.equal(client.calls.length, 1);
  assert.equal(result.status, 403);
  assert.deepEqual(
    await result.json(),
    { error: 'Forbidden' },
  );
});

test('multipart authorization rejection triggers recovery', async () => {
  const client = loadClient(() =>
    response(403, { error: 'Forbidden' }),
  );

  const body = new FormData();
  body.set('file', new Blob(['synthetic']), 'test.png');

  const result = await client.adminFetch(
    '/api/admin/happenings/upload',
    { method: 'POST', body },
  );

  assert.equal(result.status, 403);
  assert.equal(client.events.length, 1);
  assert.equal(client.calls.length, 1);
});

test('unrelated HTTP failures do not trigger reauthentication', async () => {
  for (const [status, body] of [
    [400, { error: 'Invalid request' }],
    [401, { error: 'Other failure' }],
    [403, { error: 'Resource access denied' }],
    [409, { error: 'Conflict' }],
    [429, { error: 'Rate limited' }],
    [500, { error: 'Forbidden' }],
    [503, { error: 'Unavailable' }],
  ]) {
    const client = loadClient(() => response(status, body));

    const result = await client.adminFetch(
      '/api/admin/recipes',
    );

    assert.equal(result.status, status);
    assert.equal(client.events.length, 0);
    assert.deepEqual(await result.json(), body);
  }
});

test('non-JSON forbidden response remains readable', async () => {
  const client = loadClient(() =>
    new Response('Synthetic proxy rejection', {
      status: 403,
    }),
  );

  const result = await client.adminFetch(
    '/api/admin/recipes',
  );

  assert.equal(client.events.length, 0);
  assert.equal(
    await result.text(),
    'Synthetic proxy rejection',
  );
});

test('network failure propagates without reauthentication or retry', async () => {
  const client = loadClient(() => {
    throw new Error('Synthetic network failure');
  });

  await assert.rejects(
    client.adminFetch('/api/admin/recipes', {
      method: 'POST',
      body: '{}',
    }),
    /Synthetic network failure/,
  );

  assert.equal(client.calls.length, 1);
  assert.equal(client.events.length, 0);
});

test('previous-session rejection cannot reopen recovery', async () => {
  let resolvePrevious;
  let requestCount = 0;

  const previousResponse = new Promise(resolve => {
    resolvePrevious = resolve;
  });

  const client = loadClient(() => {
    requestCount += 1;

    return requestCount === 1
      ? previousResponse
      : response(403, { error: 'Forbidden' });
  });

  const pending = client.adminFetch(
    '/api/admin/recipes',
  );

  client.advanceAdminSessionGeneration();

  resolvePrevious(
    response(403, { error: 'Forbidden' }),
  );

  const stale = await pending;

  assert.equal(stale.status, 403);
  assert.equal(client.events.length, 0);

  await client.adminFetch('/api/admin/recipes');

  assert.equal(client.events.length, 1);
  assert.equal(client.calls.length, 2);
});
