import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";

export const ADMIN_SESSION_COOKIE = "admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;

const SESSION_PURPOSE = "admin_session";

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

  return { masterKey, signingKey: sessionSigningKey };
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

export function createAdminSession(): string {
  const config = getConfig();

  if (!config) {
    throw new Error("Admin authentication is not configured");
  }

  return jwt.sign(
    { purpose: SESSION_PURPOSE },
    config.signingKey,
    {
      algorithm: "HS256",
      expiresIn: ADMIN_SESSION_TTL_SECONDS,
    },
  );
}

export function verifyAdminSession(value: unknown): boolean {
  const config = getConfig();

  if (
    !config ||
    typeof value !== "string" ||
    !value ||
    value.length > 4096
  ) {
    return false;
  }

  try {
    const payload = jwt.verify(value, config.signingKey, {
      algorithms: ["HS256"],
    });

    if (!payload || typeof payload !== "object") {
      return false;
    }

    const { purpose, iat, exp } = payload;
    const now = Math.floor(Date.now() / 1000);

    return (
      purpose === SESSION_PURPOSE &&
      typeof iat === "number" &&
      typeof exp === "number" &&
      Number.isSafeInteger(iat) &&
      Number.isSafeInteger(exp) &&
      iat > 0 &&
      iat <= now &&
      exp > now &&
      exp - iat === ADMIN_SESSION_TTL_SECONDS
    );
  } catch {
    return false;
  }
}
