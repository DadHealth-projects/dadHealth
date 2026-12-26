import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import vm from 'node:vm';

const free = { isPro: false, isSubscribed: false };
const pro = { isPro: true, isSubscribed: true };
const failure = () => Response.json({ error: 'unavailable' }, { status: 503 });

async function render(t, search = '', sync = async () => failure(), status = async () => Response.json(free)) {
  const dom = new JSDOM('<main></main>', { url: 'https://example.invalid/pricing' + search });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });

  const h = { user: { id: 'a' }, status, sync, messages: [], starts: 0 };
  const mocks = {
    react: React, 'react/jsx-runtime': jsx, 'lucide-react': {},
    sonner: { toast: { error: msg => h.messages.push(msg) } },
    '@/contexts/AuthContext': { useAuth: () => ({ user: h.user }) },
    '@/components/LimeButton': { default: ({ children, onClick }) => React.createElement('button', { onClick }, children) },
    '@/components/SitePageShell': { default: React.Fragment },
    '@/components/homepage/HomepageHeader': { default: () => null },
    '@/components/homepage/HomepageFooter': { default: () => null },
    '@/components/freepro/FreeProHero': { default: () => null },
    '@/components/freepro/FreeProDownload': { default: () => null },
    '@/components/freepro/FreeProPlanCards': { default: () => null },
    '@/components/freepro/FreeProFaq': { default: () => null },
    '@/components/homepage/HomepageCrisis': { default: () => null },
    '@/components/Logo': { default: () => null }, '@/components/LoginPromptModal': {},
  };
  function load(path) {
    const source = readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { fileName: path, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } });
    const exports = {};
    vm.runInNewContext(outputText, {
      exports, window, document, URLSearchParams, AbortController, setTimeout,
      require(name) { assert.ok(name in mocks, name); return mocks[name]; },
      fetch(url, init) {
        if (url === '/api/stripe/subscription') return h.status();
        if (url === '/api/stripe/sync-checkout') {
          h.session = JSON.parse(init.body).sessionId;
          return h.sync();
        }
        if (url === '/api/stripe/portal') { h.portal = true; return Response.json({ url: '#manage' }); }
        if (url === '/api/stripe/checkout') { h.starts++; return h.start(); }
        throw Error(url);
      },
    });
    return exports;
  }
  const provider = mocks['@/components/ProProvider'] = load('components/ProProvider.tsx');
  const Page = load('app/pricing/page.tsx').default;
  function ReadStatus() {
    h.membership = provider.useProStatus();
    return React.createElement(Page);
  }
  h.render = () => act(async () => {
    root.render(React.createElement(provider.ProProvider, null, React.createElement(ReadStatus)));
  });
  h.text = () => document.body.textContent;
  await h.render();
  return h;
}

const success = '?checkout=success&session_id=cs_example';

test('annual paywall leads with the full annual charge and both plans remain selectable', async t => {
  const h = await render(t, '', () => { throw Error('unexpected checkout'); });
  await act(async () => h.membership.showPaywall('Membership'));
  const amount = document.querySelector('[class*="text-[48px]"]');
  assert.equal(amount?.textContent,'£49.99');
  assert.match(h.text(),/PER YEAR/);
  assert.match(h.text(),/Eligible new subscribers get 7 days free/);
  assert.ok(document.querySelector('a[href="/terms"]'));
  assert.ok(document.querySelector('a[href="/privacy"]'));
  const monthly = Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='MONTHLY');
  assert.ok(monthly);
  await act(async () => monthly.click());
  assert.equal(amount.textContent,'£6.99');
});

test('checkout waits for session verification and current Pro access, including a no-charge trial', async t => {
  let confirm, unlock;
  const h = await render(t, success, () => new Promise(resolve => { confirm = resolve; }));
  assert.equal(h.session, 'cs_example');
  assert.doesNotMatch(h.text(), /Subscription confirmed|Payment successful|Choose billing period/);
  h.status = () => new Promise(resolve => { unlock = resolve; });
  await act(async () => confirm(Response.json({ ok: true, status: 'trialing' })));
  assert.doesNotMatch(h.text(), /Subscription confirmed/);
  await act(async () => unlock(Response.json(pro)));
  assert.match(h.text(), /Subscription confirmed/);
  assert.doesNotMatch(h.text(), /Payment successful/);
  assert.equal(window.location.search, '');
});

test('an invalid session cannot claim success even with existing Pro access', async t => {
  const h = await render(t, success, async () => failure(), async () => Response.json(pro));
  assert.match(h.text(), /could not confirm/);
  assert.doesNotMatch(h.text(), /Subscription confirmed|Payment successful/);
});

test('a failed entitlement read cannot confirm a completed checkout', async t => {
  const h = await render(t, success, async () => Response.json({ ok: true, status: 'active' }), failure);
  assert.match(h.text(), /could not confirm/);
  assert.equal(h.membership.isPro, null);
  assert.doesNotMatch(h.text(), /Choose billing period|Subscription confirmed/);
});

test('failed and malformed refreshes preserve verified access only for the current account', async t => {
  const h = await render(t, '', undefined, async () => Response.json(pro));
  for (const read of [failure, () => Response.json({}), async () => { throw Error('offline'); }]) {
    h.status = read;
    await act(async () => { assert.equal((await h.membership.refreshSubscription()).isPro, null); });
    assert.equal(h.membership.isPro, true);
    assert.match(h.text(), /Manage subscription/);
  }
  let finish;
  h.status = () => new Promise(r => { finish = r; });
  const old = h.membership.refreshSubscription();
  h.user = { id: 'b' };
  h.status = failure;
  await h.render();
  await act(async () => { finish(Response.json(pro)); await old; });
  assert.equal(h.membership.isPro, null);
  assert.doesNotMatch(h.text(), /Manage subscription|Choose billing period/);
});

test('rapid clicks create a single pending checkout and failure releases the guard', async t => {
  const h = await render(t);
  let finish;
  h.start = () => new Promise(r => { finish = r; });
  const start = h.membership.startCheckout;
  const pending = start('annual');
  await start('annual');
  assert.equal(h.starts, 1);
  finish(failure());
  await pending;
  h.start = failure;
  await start('annual');
  assert.equal(h.starts, 2);
});

test('switching account during verification discards the previous checkout result', async t => {
  let finish;
  const h = await render(t, success, () => new Promise(resolve => { finish = resolve; }));
  h.user = { id: 'b' };
  h.sync = failure;
  await h.render();
  await act(async () => finish(Response.json({ ok: true, status: 'active' })));
  assert.doesNotMatch(h.text(), /Subscription confirmed/);
  assert.equal(h.membership.isPro, false);
});

test('unconfirmed checkout blocks billing choices and direct purchase attempts', async t => {
  const h = await render(t, success);
  assert.match(h.text(), /could not confirm/);
  assert.doesNotMatch(h.text(), /Choose billing period|Annual billing|Monthly billing/);
  await h.membership.startCheckout('monthly');
  assert.equal(h.starts, 0);
});

test('active account conflict refreshes access without exposing the API error', async t => {
  const h = await render(t);
  h.start = () => Response.json({ error: 'internal detail', code: 'already_subscribed' }, { status: 409 });
  h.status = () => Response.json(pro);
  await act(async () => h.membership.startCheckout('monthly'));
  assert.match(h.text(), /Manage subscription/);
  assert.deepEqual(h.messages, []);
});

test('past-due account opens existing customer portal without granting Pro', async t => {
  const h = await render(t);
  h.start = () => Response.json({ manage: true }, { status: 409 });
  await act(async () => h.membership.startCheckout('monthly'));
  assert.equal(h.portal, true);
  assert.equal(window.location.hash, '#manage');
  assert.equal(h.membership.isPro, false);
  assert.deepEqual(h.messages, []);
});
