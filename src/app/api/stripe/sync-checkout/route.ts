import { safeError } from '@/lib/safeError';
import { NextResponse } from "next/server";
import { isProSubscriptionStatus } from "@/lib/stripe/subscription";
import { subscriptionPeriodEnd } from "@/lib/stripe/verified-fields";
import { createServerSupabaseClient } from "@/utils/supabase/server";
import { getStripe } from "@/lib/stripe/server";
import { syncUserProfile } from "@/lib/stripe/sync-user-profile";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    if (!process.env.STRIPE_SECRET_KEY) {
      return NextResponse.json({ error: "Stripe not configured" }, { status: 503 });
    }

    const body = (await request.json()) as { sessionId?: string };
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId.startsWith("cs_")) {
      return NextResponse.json({ error: "Invalid checkout session" }, { status: 400 });
    }

    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const stripe = getStripe();
    const verificationStartedAt = new Date().toISOString();
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["subscription"],
    });

    if (session.mode !== "subscription") {
      return NextResponse.json({ error: "Not a subscription checkout" }, { status: 400 });
    }

    const sessionUserId =
      session.client_reference_id ?? session.metadata?.supabase_user_id ?? undefined;
    if (sessionUserId !== user.id || (session.metadata?.supabase_user_id && session.metadata.supabase_user_id !== user.id)) {
      return NextResponse.json({ error: "Session does not belong to this account" }, { status: 403 });
    }

    if (session.status !== "complete" || !["paid", "no_payment_required"].includes(session.payment_status)) {
      return NextResponse.json({ error: "Subscription not ready yet" }, { status: 422 });
    }

    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
    const subscription = typeof session.subscription === "string"
      ? await stripe.subscriptions.retrieve(session.subscription)
      : session.subscription;

    if (!customerId || !subscription?.id || !subscription.status) {
      return NextResponse.json({ error: "Subscription not ready yet" }, { status: 422 });
    }

    const { id: subId, customer, status } = subscription;
    if ((typeof customer === "string" ? customer : customer.id) !== customerId ||
        subscription.metadata?.supabase_user_id !== user.id) {
      return NextResponse.json({ error: "Session does not belong to this account" }, { status: 403 });
    }

    let periodEnd: string;

    try {
      periodEnd = subscriptionPeriodEnd(subscription);
    } catch {
      return NextResponse.json(
        { error: "Subscription expiry is not available yet" },
        { status: 503 },
      );
    }

    await syncUserProfile(user.id, {
      stripe_customer_id: customerId,
      stripe_subscription_id: subId,
      subscription_status: status,
      current_period_end: periodEnd,
      auto_renews: !subscription.cancel_at_period_end && subscription.status !== "canceled",
      last_verified_at: verificationStartedAt,
      trial_end: subscription.trial_end ? new Date(subscription.trial_end * 1000).toISOString() : null,
    });

    return NextResponse.json({
      ok: isProSubscriptionStatus(status) && Date.parse(periodEnd) > Date.now(),
      status,
    });
  } catch (e) {
    console.error("[stripe/sync-checkout]", safeError(e));
    return NextResponse.json({ error: "Could not sync subscription" }, { status: 500 });
  }
}
