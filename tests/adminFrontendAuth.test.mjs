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

if (typeof dom.window.HTMLElement.prototype.scrollIntoView !== 'function') {
  dom.window.HTMLElement.prototype.scrollIntoView = function () {};
}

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

const calendar = {};
runInNewContext(ts.transpileModule(readFileSync(
  new URL('../src/lib/reports/weekly-report-calendar.ts', import.meta.url), 'utf8',
), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
{ exports: calendar, Intl, Date });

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
    AbortController,
    fetch,
    window: dom.window,
    document: dom.window.document,
    confirm: () => true,
    setTimeout,
    clearTimeout,
    console,
    require(name) {
      if (name === '@/lib/reports/weekly-report-calendar') return calendar;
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
    // During polling, avoid formatting an entire mounted React tree on each mismatch.
    assert.ok(view.queryByPlaceholderText('Recipe title') === null, 'Saved recipe form must close');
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
    assert.ok(view.queryByRole('button', { name: 'Sign out' }) === null, 'Sign out must be hidden');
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


async function openWriteRegressionTab(view, name) {
  await React.act(async () => {
    await Promise.resolve();
  });

  await view.findByRole('button', { name: 'Sign out' });

  await React.act(async () => {
    fireEvent.click(view.getByRole('button', { name }));
  });
}

const syntheticModerationPost = {
  id: 'synthetic-post-id',
  user_id: 'synthetic-user-id',
  content: 'Synthetic moderation regression post',
  tag: 'general',
  anonymous: false,
  author_name: 'Synthetic author',
};

for (const action of [
  {
    label: 'Delete post',
    path: '/api/admin/posts',
    id: syntheticModerationPost.id,
  },
  {
    label: 'Ban user',
    path: '/api/admin/users',
    id: syntheticModerationPost.user_id,
  },
]) {
  test('failed-write: rejected ' + action.label + ' preserves moderation record', async () => {
    let attempts = 0;

    const { view } = loadPage(
      () => response(200, { ok: true }),
      (path, method, options) => {
        if (method === 'GET') {
          return path === '/api/admin/posts'
            ? response(200, [syntheticModerationPost])
            : response(503);
        }

        assert.equal(path, action.path);
        assert.equal(method, 'DELETE');
        assert.equal(JSON.parse(options.body).id, action.id);
        attempts += 1;

        return response(500, {
          error: 'Synthetic moderation rejection',
        });
      },
    );

    await openWriteRegressionTab(view, /^moderation$/i);
    await view.findByText(syntheticModerationPost.content);

    fireEvent.click(
      view.getByRole('button', { name: action.label }),
    );

    await view.findByText('Synthetic moderation rejection');

    assert.ok(view.getByText(syntheticModerationPost.content));
    assert.equal(
      view.getByRole('button', { name: action.label }).disabled,
      false,
    );
    assert.equal(attempts, 1);
  });
}

test('therapist access confirms the saved setting and blocks changes after an uncertain save', async () => {
  const writes = [];
  const { view } = loadPage(() => response(200, { ok: true }), (path, method, options) => {
    if (path === '/api/admin/therapists') return response(200, []);
    if (path !== '/api/admin/therapist-access') return response(503);
    if (method === 'GET') return response(200, { members_only: writes.length > 0 });
    assert.equal(method, 'PATCH');
    writes.push(JSON.parse(options.body));
    return writes.length === 1 ? response(200, { members_only:true }) : response(503);
  });
  await openWriteRegressionTab(view, /^therapists$/i);
  const select = await view.findByLabelText('Directory access');
  await waitFor(() => assert.equal(select.value, 'false'));
  assert.deepEqual([...select.options].map(o => o.textContent), ['All signed-in users','Active members only']);
  fireEvent.change(select, { target: { value: 'true' } });
  fireEvent.click(view.getByText('Save access'));
  await view.findByText('Directory access saved.');
  fireEvent.change(select, { target: { value: 'false' } });
  fireEvent.click(view.getByText('Save access'));
  await view.findByText(/Could not confirm directory access/);
  assert.equal(select.disabled, true);
  assert.deepEqual(writes, [{ members_only:true }, { members_only:false }]);
  fireEvent.click(view.getByText('Reload'));
  await waitFor(() => assert.equal(select.value, 'true'));
});

for (const failure of ['http', 'network']) {
  test('failed-write: therapist ' + failure + ' failure preserves draft', async () => {
    let attempts = 0;

    const { view } = loadPage(
      () => response(200, { ok: true }),
      (path, method, options) => {
        if (method === 'GET') {
          if (path === '/api/admin/therapist-access') return response(200, { members_only: false });
          return path === '/api/admin/therapists'
            ? response(200, [])
            : response(503);
        }

        assert.equal(path, '/api/admin/therapists');
        assert.equal(method, 'POST');

        const payload = JSON.parse(options.body);
        assert.equal(payload.name, 'Synthetic therapist draft');
        assert.equal(payload.spec, 'Synthetic specialisation');

        attempts += 1;

        if (failure === 'network') {
          throw new Error('Synthetic network failure');
        }

        return response(500, {
          error: 'Synthetic therapist rejection',
        });
      },
    );

    await openWriteRegressionTab(view, /^therapists$/i);

    fireEvent.click(
      await view.findByRole('button', { name: /add therapist/i }),
    );

    const nameInput = view.getByPlaceholderText('Dr. Jane Smith');
    const specInput = view.getByPlaceholderText(
      /men.s mental health, CBT/i,
    );

    fireEvent.change(nameInput, {
      target: { value: 'Synthetic therapist draft' },
    });

    fireEvent.change(specInput, {
      target: { value: 'Synthetic specialisation' },
    });

    fireEvent.click(
      view.getByRole('button', { name: /^save$/i }),
    );

    const error = await view.findByRole('alert');

    if (failure === 'http') {
      assert.match(error.textContent, /Synthetic therapist rejection/);
    } else {
      assert.match(error.textContent, /therapist/i);
    }

    assert.equal(nameInput.isConnected, true);
    assert.equal(nameInput.value, 'Synthetic therapist draft');
    assert.equal(specInput.value, 'Synthetic specialisation');
    assert.equal(
      view.getByRole('button', { name: /^save$/i }).disabled,
      false,
    );
    assert.equal(attempts, 1);
  });
}

for (const failure of ['http', 'network']) {
  test('failed-write: recipe ' + failure + ' failure reports error and preserves draft', async () => {
    let attempts = 0;

    const { view } = loadPage(
      () => response(200, { ok: true }),
      (path, method, options) => {
        if (method === 'GET') {
          return recipeReadResponse(path);
        }

        assert.equal(path, '/api/admin/recipes');
        assert.equal(method, 'POST');
        assert.equal(
          JSON.parse(options.body).title,
          'Synthetic recipe draft',
        );

        attempts += 1;

        if (failure === 'network') {
          throw new Error('Synthetic network failure');
        }

        return response(500, {
          error: 'Synthetic recipe rejection',
        });
      },
    );

    await openRecipeDraft(view);

    fireEvent.click(
      view.getByRole('button', { name: 'Save Recipe' }),
    );

    const error = await view.findByRole('alert');

    if (failure === 'http') {
      assert.match(error.textContent, /Synthetic recipe rejection/);
    } else {
      assert.match(error.textContent, /recipe/i);
    }

    assert.equal(
      view.getByPlaceholderText('Recipe title').value,
      'Synthetic recipe draft',
    );
    assert.equal(
      view.getByPlaceholderText('Short description').value,
      'Unsaved synthetic description',
    );
    assert.equal(
      view.getByRole('button', { name: 'Save Recipe' }).disabled,
      false,
    );
    assert.equal(attempts, 1);
  });
}


async function openWorkoutWriteDraft(view) {
  await openWriteRegressionTab(view, /^workouts$/i);

  fireEvent.click(
    await view.findByRole('button', { name: 'Add Workout' }),
  );

  const title = view.getByText('Title *')
    .parentElement.querySelector('input');

  const exercises = view.getByPlaceholderText(/Push-up/);

  fireEvent.change(title, {
    target: { value: 'Synthetic workout draft' },
  });

  fireEvent.change(exercises, {
    target: {
      value: 'Push-up | 3 | 10 reps | 45 sec | chest | Incline push-up',
    },
  });

  return [title, exercises];
}

async function openExpertWriteDraft(view) {
  await openWriteRegressionTab(view, /expert/i);

  fireEvent.click(
    await view.findByRole('button', { name: 'New Event' }),
  );

  const title = view.getByPlaceholderText(/Live Q&A/);
  const expert = view.getByPlaceholderText('Dr. Jane Smith');
  const date = view.container.querySelector('input[type="datetime-local"]');

  assert.ok(date);

  fireEvent.change(title, {
    target: { value: 'Synthetic expert event' },
  });

  fireEvent.change(expert, {
    target: { value: 'Synthetic expert' },
  });

  fireEvent.change(date, {
    target: { value: '2027-01-15T18:00' },
  });

  return [title, expert, date];
}

for (const scenario of [
  {
    name: 'workout',
    path: '/api/admin/workouts',
    title: 'Synthetic workout draft',
    button: 'Save Workout',
    openDraft: openWorkoutWriteDraft,
  },
  {
    name: 'expert event',
    path: '/api/admin/expert_events',
    title: 'Synthetic expert event',
    button: 'Save Event',
    openDraft: openExpertWriteDraft,
  },
]) {
  for (const outcome of ['http', 'network', 'success']) {
    test(
      'write-control: ' + scenario.name + ' ' + outcome,
      async () => {
        let attempts = 0;
        let reads = 0;

        const { view } = loadPage(
          () => response(200, { ok: true }),
          (path, method, options) => {
            if (method === 'GET') {
              if (path === scenario.path) {
                reads += 1;
                return response(200, []);
              }

              if (path === '/api/admin/weekly-workout') {
                return response(200, []);
              }

              return response(503);
            }

            assert.equal(path, scenario.path);
            assert.equal(method, 'POST');

            const payload = JSON.parse(options.body);
            assert.equal(payload.title, scenario.title);

            if (scenario.name === 'workout') {
              assert.equal(payload.exercises.length, 1);
              assert.equal(payload.exercises[0].name, 'Push-up');
            } else {
              assert.equal(payload.expert_name, 'Synthetic expert');
              assert.equal(payload.event_date, '2027-01-15T18:00');
            }

            attempts += 1;

            if (outcome === 'network') {
              throw new Error('Synthetic network failure');
            }

            if (outcome === 'http') {
              return response(500, {
                error: 'Synthetic write rejection',
              });
            }

            return response(200, { ok: true });
          },
        );

        const fields = await scenario.openDraft(view);
        const originalValues = fields.map(field => field.value);
        const initialReads = reads;

        assert.ok(initialReads >= 1);

        fireEvent.click(
          view.getByRole('button', { name: scenario.button }),
        );

        if (outcome === 'success') {
          await waitFor(() => {
            assert.ok(view.queryByRole('button', { name: scenario.button }) === null, 'Saved form must close');
            assert.ok(reads > initialReads);
          });

          assert.equal(fields[0].isConnected, false);
          assert.equal(view.queryByRole('alert'), null);
        } else {
          const error = await view.findByRole('alert');

          if (outcome === 'http') {
            assert.match(error.textContent, /Synthetic write rejection/);
          } else {
            assert.match(error.textContent, /Could not confirm/);
            assert.match(error.textContent, /check before retrying/);
          }

          for (const [index, field] of fields.entries()) {
            assert.equal(field.isConnected, true);
            assert.equal(field.value, originalValues[index]);
          }

          assert.equal(
            view.getByRole('button', { name: scenario.button }).disabled,
            false,
          );

          assert.equal(reads, initialReads);
        }

        assert.equal(attempts, 1);
      },
    );
  }
}


const rowActionScenarios = [
  {
    name: 'recipe deletion',
    tab: /^recipes$/i,
    path: '/api/admin/recipes',
    method: 'DELETE',
    outcome: 'http',
    button: 'Delete',
    item: {
      id: 'synthetic-recipe-id',
      title: 'Synthetic existing recipe',
      description: 'Original description',
      difficulty: 'easy',
      age_min: 4,
      prep_mins: 15,
      cook_together: false,
      ingredients: [],
      steps: [],
    },
    draftField: view =>
      view.getByPlaceholderText('Recipe title'),
  },
  {
    name: 'therapist deletion',
    tab: /^therapists$/i,
    path: '/api/admin/therapists',
    method: 'DELETE',
    outcome: 'http',
    button: '',
    item: {
      id: 'synthetic-therapist-id',
      name: 'Synthetic existing therapist',
      spec: 'Synthetic specialisation',
      availability: 'Monday',
      price_per_hour: 50,
    },
    draftField: view =>
      view.getByPlaceholderText('Dr. Jane Smith'),
  },
  {
    name: 'workout deletion',
    tab: /^workouts$/i,
    path: '/api/admin/workouts',
    method: 'DELETE',
    outcome: 'network',
    button: 'Delete',
    item: {
      id: 'synthetic-workout-id',
      title: 'Synthetic existing workout',
      duration_mins: 20,
      access_level: 'pro',
      equipment: 'none',
      focus: 'full_body',
      source: 'admin',
      exercises: [{
        name: 'Push-up',
        sets: 3,
        reps_or_duration: '10 reps',
        rest_period: '45 sec',
        muscle_group: 'chest',
        beginner_modification: 'Incline push-up',
      }],
    },
    draftField: view =>
      view.getByText('Title *')
        .parentElement.querySelector('input'),
  },
  ...[
    {
      name: 'expert event visibility',
      method: 'PATCH',
      button: 'Hide',
    },
    {
      name: 'expert event deletion',
      method: 'DELETE',
      button: '',
    },
  ].map(action => ({
    ...action,
    tab: /expert/i,
    path: '/api/admin/expert_events',
    outcome: 'http',
    item: {
      id: 'synthetic-event-id',
      title: 'Synthetic existing event',
      expert_name: 'Synthetic expert',
      event_date: '2027-01-15T18:00:00Z',
      active: true,
    },
  })),
];

for (const scenario of rowActionScenarios) {
  test('row-action: ' + scenario.name + ' preserves state on failure', async () => {
    let attempts = 0;
    let reads = 0;

    const recordName = scenario.item.title ?? scenario.item.name;

    const { view } = loadPage(
      () => response(200, { ok: true }),
      (path, method, options) => {
        if (method === 'GET') {
          if (path === '/api/admin/therapist-access') return response(200, { members_only: false });
          if (path === scenario.path) {
            reads += 1;
            return response(200, [scenario.item]);
          }

          if (path === '/api/admin/weekly-recipe') {
            return response(200, { assignments: [] });
          }

          if (path === '/api/admin/weekly-workout') {
            return response(200, []);
          }

          return response(503);
        }

        assert.equal(path, scenario.path);
        assert.equal(method, scenario.method);

        const payload = JSON.parse(options.body);
        assert.equal(payload.id, scenario.item.id);

        if (method === 'PATCH') {
          assert.equal(payload.active, false);
        }

        attempts += 1;

        if (scenario.outcome === 'network') {
          throw new Error('Synthetic network failure');
        }

        return response(500, {
          error: 'Synthetic row action rejection',
        });
      },
    );

    await openWriteRegressionTab(view, scenario.tab);

    const record = await view.findByText(recordName, {
      selector: 'div',
      exact: true,
    });

    const initialReads = reads;
    let draft = null;

    if (scenario.draftField) {
      fireEvent.click(
        view.getByRole('button', { name: 'Edit', exact: true }),
      );

      draft = scenario.draftField(view);

      assert.ok(draft);

      fireEvent.change(draft, {
        target: { value: 'Unsaved synthetic edit' },
      });
    }

    let button;

    if (scenario.button === '') {
      let card = record.parentElement;

      while (card && !card.querySelector('button')) {
        card = card.parentElement;
      }

      assert.ok(card, 'Expected record action container');

      const matches = Array.from(card.querySelectorAll('button'))
        .filter(element =>
          element.querySelector('svg.lucide-trash2'),
        );

      assert.equal(matches.length, 1);
      button = matches[0];
    } else {
      button = view.getByRole('button', {
        name: scenario.button,
        exact: true,
      });
    }

    fireEvent.click(button);

    const error = await view.findByRole('alert');

    if (scenario.outcome === 'network') {
      assert.match(error.textContent, /Could not confirm workout deletion/);
    } else {
      assert.match(error.textContent, /Synthetic row action rejection/);
    }

    assert.equal(record.isConnected, true);

    if (draft) {
      assert.equal(draft.isConnected, true);
      assert.equal(draft.value, 'Unsaved synthetic edit');
    }

    if (scenario.method === 'PATCH') {
      assert.ok(view.getByText('Active', { exact: true }));
      assert.ok(view.getByRole('button', { name: 'Hide' }));
    }

    assert.equal(button.disabled, false);
    assert.equal(reads, initialReads);
    assert.equal(attempts, 1);
  });
}

for (const action of [
  {
    label: 'Delete post',
    path: '/api/admin/posts',
    id: syntheticModerationPost.id,
  },
  {
    label: 'Ban user',
    path: '/api/admin/users',
    id: syntheticModerationPost.user_id,
  },
]) {
  for (const outcome of ['network', 'success']) {
    test('row-action: ' + action.label + ' ' + outcome, async () => {
      let attempts = 0;

      const sameUserPost = {
        ...syntheticModerationPost,
        id: 'synthetic-second-post',
        content: 'Synthetic second post from same user',
      };

      const unrelatedPost = {
        ...syntheticModerationPost,
        id: 'synthetic-unrelated-post',
        user_id: 'synthetic-unrelated-user',
        content: 'Synthetic unrelated user post',
      };

      const { view } = loadPage(
        () => response(200, { ok: true }),
        (path, method, options) => {
          if (method === 'GET') {
            return path === '/api/admin/posts'
              ? response(200, [
                  syntheticModerationPost,
                  sameUserPost,
                  unrelatedPost,
                ])
              : response(503);
          }

          assert.equal(path, action.path);
          assert.equal(method, 'DELETE');
          assert.equal(JSON.parse(options.body).id, action.id);

          attempts += 1;

          if (outcome === 'network') {
            throw new Error('Synthetic network failure');
          }

          return response(200, { ok: true });
        },
      );

      await openWriteRegressionTab(view, /^moderation$/i);

      const record = await view.findByText(
        syntheticModerationPost.content,
      );

      const card = record.parentElement.parentElement;

      const button = Array.from(card.querySelectorAll('button'))
        .find(element =>
          element.getAttribute('aria-label') === action.label,
        );

      assert.ok(button);

      fireEvent.click(button);

      if (outcome === 'network') {
        const error = await view.findByRole('alert');

        assert.match(error.textContent, /Could not confirm/);
        assert.equal(record.isConnected, true);
        assert.equal(button.disabled, false);

        assert.ok(view.getByText(sameUserPost.content));
      } else {
        await waitFor(() => {
          assert.equal(
            view.queryByText(syntheticModerationPost.content) === null,
            true,
            'Targeted post should be removed',
          );

          if (action.label === 'Ban user') {
            assert.equal(
              view.queryByText(sameUserPost.content) === null,
              true,
              'Banned user second post should be removed',
            );
          } else {
            assert.ok(view.getByText(sameUserPost.content));
          }
        });

        assert.equal(view.queryByRole('alert'), null);
      }

      assert.ok(view.getByText(unrelatedPost.content));
      assert.equal(attempts, 1);
    });
  }
}
