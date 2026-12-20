import { NextResponse } from "next/server";

export const runtime = "nodejs";

export async function POST() {
  return NextResponse.json(
    { error: "The shared calendar is no longer available in Dad Health." },
    {
      status: 410,
      headers: { "Cache-Control": "no-store" },
    }
  );
}
