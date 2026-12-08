import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { createAdminSupabaseClient } from "@/utils/supabase/admin";
import { isAdminAuthConfigured } from "./session";

const WINDOW_SECONDS = 15 * 60;

export type AdminLoginRateLimit = {
  allowed: boolean;
  retryAfterSeconds: number;
};

function trustedClientIp(request: Request): string {
  if (process.env.NODE_ENV !== "production") {
    return "127.0.0.1";
  }

  if (process.env.VERCEL !== "1") {
    throw new Error("Untrusted administrator login proxy");
  }

  const ip = request.headers.get("x-forwarded-for")?.trim();

  if (!ip || ip.includes("%")) {
    throw new Error("Trusted administrator client IP unavailable");
  }

  const version = isIP(ip);

  if (version === 4) {
    return ip;
  }

  if (version === 6) {
    const normalized = new URL("http://[" + ip + "]")
      .hostname.slice(1, -1);

    // Map IPv4-mapped IPv6 addresses to their IPv4 equivalent.
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(normalized);

    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);

      return [
        high >>> 8,
        high & 255,
        low >>> 8,
        low & 255,
      ].join(".");
    }

    return normalized;
  }

  throw new Error("Trusted administrator client IP unavailable");
}

function bucketHash(request: Request): string {
  const secret = process.env.ADMIN_SESSION_SECRET;

  if (!secret || !isAdminAuthConfigured()) {
    throw new Error("Administrator rate limiter is not configured");
  }

  return createHmac("sha256", secret)
    .update("admin-login-ip-v1\0" + trustedClientIp(request), "utf8")
    .digest("hex");
}

export async function consumeAdminLoginRateLimit(
  request: Request,
): Promise<AdminLoginRateLimit> {
  const hash = bucketHash(request);
  const admin = createAdminSupabaseClient();

  const { data, error } = await admin.rpc(
    "consume_admin_login_rate_limit",
    { p_ip_hash: hash },
  );

  const row = Array.isArray(data) && data.length === 1
    ? data[0]
    : null;

  if (
    error ||
    !row ||
    typeof row.allowed !== "boolean" ||
    !Number.isInteger(row.retry_after_seconds) ||
    row.retry_after_seconds < 0 ||
    row.retry_after_seconds > WINDOW_SECONDS ||
    (row.allowed && row.retry_after_seconds !== 0) ||
    (!row.allowed && row.retry_after_seconds === 0)
  ) {
    throw new Error("Administrator rate-limit verification failed");
  }

  return {
    allowed: row.allowed,
    retryAfterSeconds: row.retry_after_seconds,
  };
}
