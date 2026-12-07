import { NextResponse } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { configuredAuthAppOrigin } from "@/lib/auth-app-origin";

function redirectPrivate(target: URL): NextResponse {
  const response = NextResponse.redirect(target);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export async function GET(request: Request) {
  const origin = configuredAuthAppOrigin(process.env.APP_ORIGIN);
  if (!origin) return new NextResponse(null, { status: 503, headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
  const target = new URL("/sign-in?status=unavailable", origin);
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get("code");
  if (!code || code.length > 4096) return redirectPrivate(target);
  try {
    const client = await createSupabaseServerClient();
    const { error } = await client.auth.exchangeCodeForSession(code);
    if (error) return redirectPrivate(target);
    const destination = requestUrl.searchParams.get("flow") === "recovery" ? "/set-password" : "/";
    return redirectPrivate(new URL(destination, origin));
  } catch {
    return redirectPrivate(target);
  }
}
