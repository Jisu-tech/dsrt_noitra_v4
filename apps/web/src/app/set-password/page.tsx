import Link from "next/link";
import { redirect } from "next/navigation";
import { authenticatedActor } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { SetPasswordForm } from "@/components/auth/set-password-form";
import { BrandLogo } from "@/components/brand/brand-logo";

export const dynamic = "force-dynamic";

export default async function SetPasswordPage() {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Account setup is temporarily unavailable" detail="We could not verify the invitation session. Please try again shortly." />; }
  if (!actor) redirect("/sign-in?status=setup-required");

  return (
    <main className="auth-page">
      <Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
      <section className="auth-card" aria-labelledby="set-password-heading">
        <p className="eyebrow">DSRT AI · NOITRA N4</p>
        <h1 id="set-password-heading">Choose a new password</h1>
        <p className="intro">Set a password for your account or finish setting up your invitation.</p>
        <SetPasswordForm />
      </section>
    </main>
  );
}
