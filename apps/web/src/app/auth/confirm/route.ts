import { NextRequest, NextResponse } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

function redirectWithPrivacy(target: URL): NextResponse {
  const response = NextResponse.redirect(target);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

function unavailable(): NextResponse {
  return new NextResponse(null, {
    status: 503,
    headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
  });
}

export async function GET(request: NextRequest) {
  let origin: URL;
  try {
    const configured = new URL(process.env.APP_ORIGIN ?? "");
    if ((configured.protocol !== "https:" && !(configured.protocol === "http:" && configured.hostname === "localhost"))
      || configured.username || configured.password || configured.pathname !== "/" || configured.search || configured.hash) {
      return unavailable();
    }
    origin = new URL(configured.origin);
  } catch {
    return unavailable();
  }
  const invalidInvite = new URL("/auth/invite-error", origin);
  const tokenHash = request.nextUrl.searchParams.get("token_hash");
  if (!tokenHash || tokenHash.length > 512) return redirectWithPrivacy(invalidInvite);

  try {
    const client = await createSupabaseServerClient();
    const { error } = await client.auth.verifyOtp({ token_hash: tokenHash, type: "signup" });
    if (error) return redirectWithPrivacy(invalidInvite);
    return redirectWithPrivacy(new URL("/onboarding/workspace", origin));
  } catch {
    return redirectWithPrivacy(invalidInvite);
  }
}
