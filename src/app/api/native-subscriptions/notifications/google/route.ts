import { NextResponse } from "next/server";

import { DAD_HEALTH_ANDROID_PACKAGE } from "@/lib/native-subscriptions/config";
import { acknowledgeGooglePurchase, googlePurchaseCompleted, googleEntitlementInput, verifyGooglePurchase, verifyGoogleRtdnIdentity } from "@/lib/native-subscriptions/google";
import { claimProviderEvent, completeProviderEvent, failProviderEvent } from "@/lib/native-subscriptions/provider-events";
import { findGoogleAccountOwner, findSubscriptionEntitlement, upsertSubscriptionEntitlement } from "@/lib/native-subscriptions/store";
import { createAdminSupabaseClient } from "@/utils/supabase/admin";
import { privacyOwnerRemoved, RemovedPrivacyOwnerError } from '@/lib/privacy/operations';

export const runtime = "nodejs";

interface GoogleRtdnEnvelope {
  message?: { data?: string; messageId?: string };
}

interface GoogleRtdnData {
  packageName?: string;
  subscriptionNotification?: {
    notificationType?: number;
    purchaseToken?: string;
    subscriptionId?: string;
  };
  testNotification?: Record<string, never>;
}

export async function POST(request: Request) {
  const admin = createAdminSupabaseClient();
  let claimId: string | null = null;
  let stage = "identity";
  try {
    await verifyGoogleRtdnIdentity(request.headers.get("authorization"));
    stage = "envelope";
    const envelope = (await request.json()) as GoogleRtdnEnvelope;
    const messageId = envelope.message?.messageId;
    const encoded = envelope.message?.data;
    if (!messageId || !encoded) return NextResponse.json({ error: "Invalid notification" }, { status: 400 });
    const data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as GoogleRtdnData;
    if (data.packageName !== DAD_HEALTH_ANDROID_PACKAGE) {
      return NextResponse.json({ error: "Invalid notification" }, { status: 400 });
    }
    stage = "claim";
    claimId = await claimProviderEvent(
      admin,
      "google",
      messageId,
      data.testNotification ? "test" : `subscription_${data.subscriptionNotification?.notificationType ?? "unknown"}`,
      "production",
    );
    if (!claimId) return NextResponse.json({ ok: true, duplicate: true });
    const purchaseToken = data.subscriptionNotification?.purchaseToken;
    if (!purchaseToken) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }

    const verificationStartedAt = new Date().toISOString();
    stage = "play_lookup";
    const purchase = await verifyGooglePurchase(purchaseToken);
    const accountReference = purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId;
    stage = "entitlement_lookup";
    const existing = await findSubscriptionEntitlement(admin, "google", purchaseToken);
    stage = "account_lookup";
    const userId = accountReference ? await findGoogleAccountOwner(admin, accountReference) : existing?.user_id;
    stage = "privacy";
    if (await privacyOwnerRemoved(admin, userId ?? null, 'google', purchaseToken, accountReference ?? null)) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    if (!userId || (existing && existing.user_id !== userId)) {
      stage = userId ? "owner_conflict" : accountReference ? "account_unmapped" : "account_reference_missing";
      throw new Error("Google subscription owner not found");
    }
    stage = "plan";
    const entitlement = googleEntitlementInput(userId, purchaseToken, purchase);
    // RTDN publishTime orders messages, not the Google Play state we just
    // verified. Use the verification start time so delayed notifications
    // cannot make a fresh API snapshot look older than the stored snapshot.
    entitlement.lastVerifiedAt = verificationStartedAt;
    const paid = entitlement.verifiedPayment;
    // SUBSCRIPTION_PURCHASED may arrive after a renewal. Match the first period.
    if (data.subscriptionNotification?.notificationType === 4 && !purchase.linkedPurchaseToken
        && purchase.lineItems?.length === 1 && !purchase.lineItems[0].offerDetails?.offerId
        && !purchase.lineItems[0].offerPhase?.freeTrial && paid?.servicePeriodStart && purchase.startTime
        && Date.parse(paid.servicePeriodStart) === Date.parse(purchase.startTime)) {
      paid.initialPurchase = true;
    }
    stage = "save";
    const saved = await upsertSubscriptionEntitlement(admin, entitlement);
    if (saved && purchase.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING"
      && googlePurchaseCompleted(purchase) && Date.parse(entitlement.currentPeriodEnd ?? "") > Date.now()) {
      stage = "acknowledge";
      await acknowledgeGooglePurchase(purchaseToken, entitlement.productId!);
    }
    stage = "complete";
    await completeProviderEvent(admin, claimId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof RemovedPrivacyOwnerError && claimId) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    // Google errors can include credentials and purchase tokens. Log only fixed labels and HTTP status.
    const reasons = new Map([
      ["Unexpected Google Play product", "product_mismatch"],
      ["Unexpected Google Play base plan", "base_plan_mismatch"],
      ["Google Play subscription is incomplete", "incomplete_purchase"],
      ["Google Play purchase verification is not configured", "publisher_config"],
      ["Google Play subscription products are not configured", "product_config"],
      ["Google Play notifications are not configured", "notification_config"],
      ["Subscription entitlement was not saved", "save_failed"],
    ]);
    const reason = error instanceof Error ? reasons.get(error.message) : undefined;
    const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
    const httpStatus = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
      ? status : undefined;
    const response = (error as { response?: { data?: {
      error?: string | { status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] };
    } } } | null)?.response?.data?.error;
    const candidates = typeof response === "string" ? [response] :
      [response?.errors?.[0]?.reason, response?.details?.[0]?.reason, response?.status];
    const googleReason = candidates.find(value => value && [
      "permissionDenied", "insufficientPermissions", "authError", "invalidCredentials",
      "invalid_grant", "invalid_client", "invalid_token", "ACCESS_TOKEN_EXPIRED",
      "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "SERVICE_DISABLED", "PERMISSION_DENIED", "UNAUTHENTICATED",
    ].includes(value));
    console.error("[native-subscriptions/google-notification] Processing failed", {
      stage, reason: reason ?? googleReason ?? "unclassified", httpStatus,
    });
    if (claimId) await failProviderEvent(admin, claimId, error instanceof Error ? error.name : "processing_failed");
    return NextResponse.json({ error: "Notification processing failed" }, { status: 500 });
  }
}
