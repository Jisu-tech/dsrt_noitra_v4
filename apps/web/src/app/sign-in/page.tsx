import { SignInForm } from "@/components/auth/sign-in-form";
import { configuredAuthAppOrigin } from "@/lib/auth-app-origin";

export const dynamic = "force-dynamic";

export default function SignInPage() {
  const appOrigin = configuredAuthAppOrigin(process.env.APP_ORIGIN);
  const recoveryRedirectUrl = appOrigin
    ? new URL("/auth/callback?flow=recovery", appOrigin).toString()
    : null;
  return <SignInForm recoveryRedirectUrl={recoveryRedirectUrl} />;
}
