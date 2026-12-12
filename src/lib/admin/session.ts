import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createAdminSupabaseClient } from "@/utils/supabase/admin";

export const ADMIN_SESSION_COOKIE = "admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;

const SESSION_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function secureEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left, "utf8").digest();
  const rightHash = createHash("sha256").update(right, "utf8").digest();

  return timingSafeEqual(leftHash, rightHash);
}

function getConfig() {
  const masterKey = process.env.ADMIN_SECRET_KEY;
  const signingKey = process.env.ADMIN_SESSION_SECRET;

  if (
    !masterKey?.trim() ||
    !signingKey?.trim() ||
    Buffer.byteLength(signingKey, "utf8") < 32 ||
    secureEqual(masterKey, signingKey)
  ) {
    return null;
  }

  const sessionSigningKey = createHmac("sha256", signingKey)
    .update("admin-session-signing-v1\0", "utf8")
    .update(masterKey, "utf8")
    .digest();

  return { masterKey, credentialFingerprint: sessionSigningKey.toString("hex") };
}

export function isAdminAuthConfigured(): boolean {
  return getConfig() !== null;
}

export function verifyAdminKey(value: unknown): boolean {
  const config = getConfig();

  return (
    config !== null &&
    typeof value === "string" &&
    value.length > 0 &&
    secureEqual(value, config.masterKey)
  );
}

function isSessionToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 64 &&
    SESSION_TOKEN_PATTERN.test(value)
  );
}

function hashSessionToken(token: string): string {
  return createHash("sha256")
    .update(token, "utf8")
    .digest("hex");
}

export async function createAdminSession(): Promise<string> {
  const config = getConfig();

  if (!config) {
    throw new Error("Admin authentication is not configured");
  }

  const token = randomBytes(32).toString("hex");
  const admin = createAdminSupabaseClient();

  const { data, error } = await admin.rpc(
    "create_admin_session",
    {
      p_token_hash: hashSessionToken(token),
      p_credential_fingerprint: config.credentialFingerprint,
    },
  );

  if (error || data !== true) {
    throw new Error("Administrator session creation failed");
  }

  return token;
}

export async function verifyAdminSession(
  value: unknown,
): Promise<boolean> {
  const config = getConfig();

  if (!config || !isSessionToken(value)) {
    return false;
  }

  const admin = createAdminSupabaseClient();

  const { data, error } = await admin.rpc(
    "verify_admin_session",
    {
      p_token_hash: hashSessionToken(value),
      p_credential_fingerprint: config.credentialFingerprint,
    },
  );

  if (error || typeof data !== "boolean") {
    throw new Error("Administrator session verification failed");
  }

  return data;
}

export async function revokeAdminSession(
  value: unknown,
): Promise<void> {
  if (!isSessionToken(value)) {
    return;
  }

  const admin = createAdminSupabaseClient();

  const { data, error } = await admin.rpc(
    "revoke_admin_session",
    {
      p_token_hash: hashSessionToken(value),
    },
  );

  if (error || data !== true) {
    throw new Error("Administrator session revocation failed");
  }
}
