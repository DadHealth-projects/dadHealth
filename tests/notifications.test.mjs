import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("OneSignal uses the current API with platform-correct routing", async () => {
  const sender = await source("src/lib/notifications/onesignal.ts");

  for (const expected of [
    "https://api.onesignal.com/notifications",
    "Authorization: `Key ${apiKey}`",
    'target_channel: "push"',
    "include_aliases: { external_id: [args.externalUserId] }",
    "web_url:",
    "idempotency_key:",
    "data:",
  ]) {
    assert.ok(sender.includes(expected), `Missing current OneSignal field: ${expected}`);
  }

  for (const legacy of ["api/v1/notifications", "include_external_user_ids", "Basic ${apiKey}"]) {
    assert.equal(sender.includes(legacy), false, `Legacy OneSignal field remains: ${legacy}`);
  }
});

test("OneSignal targets distinct recipients and preserves payload and idempotency", async () => {
  const sender = await source("src/lib/notifications/onesignal.ts");
  const { outputText } = ts.transpileModule(sender, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const requests = [];
  const exports = {};
  // Isolated globals: no real credentials, network fetch, or module imports.
  runInNewContext(outputText, {
    exports,
    process: { env: {
      ONESIGNAL_APP_ID: "test-app",
      ONESIGNAL_REST_API_KEY: "test-key",
      NEXT_PUBLIC_SITE_URL: "https://example.test/",
    } },
    AbortSignal,
    console: { info() {} },
    fetch: async (url, options) => {
      requests.push({ url, ...options, body: JSON.parse(options.body) });
      return { ok: true, text: async () => JSON.stringify({ id: "test-message" }) };
    },
  });

  for (const recipient of ["recipient-a", "recipient-b"]) {
    const payload = {
      type: "weekly_score",
      heading: `Report for ${recipient}`,
      content: `Score for ${recipient}`,
      link: "/progress",
      data: { score: 72, marker: recipient },
    };
    const idempotencyKey = `claim-${recipient}`;
    const result = await exports.sendOneSignalToExternalUserId({
      externalUserId: recipient, payload, idempotencyKey,
    });
    assert.equal(result.id, "test-message");
    const request = requests.at(-1);
    assert.equal(request.url, "https://api.onesignal.com/notifications");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.Authorization, "Key test-key");
    assert.equal(Object.hasOwn(request.body, "include_subscription_ids"), false);
    assert.deepEqual(request.body, {
      app_id: "test-app",
      target_channel: "push",
      include_aliases: { external_id: [recipient] },
      headings: { en: payload.heading },
      contents: { en: payload.content },
      web_url: `https://example.test${payload.link}`,
      idempotency_key: idempotencyKey,
      data: { type: payload.type, link: payload.link, ...payload.data },
    });
  }
  assert.equal(requests.length, 2);
});

test("notification delivery is finalized only after OneSignal succeeds", async () => {
  const delivery = await source("src/lib/notifications/delivery.ts");
  const sendIndex = delivery.indexOf("await sendOneSignalToExternalUserId");
  const completeIndex = delivery.indexOf('rpc("complete_notification_delivery"');

  assert.ok(sendIndex >= 0);
  assert.ok(completeIndex > sendIndex);
});

test("notification claims are concurrency-safe and service-role-only", async () => {
  const schema = await source("supabase/schema.sql");

  assert.match(schema, /pg_advisory_xact_lock/);
  assert.match(schema, /revoke all on function public\.claim_notification_delivery[\s\S]*from public, anon, authenticated/);
  assert.match(schema, /grant execute on function public\.claim_notification_delivery[\s\S]*to service_role/);
  assert.match(schema, /drop function if exists public\.log_notification_if_allowed/);
});

test("event-driven notifications use per-record claim identities", async () => {
  const [schema, delivery, events, dispatch, regression] = await Promise.all([
    source("supabase/schema.sql"),
    source("src/lib/notifications/delivery.ts"),
    source("src/app/api/notifications/events/route.ts"),
    source("src/app/api/notifications/dispatch/route.ts"),
    source("supabase/tests/notification_claims_test.sql"),
  ]);

  for (const sql of [schema]) {
    assert.match(sql, /event_key/);
    assert.match(sql, /notification_delivery_claims\(user_id, type, local_day, event_key\)/);
    assert.match(sql, /pg_advisory_xact_lock/);
    assert.match(sql, /reserved_today \+ legacy_sent_today >= 3/);
    assert.match(sql, /event_key = claim_event_key/);
    assert.match(sql, /return existing_claim\.id/);
    assert.match(sql, /p_timezone,\s*'scheduled'/);
    assert.match(sql, /claim_notification_delivery\(uuid, text, text, text\)/);
  }
  assert.match(schema, /event_key text not null default 'scheduled'/);

  assert.match(delivery, /p_event_key: args\.eventKey\?\.trim\(\) \|\| "scheduled"/);
  assert.match(delivery, /idempotencyKey: claimId/);
  assert.match(events, /type: "community_reply",\s*eventKey: comment\.id/);
  assert.doesNotMatch(events, /type: "co_parent_event_added",\s*eventKey: event\.id/);
  assert.match(dispatch, /type: "present_dad_mode_complete",[\s\S]*eventKey: session\.id/);

  for (const scenario of [
    "comment A receives a delivery claim",
    "comment B on the same day receives a delivery claim",
    "a completed retry of comment A is skipped as a duplicate",
    "a fourth eligible notification is skipped by the daily cap",
    "the scheduled wrapper does not duplicate its notification period",
    "an incomplete retry receives the original claim ID",
  ]) {
    assert.ok(regression.includes(scenario), `Missing SQL regression scenario: ${scenario}`);
  }
});

test("temporary notification skip diagnostics are removed", async () => {
  const events = await source("src/app/api/notifications/events/route.ts");

  assert.equal(events.includes("EventSkipReason"), false);
  assert.equal(events.includes("[notifications/events] Delivery skipped"), false);
  assert.equal(events.includes("rate_limit_unknown"), false);
});

test("Present Dad uses server-owned timing, actual elapsed duration and full-session notifications", async () => {
  const timing = await source("supabase/migrations/20260928150000_change08_present_dad_and_circle_descriptions.sql");
  const dispatch = await source("src/app/api/notifications/dispatch/route.ts");

  assert.match(timing, /new\.started_at := statement_timestamp\(\)/);
  assert.match(timing, /new\.ends_at := new\.started_at \+ interval '60 minutes'/);
  assert.match(timing, /new\.ends_at is distinct from old\.ends_at/);
  assert.match(timing, /ended_at := statement_timestamp\(\)/);
  assert.match(timing, /elapsed_seconds := greatest\(0, least\(3600, floor\(extract\(epoch from \(ended_at - old\.started_at\)\)\)::integer\)\)/);
  assert.match(timing, /new\.completed_duration_seconds := elapsed_seconds/);
  assert.match(timing, /public\.present_dad_session_counts_toward_score\(elapsed_seconds\)/);
  assert.match(timing, /Finished Present Dad session results cannot be changed/);

  assert.match(dispatch, /\.eq\("status", "active"\)[\s\S]*\.lte\("ends_at", nowIso\)/);
  assert.match(dispatch, /\.gte\('completed_duration_seconds', 3600\)/);
});

test("Weekly Challenge notification is skipped when no active challenge exists", async () => {
  const dispatch = await source("src/app/api/notifications/dispatch/route.ts");

  assert.match(
    dispatch,
    /if \(type === "weekly_challenge"\)[\s\S]*?weeklyChallenge = await cachedChallenge;[\s\S]*?if \(!weeklyChallenge\) \{[\s\S]*?skipped \+= 1;[\s\S]*?continue;/,
  );
});

test("weekly reports use the saved-report dispatcher without changing Monday challenge cadence", async () => {
  const dispatch = await source("src/app/api/notifications/dispatch/route.ts");
  assert.match(dispatch, /dispatchWeeklyReports\(admin/);
  assert.match(dispatch, /if \(\[[^\]]*['"]weekly_score['"][^\]]*\]\.includes\(type\)\) continue;/);
  assert.equal(dispatch.includes('computeWeeklyScore'), false);
  assert.match(dispatch, /type === "weekly_challenge"\) \{\s*due = localDow === 1/);
  // Behavioural release, quiet-hours and payload cases live in weeklyReportDispatch.test.mjs.
});

test("meal plan generation and saved reads use canonical Pro access", async () => {
  const route = await source("src/app/api/generate-meal-plan/route.ts");

  assert.match(route, /getSubscriptionSummary\(createAdminSupabaseClient\(\), user\.id\)/);
  assert.match(route, /if \(!isPro\)[\s\S]*?status: 403/);
  const getHandler = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
  assert.ok(getHandler.indexOf("if (!isPro)") < getHandler.indexOf(".from('meal_plans')"));
});
test("notification environment and database setting names stay aligned", async () => {
  const envExample = await source(".env.local.example");
  const schema = await source("supabase/schema.sql");

  for (const variable of [
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_SITE_URL",
    "NEXT_PUBLIC_ONESIGNAL_APP_ID",
    "ONESIGNAL_APP_ID",
    "ONESIGNAL_REST_API_KEY",
    "CRON_SECRET",
    "NOTIFICATION_WEBHOOK_SECRET",
  ]) {
    assert.match(envExample, new RegExp(`^${variable}=`, "m"), `Missing environment name: ${variable}`);
  }

  for (const setting of [
    "app.settings.notification_dispatch_url",
    "app.settings.cron_secret",
    "app.settings.notification_webhook_url",
    "app.settings.notification_webhook_secret",
  ]) {
    assert.ok(schema.includes(setting), `Missing database setting: ${setting}`);
  }
});

test("event delivery has database, server, and provider diagnostics", async () => {
  const [schema, events, dispatch, delivery, oneSignal] = await Promise.all([
    source("supabase/schema.sql"),
    source("src/app/api/notifications/events/route.ts"),
    source("src/app/api/notifications/dispatch/route.ts"),
    source("src/lib/notifications/delivery.ts"),
    source("src/lib/notifications/onesignal.ts"),
  ]);

  assert.match(schema, /Queued notification event type/);
  assert.match(schema, /Queued notification dispatch pg_net request/);
  assert.match(events, /\[notifications\/events\] Event received/);
  assert.match(dispatch, /\[notifications\/dispatch\] Run started/);
  assert.match(delivery, /\[notifications\/delivery\] Sending claimed notification/);
  assert.match(oneSignal, /\[notifications\/onesignal\] Message accepted/);
});

test("OneSignal aborts a stalled request after 10 seconds", async () => {
  const sender = await source("src/lib/notifications/onesignal.ts");
  const { outputText } = ts.transpileModule(sender, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const exports = {};
  const controller = new AbortController();
  let timeoutMs;
  let requestSignal;

  runInNewContext(outputText, {
    exports,
    process: { env: {
      ONESIGNAL_APP_ID: "test-app",
      ONESIGNAL_REST_API_KEY: "test-key",
      NEXT_PUBLIC_SITE_URL: "https://example.invalid",
    } },
    console: { info() {} },
    AbortSignal: {
      timeout(ms) {
        timeoutMs = ms;
        return controller.signal;
      },
    },
    fetch: async (_url, options) => {
      requestSignal = options.signal;
      if (!requestSignal) throw new Error("Missing timeout signal");

      return new Promise((resolve, reject) => {
        requestSignal.addEventListener("abort", () => {
          reject(requestSignal.reason);
        }, { once: true });

        controller.abort(new Error("Synthetic timeout"));
      });
    },
  });

  await assert.rejects(
    exports.sendOneSignalToExternalUserId({
      externalUserId: "synthetic-recipient",
      idempotencyKey: "synthetic-claim",
      payload: {
        type: "community_reply",
        heading: "Test",
        content: "Test notification",
        link: "/community",
      },
    }),
    /Synthetic timeout/
  );

  assert.equal(timeoutMs, 10000);
  assert.equal(requestSignal, controller.signal);
  assert.equal(requestSignal.aborted, true);
});
