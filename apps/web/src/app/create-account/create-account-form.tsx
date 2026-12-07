"use client";

import Link from "next/link";
import { useState } from "react";
import type { FormEvent } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";
import { BrandLogo } from "@/components/brand/brand-logo";

export function CreateAccountForm({ authOrigin }: { authOrigin: string | null }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const configured = Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!configured || !authOrigin || pending) return;
    setPending(true);
    setMessage("");
    try {
      const { data, error } = await createSupabaseBrowserClient().auth.signUp({
        email: email.trim(),
        password,
        options: { emailRedirectTo: new URL("/auth/confirm", authOrigin).toString() },
      });
      if (error) { setMessage("Account creation is unavailable. Check the email address and password, or contact the project administrator."); return; }
      setPassword("");
      if (data.session) {
        window.location.assign("/onboarding/workspace");
        return;
      }
      setSubmitted(true);
      setMessage("If this email can be registered, check its inbox for a confirmation link. After confirming, you’ll be signed in and guided through workspace setup.");
    } catch {
      setMessage("Account creation is temporarily unavailable.");
    } finally { setPending(false); }
  }

  return <main className="auth-page">
    <Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
    <section className="auth-card" aria-labelledby="create-account-heading">
      <p className="eyebrow">DSRT AI · NOITRA N4</p>
      <h1 id="create-account-heading">Create your account</h1>
      <p className="intro">Use an email address you control and choose a password. After confirming your email, you can set up your workspace.</p>
      {!configured || !authOrigin ? <div className="setup-note" role="status"><span className="setup-icon">i</span><p><strong>Authentication is not configured.</strong> Connect the Supabase project and canonical app address before creating an account.</p></div> : submitted ? (
        <div className="setup-note" role="status"><span className="setup-icon">i</span><p>{message}</p></div>
      ) : <form className="auth-form" onSubmit={(event) => void submit(event)}>
        <label htmlFor="create-email">Email</label>
        <input id="create-email" name="email" type="email" autoComplete="email" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} />
        <label htmlFor="create-password">Password</label>
        <input id="create-password" name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} />
        {message && <p className="auth-error" role="alert">{message}</p>}
        <button className="auth-submit" disabled={pending}>{pending ? "Creating account…" : "Create account"}</button>
      </form>}
      <p className="auth-footnote"><Link href="/sign-in">Already have an account? Sign in</Link></p>
    </section>
  </main>;
}
