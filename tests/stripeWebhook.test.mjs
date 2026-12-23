import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(
  new URL('../src/app/api/stripe/webhook/route.ts', import.meta.url),
  'utf8'
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true
  }
}).outputText;

async function execute(type, status, options = {}) {
  const writes = [];
  let paymentCalls = 0;
  let retrievals = 0;

  const sub = {
    id: 'sub_test',
    customer: 'cus_test',
    metadata: { supabase_user_id: 'user_test' },
    status,
    cancel_at_period_end: false
  };

  const object = type.startsWith('checkout.')
    ? {
        mode: 'subscription',
        customer: 'cus_test',
        subscription: 'sub_test',
        metadata: sub.metadata
      }
    : { subscription: 'sub_test' };

  const mocks = {
    '@/lib/safeError': { safeError: String },
    '@/lib/analytics/provider-evidence': {
      stripePaidEvidence() {
        paymentCalls++;
        return { transactionId: 'invoice_test' };
      }
    },
    'next/server': {
      NextResponse: {
        json: (body, init) => ({
          body, status: init?.status ?? 200
        })
      }
    },
    stripe: {},
    '@/lib/stripe/verified-fields': {
      subscriptionPeriodEnd: () => '2027-01-01T00:00:00Z',
      invoiceSubscriptionId: invoice => invoice.subscription
    },
    '@/lib/stripe/server': {
      getStripe: () => ({
        webhooks: {
          constructEvent() {
            if (options.invalidSignature) throw Error('Invalid');
            return { type, data: { object } };
          }
        },
        subscriptions: {
          async retrieve() {
            retrievals++;
            if (options.providerFailure) throw Error('Unavailable');
            return sub;
          }
        }
      })
    },
    '@/lib/stripe/sync-user-profile': {
      syncUserProfile: async (owner, data) =>
        writes.push({ owner, ...data })
    },
    '@/lib/privacy/operations': {
      privacyOwnerRemoved: async () => !!options.removed,
      RemovedPrivacyOwnerError: class extends Error {}
    },
    '@/utils/supabase/admin': {
      createAdminSupabaseClient: () => ({})
    }
  };

  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require(name) {
      if (!(name in mocks)) throw Error(`Unexpected import: ${name}`);
      return mocks[name];
    },
    process: { env: { STRIPE_WEBHOOK_SECRET: 'test_only' } },
    console: { error() {} }
  });

  const response = await exports.POST({
    text: async () => '{}',
    headers: { get: () => 'test_signature' }
  });

  return { response, writes, paymentCalls, retrievals };
}

test('failed payment reconciles status without paid evidence', async () => {
  const r = await execute('invoice.payment_failed', 'past_due');
  assert.equal(r.response.status, 200);
  assert.equal(r.retrievals, 1);
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].subscription_status, 'past_due');
  assert.equal(r.paymentCalls, 0);
  assert.equal('verifiedPayment' in r.writes[0], false);
});

test('successful renewal preserves verified payment evidence', async () => {
  const r = await execute('invoice.paid', 'active');
  assert.equal(r.response.status, 200);
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].subscription_status, 'active');
  assert.equal(r.paymentCalls, 1);
  assert.equal(r.writes[0].verifiedPayment.transactionId, 'invoice_test');
});

test('late failed event uses current provider status', async () => {
  const r = await execute('invoice.payment_failed', 'active');
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].subscription_status, 'active');
  assert.equal(r.paymentCalls, 0);
});

test('async checkout success reconciles subscription', async () => {
  const r = await execute(
    'checkout.session.async_payment_succeeded', 'active'
  );
  assert.equal(r.response.status, 200);
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].owner, 'user_test');
  assert.equal(r.writes[0].subscription_status, 'active');
});

test('removed account cannot regain entitlement', async () => {
  const r = await execute(
    'invoice.payment_failed', 'past_due', { removed: true }
  );
  assert.equal(r.response.status, 200);
  assert.equal(r.writes.length, 0);
});

test('provider failure returns retryable webhook error', async () => {
  const r = await execute(
    'invoice.payment_failed', 'past_due', { providerFailure: true }
  );
  assert.equal(r.response.status, 500);
  assert.equal(r.writes.length, 0);
});

test('invalid signature cannot update subscription', async () => {
  const r = await execute(
    'invoice.payment_failed', 'past_due', { invalidSignature: true }
  );
  assert.equal(r.response.status, 400);
  assert.equal(r.retrievals, 0);
  assert.equal(r.writes.length, 0);
});
