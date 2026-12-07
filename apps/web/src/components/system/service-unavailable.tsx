import Link from "next/link";
import { BrandLogo } from "@/components/brand/brand-logo";

export function ServiceUnavailable({ title = "Service temporarily unavailable", detail = "Try again shortly." }: { title?: string; detail?: string }) {
  return (
    <main className="auth-page">
      <Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
      <section className="auth-card" role="status">
        <p className="eyebrow">DSRT AI · NOITRA N4</p>
        <h1>{title}</h1>
        <p className="intro">{detail}</p>
        <Link className="auth-submit link-button" href="/">Try again</Link>
        <p className="auth-footnote"><Link href="/sign-in">Back to sign in</Link></p>
      </section>
    </main>
  );
}
