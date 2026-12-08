import "server-only";
import { cookies } from "next/headers";
import {
  ADMIN_SESSION_COOKIE,
  verifyAdminSession,
} from "./session";

export async function verifyAdmin(): Promise<boolean> {
  const cookieStore = await cookies();
  return verifyAdminSession(
    cookieStore.get(ADMIN_SESSION_COOKIE)?.value,
  );
}
