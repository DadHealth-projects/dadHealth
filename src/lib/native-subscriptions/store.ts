import { billingCollectionEnabled, drainBillingTransitions, journalObservation } from '@/lib/analytics/billing';
import { createAdminSupabaseClient } from "@/utils/supabase/admin";
import { privacyOwnerRemoved, RemovedPrivacyOwnerError } from '@/lib/privacy/operations';

import { ACCESS_GRANTING_STATUSES, entitlementGrantsAccess, type SubscriptionEntitlementInput, type SubscriptionEntitlementRow, type SubscriptionProvider } from "./types";

type AdminClient = ReturnType<typeof createAdminSupabaseClient>;

export class SubscriptionOwnershipError extends Error {
  constructor() {
    super("This subscription is already linked to another Dad Health account");
    this.name = "SubscriptionOwnershipError";
  }
}

export async function upsertSubscriptionEntitlement(
  admin: AdminClient,
  input: SubscriptionEntitlementInput,
): Promise<string | null> {
  if (await privacyOwnerRemoved(admin, input.userId, input.provider, input.providerSubscriptionId)) throw new RemovedPrivacyOwnerError();
  const linked = input.provider === 'google' ? input.googleLinkedToken : undefined;
  if (linked && await privacyOwnerRemoved(admin, input.userId, 'google', linked, input.providerAccountId)) {
    throw new RemovedPrivacyOwnerError();
  }
  if (ACCESS_GRANTING_STATUSES.has(input.status) && !input.currentPeriodEnd) {
    throw new Error("Verified subscription expiry is required for Pro access");
  }
  const snapshot = {
    ...(linked ? { p_google_linked_token: linked } : {}),
    ...(linked && input.googleReplacementEffective ? { p_google_replacement_effective: true } : {}),
    p_user_id: input.userId,
    p_provider: input.provider,
    p_provider_subscription_id: input.providerSubscriptionId,
    p_provider_account_id: input.providerAccountId ?? null,
    p_latest_transaction_id: input.latestTransactionId ?? null,
    p_product_id: input.productId ?? null,
    p_plan: input.plan ?? null,
    p_status: input.status,
    p_current_period_end: input.currentPeriodEnd ?? null,
    p_trial_end: input.trialEnd ?? null,
    p_auto_renews: input.autoRenews ?? null,
    p_environment: input.environment,
    p_last_verified_at: input.lastVerifiedAt ?? new Date().toISOString(),
  };
  const evidence = input.provider === 'apple' ? input.cancellationEvidence ?? null : null;
  // Client audit A6: with billing collection on, the verified transition is journalled in the
  // same transaction as the snapshot, so a failure after the save cannot lose it.
  const journal = billingCollectionEnabled() ? journalObservation(input) : null;
  let { data: transition, error } = journal
    ? await admin.rpc('upsert_subscription_with_billing_journal', { p_snapshot: snapshot, p_evidence: evidence, p_journal: journal })
    : await admin.rpc('upsert_subscription_analytics_snapshot', { p_snapshot: snapshot, p_evidence: evidence });
  let journalInstalled = Boolean(journal);
  if (journal && error && ['PGRST202', '42883'].includes(String(error.code))) {
    // Journal SQL not installed yet: save exactly as before and collect nothing (never non-durably).
    journalInstalled = false;
    ({ data: transition, error } = await admin.rpc('upsert_subscription_analytics_snapshot', { p_snapshot: snapshot, p_evidence: evidence }));
  }
  const data = transition?.id;

  if (error) {
    if (error.code === "23505") throw new SubscriptionOwnershipError();
    throw error;
  }
  if (typeof data !== "string") throw new Error("Subscription entitlement was not saved");
  if (transition.ignored) return null;
  // Day-5 trial notice evidence: verified Apple and Google Play trials (migration 20261125100000).
  if ((input.provider === 'apple' || input.provider === 'google') && input.trialFacts) {
    // Notification evidence cannot turn an accepted purchase/restore into failure.
    // Missing/conflicting evidence skips the notice and is operationally visible.
    try {
      const recorded = await admin.rpc('record_notification_trial', {
        p_subscription_id: data, p_user_id: input.userId,
        p_transaction_id: input.trialFacts.transactionId,
        p_started_at: input.trialFacts.startedAt, p_ends_at: input.trialFacts.endsAt,
        p_environment: input.environment,
      });
      if (recorded.error) console.warn('[notifications/trial] evidence not recorded', { code: recorded.error.code });
    } catch { console.warn('[notifications/trial] evidence recording unavailable'); }
  }
  // Billing facts come only from the journal (verified previous state saved with the snapshot);
  // the account's separate billing choice is checked when each fact is recorded. A stale or
  // replayed update is not journalled, so it never fabricates a transition. Draining also
  // retries this owner's earlier rows, and never throws into the verified save.
  if (journal && !journalInstalled) console.warn('[analytics]', { stage: 'billing_journal', code: 'journal_not_installed' });
  if (journal && transition?.journalFailed) console.warn('[analytics]', { stage: 'billing_journal', code: 'journal_failed' });
  if (journalInstalled) {
    try {
      await drainBillingTransitions(admin, input.userId);
    } catch {
      console.warn('[analytics]', {
        stage: 'billing_journal',
        code: 'recovery_unavailable',
      });
    }
  }
  return data;
}

export async function registerGoogleAccountLink(
  admin: AdminClient,
  userId: string,
  accountReference: string,
): Promise<void> {
  const { error } = await admin.rpc("register_subscription_account_link", {
    p_user_id: userId,
    p_provider: "google",
    p_account_reference: accountReference,
  });
  if (error) {
    if (error.code === "23505") throw new SubscriptionOwnershipError();
    throw error;
  }
}

export async function findSubscriptionEntitlement(
  admin: AdminClient,
  provider: SubscriptionProvider,
  providerSubscriptionId: string,
): Promise<SubscriptionEntitlementRow | null> {
  const { data, error } = await admin
    .from("subscription_entitlements")
    .select("*")
    .eq("provider", provider)
    .eq("provider_subscription_id", providerSubscriptionId)
    .maybeSingle();
  if (error) throw error;
  return (data as SubscriptionEntitlementRow | null) ?? null;
}

export async function findGoogleAccountOwner(
  admin: AdminClient,
  accountReference: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from("subscription_account_links")
    .select("user_id")
    .eq("provider", "google")
    .eq("account_reference", accountReference)
    .maybeSingle();
  if (error) throw error;
  return typeof data?.user_id === "string" ? data.user_id : null;
}

export interface SubscriptionSummary {
  isPro: boolean;
  status: string | null;
  primaryProvider: SubscriptionProvider | "manual" | null;
  activeProviders: SubscriptionProvider[];
  plan: "monthly" | "annual" | null;
  productId: string | null;
  currentPeriodEnd: string | null;
  canPurchase: boolean;
  managementProvider: SubscriptionProvider | null;
  managementProductId: string | null;
}

export async function getCanonicalWeekStart(admin: AdminClient, userId: string): Promise<string> {
  const { data, error } = await admin
    .from("dad_score_history_view")
    .select("week_start")
    .eq("user_id", userId)
    .order("week_start", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (typeof data?.week_start !== "string") throw new Error("Canonical score week is unavailable");
  return data.week_start;
}

export async function getCurrentWeekFreezeState(admin: AdminClient, userId: string) {
  const weekStart = await getCanonicalWeekStart(admin, userId);
  const { data, error } = await admin
    .from("user_streak_freezes")
    .select("missed_date")
    .eq("user_id", userId)
    .eq("week_start", weekStart)
    .maybeSingle();
  if (error) throw error;
  const freezeUsedThisWeek = Boolean(data);
  return { freezeUsedThisWeek, freezesRemaining: freezeUsedThisWeek ? 0 : 1 };
}

function databaseBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

// For formerly Free operations only. The database controls the cutover.
export async function canUseMemberFeatures(admin: AdminClient, userId: string): Promise<boolean> {
  const { data, error } = await admin.rpc("member_feature_access", { p_user_id: userId });
  if (error || typeof data !== "boolean") throw new Error("Membership verification unavailable");
  return data;
}

export function hasUnresolvedPayment(item: Pick<SubscriptionEntitlementRow, "status" | "current_period_end" | "auto_renews">) {
  if (!ACCESS_GRANTING_STATUSES.has(item.status)) {
    return !["expired", "revoked", "canceled", "incomplete_expired"].includes(item.status);
  }
  const end = Date.parse(item.current_period_end ?? "");
  return !Number.isFinite(end) || (item.auto_renews === true && end <= Date.now());
}

export async function getSubscriptionSummary(
  admin: AdminClient,
  userId: string,
): Promise<SubscriptionSummary> {
  const [
    { data: profile, error: profileError },
    { data: rows, error: entitlementsError },
    { data: canonicalProAccess, error: accessError },
  ] =
    await Promise.all([
      admin
        .from("user_profile")
        .select("manual_pro_grant,stripe_customer_id")
        .eq("user_id", userId)
        .maybeSingle(),
      admin.from("subscription_entitlements").select("*").eq("user_id", userId),
      admin.rpc("user_has_pro_access", { p_user_id: userId }),
    ]);

  if (profileError) throw profileError;
  if (entitlementsError) throw entitlementsError;
  if (accessError) throw accessError;

  if (typeof canonicalProAccess !== "boolean" || !Array.isArray(rows)) {
    throw new Error("Membership verification unavailable");
  }

  const entitlements = rows as SubscriptionEntitlementRow[];
  const active = entitlements
    .filter((item) => entitlementGrantsAccess(item))
    .sort((left, right) => {
      const leftEnd = left.current_period_end ? Date.parse(left.current_period_end) : Number.MAX_SAFE_INTEGER;
      const rightEnd = right.current_period_end ? Date.parse(right.current_period_end) : Number.MAX_SAFE_INTEGER;
      return rightEnd - leftEnd;
    });
  const manual = databaseBoolean(profile?.manual_pro_grant);
  const unresolved = entitlements.some(hasUnresolvedPayment);
  const primary = active[0] ?? null;
  // The database predicate is also used by authoritative streak processing.
  // Keep this server summary as the shared resolver for API and UI consumers.
  const isPro = canonicalProAccess === true;
  // Keep management separate from access. Prefer unresolved billing over history.
  const history = !isPro && !primary ? [...entitlements].sort((a, b) =>
    (Date.parse(b.last_verified_at ?? '') || 0) - (Date.parse(a.last_verified_at ?? '') || 0)) : [];
  const target = primary ?? history.find(hasUnresolvedPayment) ?? history[0];
  const customer = profile?.stripe_customer_id;
  const managementProvider = target?.provider === 'stripe'
    ? customer && (!target.provider_account_id || target.provider_account_id === customer) ? 'stripe' : null
    : target?.provider ?? null;

  return {
    isPro,
    managementProvider,
    managementProductId: managementProvider === 'google' ? target?.product_id ?? null : null,
    status: primary?.status ?? (manual ? "manual" : null),
    primaryProvider: primary?.provider ?? (manual ? "manual" : null),
    activeProviders: [...new Set(active.map((item) => item.provider))],
    plan: primary?.plan ?? null,
    productId: primary?.product_id ?? null,
    currentPeriodEnd: primary?.current_period_end ?? null,
    canPurchase: !isPro && !unresolved && !manual && !primary,
  };
}
