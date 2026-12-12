import "server-only";
import { cookies } from "next/headers";
import {
  ADMIN_SESSION_COOKIE,
  verifyAdminSession,
} from "./session";

export async function verifyAdmin(): Promise<boolean> {
  const cookieStore = await cookies();
  try {
    return await verifyAdminSession(
      cookieStore.get(ADMIN_SESSION_COOKIE)?.value,
    );
  } catch {
    // Deny protected operations when session storage is unavailable.
    return false;
  }
}
