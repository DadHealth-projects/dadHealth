import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function load(file, mocks = {}, env = {}) {
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, process: { env }, URL, require(name) {
    assert.ok(name in mocks, name);
    return mocks[name];
  } });
  return exports;
}

const monthly = { id: 'price_month', active: true, recurring: { interval: 'month', interval_count: 1 } };
const annual = { id: 'price_year', active: true, recurring: { interval: 'year', interval_count: 1 } };

function fixture(route = 'checkout') {
  const h = {
    user: { id: 'owner', email: 'user@example.invalid' }, customer: 'cus_saved',
    history: [], live: [], keys: [], allowed: true, price: monthly, prices: [], created: [], synced: [],
    session: {
      mode: 'subscription', status: 'complete', payment_status: 'no_payment_required',
      customer: 'cus_saved', client_reference_id: 'owner',
      subscription: { id: 'sub_one', customer: 'cus_saved', metadata: { supabase_user_id: 'owner' },
        status: 'trialing', current_period_end: 2100000000, trial_end: 2100000000 },
    },
  };
  const env = { STRIPE_SECRET_KEY: 'fixture', NEXT_PUBLIC_SUPABASE_URL: 'fixture',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture', STRIPE_PRICE_PRO_MONTHLY: 'price_month', STRIPE_PRICE_PRO_ANNUAL: 'prod_year' };
  const stripe = {
    subscriptions: { list: ({ customer }) => { assert.equal(customer, h.customer); return h.live; } },
    products: { retrieve: async () => ({ default_price: h.price }) },
    prices: { retrieve: async () => h.price, list: async () => ({ data: h.prices }) },
    checkout: { sessions: {
      create: async (data, options) => { h.keys.push(options?.idempotencyKey); h.created.push(data); return { url: 'https://example.invalid/' }; },
      retrieve: async () => h.session,
    } },
  };
  const admin = { from(table) {
      if (table === 'subscription_entitlements') return {
        select() { return this; },
        eq(field, owner) { assert.equal(field, 'user_id'); assert.equal(owner, 'owner'); return this; },
        order: async () => ({ data: h.history, error: h.historyError }),
      };
      assert.equal(table, 'user_profile'); return this;
    },
    select() { return this; },
    eq(field, owner) { assert.equal(field, 'user_id'); assert.equal(owner, 'owner'); return this; },
    maybeSingle: async () => ({ data: { stripe_customer_id: h.customer, stripe_subscription_id: h.previous }, error: h.error }),
  };
  const { POST } = load('app/api/stripe/' + route + '/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/safeError': { safeError: () => 'fixture' },
    '@/lib/site-url': { getSiteUrl: () => 'https://example.invalid' },
    '@/utils/supabase/server': { createServerSupabaseClient: async () => ({
      auth: { getUser: async () => ({ data: { user: h.user } }) },
    }) },
    '@/utils/supabase/admin': { createAdminSupabaseClient: () => admin },
    '@/lib/native-subscriptions/store': { hasUnresolvedPayment: row => row.status === 'past_due', getSubscriptionSummary: async (client, owner) => {
      assert.equal(client, admin); assert.equal(owner, 'owner');
      return { canPurchase: h.allowed && (!h.unresolved || (h.acceptSync && h.synced.length > 0)), isPro: !h.allowed };
    } },
    '@/lib/stripe/checkout-reservation': {
      reserveStripeCheckout: async (client, provider, owner, params, terminal) => {
        assert.equal(client, admin);
        assert.equal(provider, stripe);
        assert.equal(owner, 'owner');
        (h.reservations ??= []).push({ params, terminal: [...terminal] });
        if (h.pending) return { pending: true };
        return provider.checkout.sessions.create(params);
      },
    },
    '@/lib/stripe/subscription': load('lib/stripe/subscription.ts'),
    '@/lib/stripe/server': { getStripe: () => stripe },
    '@/lib/stripe/config': load('lib/stripe/config.ts', {}, env),
    '@/lib/stripe/verified-fields': load('lib/stripe/verified-fields.ts'),
    '@/lib/stripe/sync-user-profile': { syncUserProfile: async (owner, fields) => h.synced.push({ owner, fields }) },
  }, env);
  h.post = (plan = 'monthly') => POST({ headers: new Headers(), json: async () =>
    ({ plan, sessionId: 'cs_test', customer: 'cus_ignored' }) });
  return h;
}

test('checkout requires authentication and canonical purchase permission', async () => {
  const h = fixture();
  h.allowed = false;
  assert.equal((await h.post()).status, 409);
  h.user = null;
  assert.equal((await h.post()).status, 401);
  assert.equal(h.created.length, 0);
});

test('checkout reuses only the linked customer and keeps the configured trial', async () => {
  const h = fixture();
  assert.equal((await h.post()).status, 200);
  assert.equal(h.created[0].customer, 'cus_saved');
  assert.equal('customer_email' in h.created[0], false);
  assert.equal(h.created[0].subscription_data.trial_period_days, 7);
  assert.equal(h.created[0].subscription_data.metadata.supabase_user_id, 'owner');
  h.customer = null;
  assert.equal((await h.post()).status, 200);
  assert.equal(h.created[1].customer_email, h.user.email);
  assert.equal('customer' in h.created[1], false);
  h.error = Error('unavailable');
  assert.equal((await h.post()).status, 500);
  assert.equal(h.created.length, 2);
});

test('direct prices reject incorrect cadence, inactive, multi-month and one-time prices', async () => {
  const h = fixture();
  for (h.price of [annual, { ...monthly, active: false }, { ...monthly, recurring: null },
    { ...monthly, recurring: { interval: 'month', interval_count: 3 } }]) {
    assert.equal((await h.post()).status, 503);
  }
  assert.equal(h.created.length, 0);
});

test('annual product defaults and fallback prices must match yearly billing', async () => {
  const h = fixture();
  assert.equal((await h.post('annual')).status, 503);
  h.prices = [monthly, annual];
  assert.equal((await h.post('annual')).status, 200);
  assert.equal(h.created[0].line_items[0].price, annual.id);
  h.prices = [];
  h.price = annual;
  assert.equal((await h.post('annual')).status, 200);
  assert.equal(h.created[1].line_items[0].price, annual.id);
});

test('sync rejects open, expired, unpaid and foreign sessions before writing', async () => {
  for (const patch of [{ status: 'open' }, { status: 'expired' }, { payment_status: 'unpaid' },
    { client_reference_id: 'other' }, { metadata: { supabase_user_id: 'other' } }, { customer: 'cus_other' }]) {
    const h = fixture('sync-checkout');
    Object.assign(h.session, patch);
    assert.ok([403, 422].includes((await h.post()).status));
    assert.equal(h.synced.length, 0);
  }
  const h = fixture('sync-checkout');
  h.session.subscription.metadata.supabase_user_id = 'other';
  assert.equal((await h.post()).status, 403);
  assert.equal(h.synced.length, 0);
});

test('sync preserves trial end and verifies paid subscriptions', async () => {
  const h = fixture('sync-checkout');
  assert.deepEqual(await (await h.post()).json(), { ok: true, status: 'trialing' });
  assert.equal(h.synced[0].owner, 'owner');
  assert.equal(h.synced[0].fields.trial_end, new Date(2100000000000).toISOString());
  h.session.payment_status = 'paid';
  Object.assign(h.session.subscription, { status: 'active', trial_end: null });
  assert.deepEqual(await (await h.post()).json(), { ok: true, status: 'active' });
  assert.equal(h.synced[1].fields.subscription_status, 'active');
  assert.equal(h.synced[1].fields.trial_end, null);
});

test('a completed checkout cannot confirm an expired or inactive subscription', async () => {
  const h = fixture('sync-checkout');
  h.session.subscription.status = 'past_due';
  assert.equal((await (await h.post()).json()).ok, false);
  Object.assign(h.session.subscription, { status: 'active', current_period_end: 1000 });
  assert.equal((await (await h.post()).json()).ok, false);
});

test('past-due snapshots and pending Stripe renewals route to management without checkout', async () => {
  for (const key of ['history', 'live']) {
    const h = fixture();
    h[key] = [{ id: 'sub_existing', provider: 'stripe', status: 'past_due' }];
    const response = await h.post();
    assert.equal(response.status, 409);
    assert.equal((await response.json()).manage, true);
    assert.equal(h.created.length, 0);
  }
});

test('previous subscriptions receive paid checkout terms across providers and legacy history', async () => {
  for (const provider of ['stripe', 'apple', 'google', 'legacy', 'live']) {
    const h = fixture();
    if (provider === 'legacy') h.previous = 'sub_legacy';
    else if (provider === 'live') h.live = [{ id: 'sub_old', status: 'canceled' }];
    else h.history = [{ id: 'old', provider, status: 'canceled' }];
    assert.equal((await h.post()).status, 200);
    const session = h.created[0];
    assert.equal('trial_period_days' in session.subscription_data, false);
    assert.match(session.custom_text.submit.message, /no free trial/i);
    assert.match(session.custom_text.submit.message, /today/i);
  }
});

test('unknown subscription history cannot start a checkout', async () => {
  const h = fixture();
  h.historyError = Error('unavailable');
  assert.equal((await h.post()).status, 500);
  assert.equal(h.created.length, 0);
});

test('checkout delegates account-wide session coordination and handles pending attempts', async () => {
  const h = fixture();
  h.pending = true;
  const response = await h.post();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { pending: true });
  assert.equal(h.created.length, 0);

  h.pending = false;
  h.live = [{ id: 'sub_old', status: 'canceled' }];
  assert.equal((await h.post()).status, 200);
  assert.deepEqual(h.reservations.at(-1).terminal, ['sub_old']);
  assert.equal('trial_period_days' in h.reservations.at(-1).params.subscription_data, false);
});

test('incomplete, unpaid and paused subscriptions must be resolved before a new checkout', async () => {
  for (const status of ['incomplete', 'unpaid', 'paused']) {
    const h = fixture();
    h.live = [{ id: 'sub_existing', status }];
    const response = await h.post();
    assert.equal(response.status, 409);
    assert.equal((await response.json()).manage, true);
    assert.equal(h.created.length, 0);
  }
});

test('unresolved native billing blocks Stripe without losing past-due portal recovery', async () => {
  const h = fixture();
  h.unresolved = true;
  assert.equal((await h.post()).status, 409);
  assert.equal(h.reservations, undefined);
  h.history = [{provider:'stripe',status:'past_due'}];
  assert.equal((await (await h.post()).json()).manage, true);
});

test('only verified terminal Stripe history and a fresh positive purchase decision clear stale billing', async () => {
  for (const scenario of ['verified','wrongOwner','notPersisted','absent','retrying']) {
    const h = fixture();
    h.unresolved = true;
    h.acceptSync = scenario !== 'notPersisted';
    h.history = [{id:'row',provider:'stripe',provider_subscription_id:'sub_old',provider_account_id:h.customer,status:'past_due'}];
    h.live = scenario === 'absent' ? [] : [{id:'sub_old',customer:h.customer,
      metadata:{supabase_user_id:scenario === 'wrongOwner' ? 'other' : 'owner'},
      status:scenario === 'retrying' ? 'past_due' : 'canceled'}];
    const response=await h.post();
    assert.equal(response.status,scenario === 'verified' ? 200 : 409,scenario);
    assert.equal(h.created.length,Number(scenario === 'verified'));
    assert.equal(h.synced.length,Number(['verified','notPersisted'].includes(scenario)));
    if (h.created.length) assert.equal('trial_period_days' in h.created[0].subscription_data,false);
  }
});
