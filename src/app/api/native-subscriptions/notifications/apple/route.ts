import { appleCancellationEvidence } from '@/lib/native-subscriptions/cancellation';
import { NextResponse } from "next/server";

import { appleEntitlementInput, verifyAppleNotification } from "@/lib/native-subscriptions/apple";
import { claimProviderEvent, completeProviderEvent, failProviderEvent } from "@/lib/native-subscriptions/provider-events";
import { findSubscriptionEntitlement, upsertSubscriptionEntitlement } from "@/lib/native-subscriptions/store";
import { createAdminSupabaseClient } from "@/utils/supabase/admin";
import { privacyOwnerRemoved, RemovedPrivacyOwnerError } from '@/lib/privacy/operations';

export const runtime = "nodejs";

export async function POST(request: Request) {
  const admin = createAdminSupabaseClient();
  let claimId: string | null = null;
  try {
    const body = (await request.json()) as { signedPayload?: unknown };
    if (typeof body.signedPayload !== "string") {
      return NextResponse.json({ error: "Invalid notification" }, { status: 400 });
    }
    const verified = await verifyAppleNotification(body.signedPayload);
    const eventId = verified.notification.notificationUUID;
    if (!eventId) return NextResponse.json({ error: "Invalid notification" }, { status: 400 });
    claimId = await claimProviderEvent(
      admin,
      "apple",
      eventId,
      String(verified.notification.notificationType ?? "unknown"),
      verified.environment,
    );
    if (!claimId) {
      return NextResponse.json({ ok: true, duplicate: true });
    }
    if (!verified.transaction?.originalTransactionId) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    const existing = await findSubscriptionEntitlement(
      admin,
      "apple",
      verified.transaction.originalTransactionId,
    );
    // Established subscription ownership takes precedence over incoming tokens.
    if (existing && existing.environment !== verified.environment) {
      throw new Error("Apple subscription environment mismatch");
    }
    const userId = existing?.user_id
      ?? verified.transaction.appAccountToken?.toLowerCase();
    if (await privacyOwnerRemoved(admin, userId ?? null, 'apple', verified.transaction.originalTransactionId)) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    if (!userId) throw new Error("Apple subscription owner not found");
    const signedAt = (verified.notification as typeof verified.notification & { signedDate?: number }).signedDate;
    if (typeof signedAt !== 'number' || !Number.isFinite(signedAt) || signedAt <= 0) throw new Error('Apple signing date missing');
    const providerUpdatedAt = new Date(signedAt).toISOString();
    const entitlement = appleEntitlementInput(
      userId,
      { transaction: verified.transaction, environment: verified.environment },
      verified.renewal,
      verified.notification.data?.status,
      providerUpdatedAt,
    );
    if (entitlement.verifiedPayment && verified.notification.notificationType === 'SUBSCRIBED'
        && verified.notification.subtype === 'INITIAL_BUY'
        && verified.transaction.transactionId === verified.transaction.originalTransactionId
        && !verified.transaction.offerType && !verified.transaction.isUpgraded) {
      entitlement.verifiedPayment.initialPurchase = true;
    }
    await upsertSubscriptionEntitlement(
      admin,
      { ...entitlement,
        ...(existing ? {
          providerAccountId: existing.provider_account_id ?? userId,
        } : {}),
        cancellationEvidence: appleCancellationEvidence(verified),
      },
    );
    await completeProviderEvent(admin, claimId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof RemovedPrivacyOwnerError && claimId) {
      await completeProviderEvent(admin, claimId);
      return NextResponse.json({ ok: true });
    }
    if (claimId) await failProviderEvent(admin, claimId, error instanceof Error ? error.name : "processing_failed");
    console.error("[native-subscriptions/apple-notification] Processing failed", {
      code: error instanceof Error ? error.name : "unknown_error",
    });
    return NextResponse.json({ error: "Notification processing failed" }, { status: 500 });
  }
}
