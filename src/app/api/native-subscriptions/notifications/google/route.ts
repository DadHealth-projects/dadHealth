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
  try {
    await verifyGoogleRtdnIdentity(request.headers.get("authorization"));
    const envelope = (await request.json()) as GoogleRtdnEnvelope;
    const messageId = envelope.message?.messageId;
    const encoded = envelope.message?.data;
    if (!messageId || !encoded) return NextResponse.json({ error: "Invalid notification" }, { status: 400 });
    const data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as GoogleRtdnData;
    if (data.packageName !== DAD_HEALTH_ANDROID_PACKAGE) {
      return NextResponse.json({ error: "Invalid notification" }, { status: 400 });
    }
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
    const purchase = await verifyGooglePurchase(purchaseToken);
    const accountReference = purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId;
    const existing = await findSubscriptionEntitlement(admin, "google", purchaseToken);
    const userId = accountReference ? await findGoogleAccountOwner(admin, accountReference) : existing?.user_id;
    if (await privacyOwnerRemoved(admin, userId ?? null, 'google', purchaseToken, accountReference ?? null)) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    if (!userId || (existing && existing.user_id !== userId)) throw new Error("Google subscription owner not found");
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
    const saved = await upsertSubscriptionEntitlement(admin, entitlement);
    if (saved && purchase.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING"
      && googlePurchaseCompleted(purchase) && Date.parse(entitlement.currentPeriodEnd ?? "") > Date.now()) {
      await acknowledgeGooglePurchase(purchaseToken, entitlement.productId!);
    }
    await completeProviderEvent(admin, claimId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof RemovedPrivacyOwnerError && claimId) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    if (claimId) await failProviderEvent(admin, claimId, error instanceof Error ? error.name : "processing_failed");
    console.error("[native-subscriptions/google-notification] Processing failed", {
      code: error instanceof Error ? error.name : "unknown_error",
    });
    return NextResponse.json({ error: "Notification processing failed" }, { status: 500 });
  }
}
