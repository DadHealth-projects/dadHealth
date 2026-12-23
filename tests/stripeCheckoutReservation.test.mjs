import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as crypto from 'node:crypto';
import vm from 'node:vm';
import ts from 'typescript';

const exports = {};

vm.runInNewContext(ts.transpileModule(
  readFileSync(new URL('../src/lib/stripe/checkout-reservation.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
).outputText, {
  exports,
  require: name => {
    assert.equal(name, 'node:crypto');
    return crypto;
  },
});

const { reserveStripeCheckout } = exports;

function fixture() {
  const h = {
    row: null,
    sessions: new Map(),
    keys: new Map(),
    creates: 0,
    expires: 0,
  };

  const copy = x => x ? { ...x } : null;

  const admin = {
    from(table) {
      assert.equal(table, 'stripe_checkout_reservations');
      let update;
      const predicates = [];
      const select = () =>
        predicates.every(f => f(h.row)) ? copy(h.row) : null;

      return {
        upsert: async row => {
          h.row ??= copy(row);
          return { error: null };
        },
        select() { return this; },
        eq(k, v) {
          predicates.push(r => r?.[k] === v);
          return this;
        },
        is(k, v) {
          predicates.push(r => r?.[k] === v);
          return this;
        },
        update(patch) {
          update = patch;
          return this;
        },
        async single() {
          return { data: select(), error: null };
        },
        async maybeSingle() {
          if (update && select()) {
            Object.assign(h.row, update);
            return { data: copy(h.row), error: null };
          }
          if (update) return { data: null, error: null };
          return { data: select(), error: null };
        },
      };
    },
  };

  const stripe = {
    checkout: {
      sessions: {
        async create(params, { idempotencyKey }) {
          if (h.keys.has(idempotencyKey)) {
            if (h.conflict) {
              throw Object.assign(Error('busy'), {
                code: 'idempotency_key_in_use',
              });
            }
            return copy(h.keys.get(idempotencyKey));
          }

          const id = 'cs_' + ++h.creates;

          const session = {
            id,
            mode: 'subscription',
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            status: 'open',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            url: 'https://checkout.example/' + id,
            subscription: null,
          };

          h.sessions.set(id, session);
          h.keys.set(idempotencyKey, copy(session));

          if (h.onCreate) await h.onCreate(session);
          return copy(session);
        },

        async retrieve(id) {
          return copy(h.sessions.get(id));
        },

        async expire(id) {
          const s = h.sessions.get(id);
          if (h.beforeExpire) await h.beforeExpire(s);
          if (s.status !== 'open') throw Error('not open');

          h.expires++;
          s.status = 'expired';
          s.url = null;
          return copy(s);
        },
      },
    },
  };

  h.run = (price = 'price_month', terminal = []) =>
    reserveStripeCheckout(admin, stripe, 'owner', {
      mode: 'subscription',
      client_reference_id: 'owner',
      metadata: { supabase_user_id: 'owner' },
      line_items: [{ price, quantity: 1 }],
      success_url: 'https://example.test/pricing?checkout=success&session_id={CHECKOUT_SESSION_ID}',
    }, new Set(terminal));

  return h;
}

test('same plan concurrency publishes just one checkout URL', async () => {
  const h = fixture();
  const result = await Promise.all([h.run(), h.run()]);
  assert.equal(h.creates, 1);
  assert.equal(result[0].url, result[1].url);
});

test('different plans cannot publish two independently payable sessions', async () => {
  const h = fixture();
  const result = await Promise.all([h.run(), h.run('price_year')]);
  assert.equal(h.creates, 1);
  assert.equal(result.filter(x => x.url).length, 1);
  assert.equal(result.filter(x => x.pending).length, 1);
});

test('switching plans expires old session before creating a new one', async () => {
  const h = fixture();
  await h.run();
  const first = h.row.stripe_session_id;
  await h.run('price_year');
  assert.equal(h.sessions.get(first).status, 'expired');
  assert.equal(h.expires, 1);
  assert.equal(h.creates, 2);
});

test('expired checkout creates a new generation without returning old link', async () => {
  const h = fixture();
  const first = await h.run();
  h.sessions.get(h.row.stripe_session_id).status = 'expired';
  const next = await h.run();
  assert.notEqual(first.url, next.url);
  assert.equal(h.creates, 2);
});

test('payment completing during plan switch never opens a second checkout', async () => {
  const h = fixture();
  await h.run();

  h.beforeExpire = s => {
    s.status = 'complete';
    s.subscription = 'sub_active';
  };

  const next = await h.run('price_year');
  assert.match(next.url, /checkout=success/);
  assert.equal(h.creates, 1);
});

test('genuinely terminal previous subscription can start a new checkout', async () => {
  const h = fixture();
  await h.run();

  Object.assign(h.sessions.get(h.row.stripe_session_id), {
    status: 'complete',
    subscription: 'sub_ended',
  });

  assert.match((await h.run()).url, /checkout=success/);

  const next = await h.run('price_year', ['sub_ended']);
  assert.match(next.url, /cs_2$/);
  assert.equal(h.creates, 2);
});

test('late creator never publishes a link after reservation is superseded', async () => {
  const h = fixture();
  let release, entered;

  const gate = new Promise(r => release = r);
  const ready = new Promise(r => entered = r);

  h.onCreate = async s => {
    if (s.id === 'cs_1') {
      entered();
      await gate;
    }
  };

  const first = h.run();
  await ready;

  h.row.started_at = new Date(Date.now() - 61_000).toISOString();

  const second = await h.run('price_year');
  release();

  assert.equal((await first).pending, true);
  assert.match(second.url, /cs_2$/);
  assert.equal(h.row.stripe_session_id, 'cs_2');
});

test('Stripe in-progress idempotency conflict keeps the same reservation', async () => {
  const h = fixture();
  let release, entered;

  const gate = new Promise(r => release = r);
  const ready = new Promise(r => entered = r);

  h.onCreate = async () => {
    entered();
    await gate;
  };

  const first = h.run();
  await ready;

  h.conflict = true;
  const attempt = h.row.attempt_id;

  assert.equal((await h.run()).pending, true);
  assert.equal(h.row.attempt_id, attempt);

  release();
  assert.match((await first).url, /cs_1$/);
});
