import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

function json(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function POST(request: Request) {
  try {
    const origin = request.headers.get("origin");

    if (!origin || origin !== new URL(request.url).origin) {
      return json({ code: "invalid_request" }, 403);
    }

    const body = await request.json().catch(() => null);

    const tokenHash = body?.tokenHash;
    const password = body?.password;

    if (
      typeof tokenHash !== "string" ||
      tokenHash.length < 16 ||
      tokenHash.length > 512 ||
      tokenHash !== tokenHash.trim()
    ) {
      return json({ code: "invalid_recovery" }, 400);
    }

    if (
      typeof password !== "string" ||
      Array.from(password).length < 15 ||
      password.length > 1024
    ) {
      return json({ code: "invalid_password" }, 400);
    }

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }
    );

    const { data, error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: "recovery",
    });

    if (error?.status === 429) {
      return json({ code: "rate_limited" }, 429);
    }

    if (error || !data.session || !data.user) {
      return json({ code: "invalid_recovery" }, 400);
    }

    try {
      const { error: updateError } =
        await supabase.auth.updateUser({ password });

      if (updateError) {
        return json({
          code: updateError.code === "weak_password"
            ? "weak_password"
            : "password_update_failed",
          requestNewLink: true,
        }, 400);
      }

      let sessionsRevoked = false;

      try {
        const { error: revokeError } =
          await supabase.auth.signOut({ scope: "global" });

        sessionsRevoked = !revokeError;
      } catch {
        // The password has already changed.
        // Do not incorrectly report that recovery failed.
      }

      return json({
        ok: true,
        sessionsRevoked,
      }, 200);
    } finally {
      await supabase.auth.signOut({
        scope: "local",
      }).catch(() => undefined);
    }
  } catch {
    return json({ code: "recovery_unavailable" }, 503);
  }
}
