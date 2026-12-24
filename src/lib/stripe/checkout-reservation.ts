import { createHash, randomUUID } from "node:crypto";
import type Stripe from "stripe";
import type { createAdminSupabaseClient } from "@/utils/supabase/admin";

type Admin = ReturnType<typeof createAdminSupabaseClient>;
type Reservation = {
  user_id: string;
  attempt_id: string;
  request_hash: string;
  started_at: string;
  stripe_session_id: string | null;
};

const table = "stripe_checkout_reservations";
const pending = { pending: true } as const;

export function verifyCheckoutOwner(owner: string, session: Stripe.Checkout.Session) {
  if (
    session.mode !== "subscription" ||
    session.client_reference_id !== owner ||
    session.metadata?.supabase_user_id !== owner
  ) {
    throw new Error("Checkout ownership mismatch");
  }
  return session;
}

export function unpublishedAttemptStale(startedAt: string) {
  return Date.now() - Date.parse(startedAt) >= 60_000;
}

export async function reserveStripeCheckout(
  admin: Admin,
  stripe: Stripe,
  owner: string,
  params: Parameters<Stripe["checkout"]["sessions"]["create"]>[0] & { success_url: string },
  terminalSubscriptions: ReadonlySet<string>,
): Promise<{ url: string } | typeof pending> {
  const requestHash = createHash("sha256").update(JSON.stringify(params)).digest("hex");

  const candidate = (): Reservation => ({
    user_id: owner,
    attempt_id: randomUUID(),
    request_hash: requestHash,
    started_at: new Date().toISOString(),
    stripe_session_id: null,
  });

  async function read(): Promise<Reservation> {
    const { data, error } = await admin.from(table)
      .select("*").eq("user_id", owner).single();
    if (error || !data) throw new Error("Checkout reservation unavailable");
    return data as Reservation;
  }

  async function replace(row: Reservation): Promise<Reservation | null> {
    let query = admin.from(table).update(candidate())
      .eq("user_id", owner).eq("attempt_id", row.attempt_id);

    query = row.stripe_session_id === null
      ? query.is("stripe_session_id", null)
      : query.eq("stripe_session_id", row.stripe_session_id);

    const { data, error } = await query.select("*").maybeSingle();
    if (error) throw error;
    return data as Reservation | null;
  }

  const verify = (session: Stripe.Checkout.Session) => verifyCheckoutOwner(owner, session);

  const { error: insertError } = await admin.from(table)
    .upsert(candidate(), {
      onConflict: "user_id",
      ignoreDuplicates: true,
    });

  if (insertError) throw insertError;
  let row = await read();

  if (row.stripe_session_id) {
    let existing = verify(
      await stripe.checkout.sessions.retrieve(row.stripe_session_id)
    );

    if (
      existing.status === "open" &&
      existing.expires_at * 1000 > Date.now() &&
      row.request_hash === requestHash &&
      existing.url
    ) {
      return { url: existing.url };
    }

    if (existing.status === "open") {
      try {
        existing = verify(await stripe.checkout.sessions.expire(existing.id));
      } catch {
        existing = verify(await stripe.checkout.sessions.retrieve(existing.id));
      }
    }

    if (existing.status === "complete") {
      const subscription = typeof existing.subscription === "string"
        ? existing.subscription
        : existing.subscription?.id;

      if (!subscription || !terminalSubscriptions.has(subscription)) {
        return {
          url: params.success_url.replace("{CHECKOUT_SESSION_ID}", existing.id),
        };
      }
    } else if (existing.status !== "expired") {
      return pending;
    }

    const next = await replace(row);
    if (!next) return pending;
    row = next;
  } else {
    // Recover an interrupted creation only if its URL was never published.
    const stale = unpublishedAttemptStale(row.started_at);

    if (stale) {
      const next = await replace(row);
      if (!next) return pending;
      row = next;
    } else if (row.request_hash !== requestHash) {
      return pending;
    }
  }

  let created: Stripe.Checkout.Session;

  try {
    created = verify(await stripe.checkout.sessions.create(params, {
      idempotencyKey: `dadhealth-checkout:${row.attempt_id}`,
    }));
  } catch (error) {
    if ((error as { code?: string })?.code === "idempotency_key_in_use") {
      return pending;
    }
    throw error;
  }

  const { data, error } = await admin.from(table)
    .update({ stripe_session_id: created.id })
    .eq("user_id", owner)
    .eq("attempt_id", row.attempt_id)
    .is("stripe_session_id", null)
    .select("*").maybeSingle();

  if (error) throw error;

  if (!data) {
    const current = await read();
    if (
      current.attempt_id !== row.attempt_id ||
      current.stripe_session_id !== created.id
    ) {
      return pending;
    }
  }

  const actual = verify(await stripe.checkout.sessions.retrieve(created.id));

  if (
    actual.status === "open" &&
    actual.expires_at * 1000 > Date.now() &&
    actual.url
  ) {
    return { url: actual.url };
  }

  if (actual.status === "complete") {
    return {
      url: params.success_url.replace("{CHECKOUT_SESSION_ID}", actual.id),
    };
  }

  return pending;
}
