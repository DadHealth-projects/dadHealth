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

const clientSource = readFileSync(
  new URL('../src/lib/admin/client.ts', import.meta.url),
  'utf8',
);

const compiledClient = ts.transpileModule(clientSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

function response(status, body = {}) {
  return Response.json(body, { status });
}

function loadPage(authHandler, resourceHandler) {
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

    if (resourceHandler) {
      return resourceHandler(path, method, options);
    }

    assert.equal(method, 'GET');

    return response(503, {
      error: 'Synthetic resource unavailable',
    });
  };

  const clientExports = {};

  runInNewContext(compiledClient, {
    exports: clientExports,
    fetch,
    window: dom.window,
    Event: dom.window.Event,
    Headers,
    FormData,
  });

  const exports = {};

  runInNewContext(compiled, {
    exports,
    fetch,
    window: dom.window,
    document: dom.window.document,
    console,
    require(name) {
      if (name === '@/lib/admin/client') {
        return clientExports;
      }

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


async function openRecipeDraft(view) {
  await view.findByRole('button', { name: 'Sign out' });

  fireEvent.click(
    view.getByRole('button', { name: /^recipes$/i }),
  );

  fireEvent.click(
    await view.findByRole('button', { name: /add recipe/i }),
  );

  fireEvent.change(
    view.getByPlaceholderText('Recipe title'),
    { target: { value: 'Synthetic recipe draft' } },
  );

  fireEvent.change(
    view.getByPlaceholderText('Short description'),
    { target: { value: 'Unsaved synthetic description' } },
  );
}

function recipeReadResponse(path) {
  if (path === '/api/admin/recipes') {
    return response(200, []);
  }

  if (path === '/api/admin/weekly-recipe') {
    return response(200, { assignments: [] });
  }

  return response(503, {
    error: 'Synthetic resource unavailable',
  });
}

test('expired session preserves recipe draft through reauthentication without replaying the write', async () => {
  let expired = false;
  let saveAttempts = 0;
  let loginAttempts = 0;

  const { view } = loadPage(
    method => {
      if (method === 'POST') {
        loginAttempts += 1;
        expired = false;
        return response(200, { ok: true });
      }

      return expired
        ? response(401)
        : response(200, { ok: true });
    },
    (path, method, options) => {
      if (method === 'GET') {
        return recipeReadResponse(path);
      }

      assert.equal(path, '/api/admin/recipes');
      assert.equal(method, 'POST');

      const payload = JSON.parse(options.body);

      assert.equal(payload.title, 'Synthetic recipe draft');
      assert.equal(
        payload.description,
        'Unsaved synthetic description',
      );

      saveAttempts += 1;

      return expired
        ? response(403, { error: 'Forbidden' })
        : response(200, { id: 'synthetic-recipe-id' });
    },
  );

  await openRecipeDraft(view);

  const draftInput = view.getByPlaceholderText('Recipe title');

  expired = true;

  fireEvent.click(
    view.getByRole('button', { name: 'Save Recipe' }),
  );

  const loginInput = await view.findByPlaceholderText(
    'Enter your admin key',
  );

  assert.equal(saveAttempts, 1);

  assert.equal(
    view.queryByRole('button', { name: 'Save Recipe' }),
    null,
    'Privileged controls must not remain accessible',
  );

  assert.equal(
    draftInput.isConnected,
    true,
    'Draft component must remain mounted',
  );

  fireEvent.change(loginInput, {
    target: { value: 'synthetic-test-key' },
  });

  fireEvent.click(
    view.getByRole('button', { name: /enter admin/i }),
  );

  const saveButton = await view.findByRole(
    'button',
    { name: 'Save Recipe' },
  );

  assert.equal(loginAttempts, 1);
  assert.equal(saveAttempts, 1, 'Failed write must not replay');

  assert.equal(
    view.getByPlaceholderText('Recipe title').value,
    'Synthetic recipe draft',
  );

  assert.equal(
    view.getByPlaceholderText('Short description').value,
    'Unsaved synthetic description',
  );

  assert.equal(
    view.getByPlaceholderText('Recipe title'),
    draftInput,
    'Original draft input must be preserved',
  );

  fireEvent.click(saveButton);

  await waitFor(() => {
    assert.equal(saveAttempts, 2);
    assert.equal(
      view.queryByPlaceholderText('Recipe title'),
      null,
    );
  });
});

test('ordinary recipe save failure preserves draft without triggering login', async () => {
  let saveAttempts = 0;

  const { view } = loadPage(
    () => response(200, { ok: true }),
    (path, method) => {
      if (method === 'GET') {
        return recipeReadResponse(path);
      }

      assert.equal(path, '/api/admin/recipes');
      assert.equal(method, 'POST');

      saveAttempts += 1;

      return response(500, {
        error: 'Synthetic recipe save failure',
      });
    },
  );

  await openRecipeDraft(view);

  fireEvent.click(
    view.getByRole('button', { name: 'Save Recipe' }),
  );

  await waitFor(() => {
    assert.equal(saveAttempts, 1);
    assert.equal(
      view.getByRole('button', { name: 'Save Recipe' }).disabled,
      false,
    );
  });

  assert.equal(
    view.getByPlaceholderText('Recipe title').value,
    'Synthetic recipe draft',
  );

  assert.equal(
    view.getByPlaceholderText('Short description').value,
    'Unsaved synthetic description',
  );

  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );
});


test('concurrent authorization failures share one reauthentication screen', async () => {
  let rejectedReads = 0;
  let loginAttempts = 0;

  const { view } = loadPage(
    method => {
      if (method === 'POST') loginAttempts += 1;
      return response(200, { ok: true });
    },
    (path, method) => {
      assert.equal(method, 'GET');

      if (
        path === '/api/admin/recipes' ||
        path === '/api/admin/weekly-recipe'
      ) {
        rejectedReads += 1;
        return response(403, { error: 'Forbidden' });
      }

      return response(503);
    },
  );

  await view.findByRole('button', { name: 'Sign out' });

  fireEvent.click(
    view.getByRole('button', { name: /^recipes$/i }),
  );

  const login = await view.findByPlaceholderText(
    'Enter your admin key',
  );

  await waitFor(() => {
    assert.equal(rejectedReads, 2);
    assert.equal(
      view.getAllByPlaceholderText('Enter your admin key').length,
      1,
    );
    assert.equal(
      view.queryByRole('button', { name: 'Sign out' }),
      null,
    );
  });

  fireEvent.change(login, {
    target: { value: 'synthetic-test-key' },
  });

  fireEvent.click(
    view.getByRole('button', { name: /enter admin/i }),
  );

  await view.findByRole('button', { name: 'Sign out' });

  assert.equal(loginAttempts, 1);
  assert.equal(rejectedReads, 2);
  assert.equal(
    view.queryByPlaceholderText('Enter your admin key'),
    null,
  );
});

test('delayed previous-session rejection does not reopen dashboard recovery', async () => {
  let resolveDelayed;
  let delayedStarted = false;

  const delayedResponse = new Promise(resolve => {
    resolveDelayed = resolve;
  });

  const { view } = loadPage(
    () => response(200, { ok: true }),
    (path, method) => {
      assert.equal(method, 'GET');

      if (path === '/api/admin/recipes') {
        return response(403, { error: 'Forbidden' });
      }

      if (path === '/api/admin/weekly-recipe') {
        delayedStarted = true;
        return delayedResponse;
      }

      return response(503);
    },
  );

  try {
    await view.findByRole('button', { name: 'Sign out' });

    fireEvent.click(
      view.getByRole('button', { name: /^recipes$/i }),
    );

    const login = await view.findByPlaceholderText(
      'Enter your admin key',
    );

    assert.equal(delayedStarted, true);

    fireEvent.change(login, {
      target: { value: 'synthetic-test-key' },
    });

    fireEvent.click(
      view.getByRole('button', { name: /enter admin/i }),
    );

    await view.findByRole('button', { name: 'Sign out' });

    await React.act(async () => {
      resolveDelayed(
        response(403, { error: 'Forbidden' }),
      );
    });

    assert.equal(
      view.queryByPlaceholderText('Enter your admin key'),
      null,
    );

    assert.ok(
      view.getByRole('button', { name: 'Sign out' }),
    );
  } finally {
    resolveDelayed(response(503));
  }
});
