"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { WorkspaceCreateRequestV1, WorkspaceCreateResponseV1, ApiErrorV1 } from "@noitra/contracts/v1";

export function CreateWorkspaceForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const request = WorkspaceCreateRequestV1.safeParse({ schemaVersion: 1, name });
    if (!request.success) { setError("Enter a workspace name between 2 and 120 characters."); return; }
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/v1/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(request.data),
        cache: "no-store",
      });
      if (!response.ok) {
        let message = "Your workspace could not be created.";
        try {
          const parsed = ApiErrorV1.safeParse(await response.json());
          if (parsed.success) message = parsed.data.error.message;
        } catch { /* Keep the safe generic error. */ }
        if (response.status === 409) {
          const list = await fetch("/api/v1/workspaces", { headers: { Accept: "application/json" }, cache: "no-store" });
          if (list.ok) {
            const body = await list.json() as { workspaces?: Array<{ workspaceId?: string }> };
            const existing = body.workspaces?.[0]?.workspaceId;
            if (existing) { router.replace(`/workspaces/${existing}`); return; }
          }
        }
        setError(message);
        return;
      }
      const result = WorkspaceCreateResponseV1.safeParse(await response.json());
      if (!result.success) { setError("The workspace service returned an invalid response. Refresh and check your workspace list."); return; }
      router.replace(`/workspaces/${result.data.workspaceId}`);
      router.refresh();
    } catch {
      setError("The workspace service is temporarily unavailable. Try again shortly.");
    } finally { setPending(false); }
  }

  return <form className="auth-form" onSubmit={(event) => void submit(event)}>
    <label htmlFor="workspace-name">Workspace name</label>
    <input id="workspace-name" name="workspace-name" autoComplete="organization" minLength={2} maxLength={120} required value={name} onChange={(event) => setName(event.target.value)} />
    {error && <p className="auth-error" role="alert">{error}</p>}
    <button className="auth-submit" disabled={pending}>{pending ? "Creating workspace…" : "Create workspace"}</button>
  </form>;
}
