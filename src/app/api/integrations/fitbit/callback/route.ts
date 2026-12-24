import { NextRequest, NextResponse } from "next/server";
import { createAdminSupabaseClient } from "@/utils/supabase/admin";
import { createServerSupabaseClient } from "@/utils/supabase/server";
import { getWearableRedirectUri } from "@/lib/wearables/config";
import { verifyOAuthState } from "@/lib/wearables/oauth-state";
import { encryptWearableToken } from "@/lib/wearables/tokens";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const state = verifyOAuthState(req.nextUrl.searchParams.get("state"), "fitbit");

  if (!code || !state) {
    return NextResponse.redirect(new URL("/settings?error=fitbit", req.url));
  }

  const supabase = await createServerSupabaseClient();
  const { data } = await supabase.auth.getUser();

  if (!data.user || data.user.id !== state.userId) {
    return NextResponse.redirect(new URL("/settings?error=auth_required", req.url));
  }

  const access = await supabase.rpc("current_member_feature_access");
  if (access.error || access.data !== true) {
    const error = !access.error && access.data === false ? "membership_required" : "membership_unavailable";
    return NextResponse.redirect(new URL(`/settings?error=${error}`, req.url));
  }

  const clientId = process.env.FITBIT_CLIENT_ID;
  const clientSecret = process.env.FITBIT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return NextResponse.redirect(new URL("/settings?error=fitbit_config", req.url));
  }

  const tokenRes = await fetch("https://api.fitbit.com/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      code,
      grant_type: "authorization_code",
      redirect_uri: getWearableRedirectUri("fitbit", req.url),
    }),
  });

  if (!tokenRes.ok) {
    return NextResponse.redirect(new URL("/settings?error=fitbit_token", req.url));
  }

  const tokenData = await tokenRes.json();
  const admin = createAdminSupabaseClient();
  const displayName = typeof tokenData.user_id === "string" ? `Fitbit ${tokenData.user_id}` : "Fitbit";

  const { error } = await admin.from("user_integrations").upsert(
    {
      user_id: data.user.id,
      provider: "fitbit",
      access_token: encryptWearableToken(tokenData.access_token),
      refresh_token: encryptWearableToken(tokenData.refresh_token),
      device_name: displayName,
      connected_at: new Date().toISOString(),
    },
    { onConflict: "user_id,provider" }
  );

  if (error) {
    return NextResponse.redirect(new URL("/settings?error=fitbit_save", req.url));
  }

  return NextResponse.redirect(new URL("/settings?connected=fitbit", req.url));
}
