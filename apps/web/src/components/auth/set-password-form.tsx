"use client";

import { useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "next/navigation";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";

export function SetPasswordForm() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (password !== confirmation) { setMessage("The passwords do not match."); return; }
    if (password.length < 12) { setMessage("Use at least 12 characters for your password."); return; }
    setPending(true);
    setMessage("");
    try {
      const { error } = await createSupabaseBrowserClient().auth.updateUser({ password });
      if (error) { setMessage("The password was not saved. Request a fresh password reset or invitation link and try again."); return; }
      setPassword("");
      setConfirmation("");
      router.replace("/onboarding/workspace");
      router.refresh();
    } catch {
      setMessage("Account setup is temporarily unavailable.");
    } finally { setPending(false); }
  }

  return (
    <form className="auth-form" onSubmit={submit}>
      <label htmlFor="new-password">Password</label>
      <input id="new-password" name="new-password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} />
      <label htmlFor="confirm-password">Confirm password</label>
      <input id="confirm-password" name="confirm-password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
      {message && <p className="auth-error" role="alert">{message}</p>}
      <button className="auth-submit" disabled={pending}>{pending ? "Saving…" : "Set password"}</button>
    </form>
  );
}
