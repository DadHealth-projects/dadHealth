import { safeError } from '@/lib/safeError';
import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/utils/supabase/server";
import type Stripe from "stripe";
import { createAdminSupabaseClient } from "@/utils/supabase/admin";
import { syncUserProfile } from "@/lib/stripe/sync-user-profile";
import { getSubscriptionSummary, hasUnresolvedPayment } from "@/lib/native-subscriptions/store";
import { getStripe } from "@/lib/stripe/server";
import { reserveStripeCheckout } from "@/lib/stripe/checkout-reservation";
import {
  getStripePlanIdentifier,
  getTrialDays,
  isStripePriceId,
  isStripeProductId,
} from "@/lib/stripe/config";
import { getSiteUrl } from "@/lib/site-url";

class StripeCheckoutConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeCheckoutConfigError";
  }
}

async function resolveCheckoutPriceId(
  rawIdentifier: string,
  plan: "monthly" | "annual",
  stripe: ReturnType<typeof getStripe>
): Promise<string> {
  const interval = plan === "monthly" ? "month" : "year";
  const matches = (price: Stripe.Price) =>
    price.active && price.recurring?.interval === interval && price.recurring.interval_count === 1;

  if (isStripePriceId(rawIdentifier)) {
    const price = await stripe.prices.retrieve(rawIdentifier);
    if (!matches(price)) throw new StripeCheckoutConfigError("Invalid plan cadence");
    return price.id;
  }

  if (isStripeProductId(rawIdentifier)) {
    const product = await stripe.products.retrieve(rawIdentifier, { expand: ["default_price"] });
    const price = typeof product.default_price === "string"
      ? await stripe.prices.retrieve(product.default_price)
      : product.default_price;
    if (price && matches(price)) return price.id;

    const prices = await stripe.prices.list({
      product: rawIdentifier,
      active: true,
      type: "recurring",
      limit: 100,
    });
    const matched = prices.data.find(matches);
    if (matched?.id) return matched.id;

    throw new StripeCheckoutConfigError(
      `Stripe product ${rawIdentifier} has no usable ${interval} recurring price`
    );
  }

  throw new StripeCheckoutConfigError(`Unsupported Stripe plan identifier: ${rawIdentifier}`);
}

export async function POST(request: Request) {
  try {
    if (!process.env.STRIPE_SECRET_KEY) {
      return NextResponse.json({ error: "Checkout unavailable" }, { status: 503 });
    }
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      return NextResponse.json({ error: "Checkout unavailable" }, { status: 503 });
    }

    const body = (await request.json()) as { plan?: "monthly" | "annual" };
    const plan = body.plan === "monthly" ? "monthly" : "annual";
    const rawIdentifier = getStripePlanIdentifier(plan);

    if (!rawIdentifier) {
      return NextResponse.json(
        { error: "Stripe pricing is not configured for this plan." },
        { status: 503 }
      );
    }

    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Sign in required" }, { status: 401 });
    }

    const admin = createAdminSupabaseClient();
    const summary = await getSubscriptionSummary(admin, user.id);
    if (summary.isPro) {
      return NextResponse.json({ manage: false }, { status: 409 });
    }

    const [profileResult, historyResult] = await Promise.all([
      admin.from("user_profile").select("stripe_customer_id,stripe_subscription_id")
        .eq("user_id", user.id).maybeSingle(),
      admin.from("subscription_entitlements").select("id,provider,status,provider_account_id,provider_subscription_id,current_period_end,auto_renews,trial_end")
        .eq("user_id", user.id).order("created_at", { ascending: false }),
    ]);
    if (profileResult.error) throw profileResult.error;
    if (historyResult.error) throw historyResult.error;
    const profile = profileResult.data;
    const history = historyResult.data;
    const customer = profile?.stripe_customer_id;
    const stripe = getStripe();
    const overdue = history.find(row => row.provider === "stripe" && row.status === "past_due");
    if (overdue && (!customer || (overdue.provider_account_id && overdue.provider_account_id !== customer))) {
      return NextResponse.json({ error: "Checkout unavailable" }, { status: 503 });
    }
    if (overdue && (!overdue.provider_subscription_id || !overdue.provider_account_id)) {
      return NextResponse.json({ manage: true }, { status: 409 });
    }

    // The latest Stripe event may still be on its way to the entitlement store.
    let previous = history[0]?.id ?? profile?.stripe_subscription_id;
    const terminalSubscriptions = new Set<string>();
    let reconciled = false;
    if (customer) {
      for await (const subscription of stripe.subscriptions.list({ customer, status: "all", limit: 100 })) {
        if (!["canceled", "incomplete_expired"].includes(subscription.status)) {
          return NextResponse.json({ manage: true }, { status: 409 });
        }
        const stale = history.find(row => row.provider === "stripe" &&
          row.provider_subscription_id === subscription.id && hasUnresolvedPayment(row));
        if (stale && stale.provider_account_id === customer &&
            (typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id) === customer &&
            subscription.metadata?.supabase_user_id === user.id) {
          // Only a matching terminal provider record can resolve a lost webhook.
          await syncUserProfile(user.id, {
            stripe_customer_id: customer, stripe_subscription_id: subscription.id,
            subscription_status: subscription.status, auto_renews: false,
            current_period_end: stale.current_period_end, trial_end: stale.trial_end,
          });
          reconciled = true;
        }
        terminalSubscriptions.add(subscription.id);
        previous ??= subscription.id;
      }
    }
    
    if (overdue && !terminalSubscriptions.has(overdue.provider_subscription_id)) {
      return NextResponse.json({ manage: true }, { status: 409 });
    }
    const verified = reconciled ? await getSubscriptionSummary(admin, user.id) : summary;
    if (!verified.canPurchase) return NextResponse.json({ manage: Boolean(overdue) }, { status: 409 });

    // Use the request origin to ensure the cancel/success URLs match exactly
    // where the user is visiting from (preventing vercel.app URLs if on custom domain)
    const reqOrigin = request.headers.get("origin") || 
      (request.headers.get("referer") ? new URL(request.headers.get("referer")!).origin : null);
    const origin = reqOrigin || getSiteUrl();

    const priceId = await resolveCheckoutPriceId(rawIdentifier, plan, stripe);
    const trialDays = previous ? 0 : getTrialDays();
    const result = await reserveStripeCheckout(admin, stripe, user.id, {
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${origin}/pricing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/pricing?checkout=canceled`,
      client_reference_id: user.id,
      ...(customer
        ? { customer }
        : { customer_email: user.email ?? undefined }),
      metadata: { supabase_user_id: user.id },
      ...(previous ? {
        custom_text: {
          submit: { message: "No free trial applies. Your paid subscription starts today and renews automatically unless cancelled." },
        },
      } : {}),
      subscription_data: {
        metadata: { supabase_user_id: user.id },
        ...(trialDays > 0 ? { trial_period_days: trialDays } : {}),
      },
    }, terminalSubscriptions);

    if ("pending" in result) return NextResponse.json(result, { status: 409 });
    return NextResponse.json(result);
  } catch (e) {
    console.error("[stripe/checkout]", safeError(e));
    if (e instanceof StripeCheckoutConfigError) {
      return NextResponse.json({ error: "Stripe plan is misconfigured. Contact support." }, { status: 503 });
    }
    return NextResponse.json({ error: "Could not start checkout" }, { status: 500 });
  }
}