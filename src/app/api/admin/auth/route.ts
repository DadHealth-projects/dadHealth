import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_TTL_SECONDS,
  createAdminSession,
  isAdminAuthConfigured,
  verifyAdminKey,
  verifyAdminSession,
} from "@/lib/admin/session";

export async function GET() {
  if (!isAdminAuthConfigured()) {
    return NextResponse.json(
      { error: "Not configured" },
      { status: 503 },
    );
  }

  const cookieStore = await cookies();
  const session = cookieStore.get(ADMIN_SESSION_COOKIE)?.value;

  if (verifyAdminSession(session)) {
    return NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  return NextResponse.json(
    { error: "Not authenticated" },
    {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}

export async function POST(req: Request) {
  if (!isAdminAuthConfigured()) {
    return NextResponse.json(
      { error: "Admin access is not configured" },
      { status: 503 },
    );
  }

  const body = await req.json().catch(() => null);

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.key !== "string"
  ) {
    return NextResponse.json(
      { error: "Invalid login request" },
      { status: 400 },
    );
  }

  if (!verifyAdminKey(body.key)) {
    return NextResponse.json(
      { error: "Invalid key" },
      { status: 401 },
    );
  }

  const cookieStore = await cookies();

  cookieStore.set(ADMIN_SESSION_COOKIE, createAdminSession(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: ADMIN_SESSION_TTL_SECONDS,
    path: "/",
  });

  return NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function DELETE() {
  const cookieStore = await cookies();
  cookieStore.delete(ADMIN_SESSION_COOKIE);

  return NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
