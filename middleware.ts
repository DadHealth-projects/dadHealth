import { type NextRequest } from "next/server";
import { updateSession } from "./src/utils/supabase/middleware";

export async function middleware(request: NextRequest) {
  const response = await updateSession(request);

  if (
    request.nextUrl.pathname.replace(/\/$/, "") ===
    "/auth/reset-password"
  ) {
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
    response.headers.set(
      "Content-Security-Policy",
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths EXCEPT static files.
     * Keeping this tight reduces middleware invocations and therefore
     * reduces Supabase auth.getUser() calls — directly cutting rate-limit risk.
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|js|css|woff|woff2|ttf|otf)$).*)",
  ],
};