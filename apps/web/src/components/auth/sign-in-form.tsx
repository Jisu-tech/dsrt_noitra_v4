"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { Route } from "next";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";
import { BrandLogo } from "@/components/brand/brand-logo";

function signInErrorMessage(error: { code?: string; status?: number }): string {
  if (error.code === "email_not_confirmed") {
    return "Confirm your email using the message from Noitra, then sign in again. You can request a fresh account email if needed.";
  }
  if (error.code === "invalid_credentials" || error.code === "user_not_found") {
    return "Email or password was not accepted. Check the address, or use Forgot your password? to set a new password.";
  }
  if (error.code === "over_request_rate_limit" || error.code === "too_many_requests" || error.status === 429) {
    return "Too many sign-in attempts. Wait a few minutes, then try again.";
  }
  if (typeof error.status === "number" && error.status >= 500) {
    return "The sign-in service is temporarily unavailable. Try again shortly.";
  }
  return "Sign-in was not completed. Check your email and password, confirm your email if this is a new account, or reset your password.";
}

export function SignInForm({ recoveryRedirectUrl }: { recoveryRedirectUrl: string | null }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [authNotice, setAuthNotice] = useState("");
  const [resetMode, setResetMode] = useState(false);
  const [resetSubmitted, setResetSubmitted] = useState(false);
  const configured = Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);

  useEffect(() => {
    const status = new URLSearchParams(window.location.search).get("status");
    if (status === "setup-required") setAuthNotice("This password reset or invitation link is expired or already used. Request a fresh link to continue.");
    else if (status === "unavailable") setAuthNotice("We couldn’t verify that sign-in link. Try it again or request a fresh password reset.");
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!configured || pending) return;
    setPending(true);
    setMessage("");
    try {
      const { error } = await createSupabaseBrowserClient().auth.signInWithPassword({ email: email.trim(), password });
      if (error) { setMessage(signInErrorMessage(error)); return; }
      setPassword("");
      router.replace("/");
      router.refresh();
    } catch {
      setMessage("Sign-in is temporarily unavailable.");
    } finally { setPending(false); }
  }

  async function requestPasswordReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!configured || pending) return;
    if (!recoveryRedirectUrl) {
      setMessage("Password recovery is unavailable because the app origin is not configured.");
      return;
    }
    setPending(true);
    setMessage("");
    try {
      const { error } = await createSupabaseBrowserClient().auth.resetPasswordForEmail(email.trim(), { redirectTo: recoveryRedirectUrl });
      if (error) {
        setMessage("We couldn’t start the password reset. Check the address and try again shortly.");
        return;
      }
      setResetSubmitted(true);
    } catch {
      setMessage("The password reset service is temporarily unavailable. Try again shortly.");
    } finally { setPending(false); }
  }

  return (
    <main className="auth-page">
      <Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
      <section className="auth-card" aria-labelledby="sign-in-heading">
        <p className="eyebrow">DSRT AI · NOITRA N4</p>
        <h1 id="sign-in-heading">{resetMode ? "Reset your password" : "Welcome back"}</h1>
        <p className="intro">{resetMode ? "Enter your account email and we’ll send a secure reset link." : "If you haven’t signed up yet, create an account first. Confirm your email, then set up your workspace."}</p>
        {authNotice && !resetMode && <p className="setup-note" role="status">{authNotice}</p>}
        {!configured ? <div className="setup-note" role="status"><span className="setup-icon">i</span><p><strong>Authentication is not configured.</strong> Connect the local Supabase project before signing in.</p></div> : (
          resetMode ? resetSubmitted
            ? <div className="setup-note" role="status"><span className="setup-icon">i</span><p>If an account can be recovered with that address, a reset link will arrive by email. Open it in this browser to choose a new password.</p></div>
            : <form className="auth-form" onSubmit={(event) => void requestPasswordReset(event)}>
              <label htmlFor="email">Email</label>
              <input id="email" name="email" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} />
              {message && <p className="auth-error" role="alert">{message}</p>}
              {!recoveryRedirectUrl && <p className="auth-error" role="status">Password recovery is not configured for this app origin.</p>}
              <button className="auth-submit" disabled={pending || !recoveryRedirectUrl}>{pending ? "Sending reset link…" : "Send reset link"}</button>
            </form>
            : <form className="auth-form" onSubmit={submit}>
              <label htmlFor="email">Email</label>
              <input id="email" name="email" type="email" autoComplete="username" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} />
              <label htmlFor="password">Password</label>
              <input id="password" name="password" type="password" autoComplete="current-password" required maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} />
              {message && <p className="auth-error" role="alert">{message}</p>}
              <button className="auth-submit" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</button>
            </form>
        )}
        {configured && <p className="auth-footnote">{resetMode
          ? <button type="button" style={inlineLinkStyle} onClick={() => { setResetMode(false); setResetSubmitted(false); setMessage(""); }}>Back to sign in</button>
          : <button type="button" style={inlineLinkStyle} onClick={() => { setResetMode(true); setMessage(""); }}>Forgot your password?</button>}</p>}
        <p className="auth-footnote"><Link href={"/create-account" as Route}>Create an account</Link></p>
      </section>
    </main>
  );
}

const inlineLinkStyle = { border: 0, background: "transparent", color: "#aebcc8", textDecoration: "underline", padding: 0, cursor: "pointer" } as const;
