import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const dom = new JSDOM(
  '<!doctype html><html><body></body></html>',
  { url: 'https://example.test/admin' },
);

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
});

const React = await import('react');

const {
  render,
  fireEvent,
  waitFor,
  cleanup,
} = await import('@testing-library/react');

const require = createRequire(import.meta.url);

const source = readFileSync(
  new URL('../src/app/admin/page.tsx', import.meta.url),
  'utf8',
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;

function response(status, body = {}) {
  return Response.json(body, { status });
}

function loadPage(authHandler) {
  const calls = [];

  const fetch = async (path, options = {}) => {
    const method = options.method ?? 'GET';
    calls.push({ path, method });

    assert.equal(options.credentials, 'include');

    if (path === '/api/admin/auth') {
      return authHandler(method, options);
    }

    assert.ok(
      typeof path === 'string' &&
      path.startsWith('/api/admin/'),
      'Unexpected network request',
    );

    assert.equal(method, 'GET');

    return response(503, {
      error: 'Synthetic resource unavailable',
    });
  };

  const exports = {};

  runInNewContext(compiled, {
    exports,
    fetch,
    window: dom.window,
    document: dom.window.document,
    console,
    require(name) {
      if (
        name === 'react' ||
        name === 'react/jsx-runtime' ||
        name === 'lucide-react'
      ) {
        return require(name);
      }

      if (name === '@/components/DashboardIcon') {
        return { DashboardIcon: () => null };
      }

      if (name === '@/components/admin/HappeningAdminTab') {
        return { __esModule: true, default: () => null };
      }

      throw new Error(`Unexpected dependency: ${name}`);
    },
  });

  return {
    view: render(React.createElement(exports.default)),
    calls,
  };
}

afterEach(() => cleanup());
after(() => dom.window.close());

test('valid existing session opens administrator dashboard', async () => {
  const { view } = loadPage(() => response(200, { ok: true }));

  await view.findByRole('button', { name: 'Sign out' });

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );
});

test('unauthenticated session opens login', async () => {
  const { view } = loadPage(() => response(401));

  await view.findByPlaceholderText('Enter your admin key');

  assert.equal(
    view.queryByRole('button', { name: 'Sign out' }),
    null,
  );
});

test('session service failure offers recovery instead of login', async () => {
  const { view } = loadPage(() => response(503));

  await view.findByRole('alert');
  await view.findByRole('button', { name: /try again/i });

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );
});

test('session network failure offers recovery instead of login', async () => {
  const { view } = loadPage(() => {
    throw new Error('Synthetic network failure');
  });

  await view.findByRole('alert');
  await view.findByRole('button', { name: /try again/i });

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );
});

test('successful logout returns to login', async () => {
  const { view, calls } = loadPage(
    () => response(200, { ok: true }),
  );

  fireEvent.click(
    await view.findByRole('button', { name: 'Sign out' }),
  );

  await view.findByPlaceholderText('Enter your admin key');

  assert.equal(
    calls.filter(call => call.method === 'DELETE').length,
    1,
  );
});

test('failed logout retains dashboard and reports failure', async () => {
  const { view } = loadPage(method =>
    method === 'DELETE'
      ? response(500)
      : response(200, { ok: true }),
  );

  fireEvent.click(
    await view.findByRole('button', { name: 'Sign out' }),
  );

  await waitFor(() => {
    assert.ok(view.queryByText(/could not sign out/i));
  });

  assert.ok(view.getByRole('button', { name: 'Sign out' }));

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );
});

test('rate-limited login displays server recovery guidance', async () => {
  const message =
    'Too many login attempts. Please try again later.';

  const { view, calls } = loadPage(method =>
    method === 'POST'
      ? response(429, { error: message })
      : response(401),
  );

  const input = await view.findByPlaceholderText(
    'Enter your admin key',
  );

  fireEvent.change(input, {
    target: { value: 'synthetic-test-key' },
  });

  fireEvent.click(
    view.getByRole('button', { name: /enter admin/i }),
  );

  await view.findByText(message);

  assert.equal(
    calls.filter(call => call.method === 'POST').length,
    1,
  );

  assert.equal(input.value, 'synthetic-test-key');
});

test('session verification recovers after temporary failure', async () => {
  let attempts = 0;

  const { view } = loadPage(() => {
    attempts += 1;

    return attempts === 1
      ? response(503)
      : response(200, { ok: true });
  });

  await view.findByRole('alert');

  fireEvent.click(
    view.getByRole('button', { name: /try again/i }),
  );

  await view.findByRole('button', { name: 'Sign out' });

  assert.equal(attempts, 2);

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );

  assert.equal(
    view.queryByText(/session could not be verified/i),
    null,
  );
});

test('logout network failure retains dashboard and reports failure', async () => {
  const { view, calls } = loadPage(method => {
    if (method === 'DELETE') {
      throw new Error('Synthetic logout network failure');
    }

    return response(200, { ok: true });
  });

  fireEvent.click(
    await view.findByRole('button', { name: 'Sign out' }),
  );

  await view.findByText(/could not sign out/i);

  assert.equal(
    view.getByRole('button', { name: 'Sign out' }).disabled,
    false,
  );

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );

  assert.equal(
    calls.filter(call => call.method === 'DELETE').length,
    1,
  );
});

test('failed logout can be retried successfully', async () => {
  let attempts = 0;

  const { view } = loadPage(method => {
    if (method !== 'DELETE') {
      return response(200, { ok: true });
    }

    attempts += 1;

    return attempts === 1
      ? response(500)
      : response(200, { ok: true });
  });

  fireEvent.click(
    await view.findByRole('button', { name: 'Sign out' }),
  );

  await view.findByText(/could not sign out/i);

  fireEvent.click(
    view.getByRole('button', { name: 'Sign out' }),
  );

  await view.findByPlaceholderText('Enter your admin key');

  assert.equal(attempts, 2);

  assert.equal(
    view.queryByText(/could not sign out/i),
    null,
  );
});

test('pending logout prevents duplicate requests', async () => {
  let completeLogout;

  const pendingLogout = new Promise(resolve => {
    completeLogout = resolve;
  });

  const { view, calls } = loadPage(method =>
    method === 'DELETE'
      ? pendingLogout
      : response(200, { ok: true }),
  );

  const button = await view.findByRole(
    'button',
    { name: 'Sign out' },
  );

  fireEvent.click(button);

  try {
    assert.equal(button.disabled, true);

    fireEvent.click(button);
    fireEvent.click(button);

    assert.equal(
      calls.filter(call => call.method === 'DELETE').length,
      1,
    );

    assert.equal(
      view.queryByPlaceholderText('Enter your admin key'),
      null,
    );
  } finally {
    completeLogout(response(200, { ok: true }));
  }

  await view.findByPlaceholderText('Enter your admin key');
});
