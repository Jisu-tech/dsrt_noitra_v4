import Link from "next/link";
import { BrandLogo } from "@/components/brand/brand-logo";

export default function InviteErrorPage() {
  return (
    <main className="auth-page">
      <Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
      <section className="auth-card" aria-labelledby="invite-error-heading">
        <p className="eyebrow">DSRT AI · NOITRA N4</p>
        <h1 id="invite-error-heading">Invitation link unavailable</h1>
        <p className="intro">This link may have expired or already been used. Ask your workspace administrator for a new invitation.</p>
        <Link className="auth-submit link-button" href="/sign-in">Back to sign in</Link>
      </section>
    </main>
  );
}
