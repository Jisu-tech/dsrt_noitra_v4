"use client";

import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  ApiErrorV1,
  ProviderBillingAttributionCreateRequestV1,
  ProviderBillingAttributionListV1,
  ProviderBillingAttributionReceiptV1,
  ProviderBillingAttributionRevokeReceiptV1,
  ProviderBillingAttributionRevokeRequestV1,
  type ProviderBillingAttributionList,
} from "@noitra/contracts/v1";
import styles from "./billing-exports.module.css";

async function errorMessage(response: Response): Promise<string> {
  const parsed = ApiErrorV1.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error.message : `The request failed (${response.status}).`;
}

export function BillingAttributionSettings({ workspaceId }: { workspaceId: string }) {
  const endpoint = `/api/v1/workspaces/${workspaceId}/billing-attributions`;
  const [data, setData] = useState<ProviderBillingAttributionList | null>(null);
  const [credentialHandleId, setCredentialHandleId] = useState("");
  const [billingAccountRef, setBillingAccountRef] = useState("");
  const [providerScopeKind, setProviderScopeKind] = useState<"account" | "organization" | "project" | "workspace">("account");
  const [providerScopeRef, setProviderScopeRef] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(endpoint, { headers: { Accept: "application/json" }, cache: "no-store",
      ...(signal === undefined ? {} : { signal }) });
    if (!response.ok) throw new Error(await errorMessage(response));
    const parsed = ProviderBillingAttributionListV1.safeParse(await response.json());
    if (!parsed.success) throw new Error("Provider attribution service returned an invalid response.");
    setData(parsed.data);
    setCredentialHandleId((current) => current || parsed.data.credentialHandles[0]?.credentialHandleId || "");
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Provider attribution is unavailable.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [load]);

  async function attest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const handle = data?.credentialHandles.find((item) => item.credentialHandleId === credentialHandleId);
    if (!handle || !confirmed) { setError("Choose a current credential and confirm the account relationship."); return; }
    const request = ProviderBillingAttributionCreateRequestV1.safeParse({
      schemaVersion: 1, attributionId: crypto.randomUUID(), credentialHandleId,
      credentialEpoch: handle.epoch, billingAccountRef: billingAccountRef.trim(),
      providerScopeKind, providerScopeRef: providerScopeRef.trim(),
      confirmation: "I_CONFIRM_PROVIDER_BILLING_ACCOUNT_OWNERSHIP",
    });
    if (!request.success) { setError("Check the provider account and project/workspace references."); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: {
        "Content-Type": "application/json", Accept: "application/json",
      }, body: JSON.stringify(request.data), cache: "no-store" });
      if (!response.ok) throw new Error(await errorMessage(response));
      const receipt = ProviderBillingAttributionReceiptV1.safeParse(await response.json());
      if (!receipt.success || receipt.data.attributionId !== request.data.attributionId
        || receipt.data.settlementEligible !== false) throw new Error("Provider attribution confirmation was invalid.");
      setNotice("Owner attestation recorded. It is not provider verification and cannot settle or release charges.");
      setBillingAccountRef(""); setProviderScopeRef(""); setConfirmed(false);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The account mapping could not be recorded."); }
    finally { setBusy(false); }
  }

  async function revoke(attributionId: string) {
    if (!window.confirm("Revoke this provider billing account mapping? It will remain in the audit history.")) return;
    const body = ProviderBillingAttributionRevokeRequestV1.safeParse({
      schemaVersion: 1, attributionId, confirmation: "REVOKE_PROVIDER_BILLING_ATTRIBUTION",
    });
    if (!body.success) { setError("This attribution record is invalid."); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(endpoint, { method: "DELETE", headers: {
        "Content-Type": "application/json", Accept: "application/json",
      }, body: JSON.stringify(body.data), cache: "no-store" });
      if (!response.ok) throw new Error(await errorMessage(response));
      const receipt = ProviderBillingAttributionRevokeReceiptV1.safeParse(await response.json());
      if (!receipt.success || receipt.data.attributionId !== attributionId || receipt.data.state !== "revoked") {
        throw new Error("Provider attribution revocation was not confirmed.");
      }
      setNotice("Mapping revoked. Its history is retained for audit; existing billing evidence is unchanged.");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The mapping could not be revoked."); }
    finally { setBusy(false); }
  }

  const selected = data?.credentialHandles.find((item) => item.credentialHandleId === credentialHandleId);
  return <section className={styles.attribution} aria-labelledby="billing-attribution-heading">
    <h2 id="billing-attribution-heading">BYOK billing account mapping</h2>
    <p className={styles.muted}>Explicitly link one active credential epoch to the provider account and project or workspace that owns its usage. This records the workspace owner’s assertion only; it is not provider-verified and cannot settle charges.</p>
    {loading ? <p className={styles.muted}>Loading credential mappings…</p> : !data?.canManage
      ? <p className={styles.muted}>Only the active workspace owner can attest billing account mappings.</p>
      : <>
        <form className={styles.attributionForm} onSubmit={(event) => void attest(event)}>
          <label htmlFor="billing-attribution-credential">BYOK credential</label>
          <select id="billing-attribution-credential" value={credentialHandleId} required disabled={busy || !data.credentialHandles.length}
            onChange={(event) => setCredentialHandleId(event.target.value)}>
            {data.credentialHandles.map((item) => <option key={item.credentialHandleId} value={item.credentialHandleId}>
              {item.providerKey} · epoch {item.epoch} · {item.credentialHandleId.slice(0, 8)}
            </option>)}
          </select>
          {!data.credentialHandles.length && <small className={styles.muted}>Add an active BYOK key in Provider keys before creating a mapping.</small>}
          <label htmlFor="billing-attribution-account">Provider billing account reference</label>
          <input id="billing-attribution-account" value={billingAccountRef} maxLength={256} required disabled={busy || !selected}
            onChange={(event) => setBillingAccountRef(event.target.value)} placeholder="Exact account reference used by provider reports" />
          <label htmlFor="billing-attribution-scope-kind">Provider scope</label>
          <select id="billing-attribution-scope-kind" value={providerScopeKind} disabled={busy || !selected}
            onChange={(event) => setProviderScopeKind(event.target.value as typeof providerScopeKind)}>
            <option value="account">Account</option><option value="organization">Organization</option>
            <option value="project">Project</option><option value="workspace">Workspace</option>
          </select>
          <label htmlFor="billing-attribution-scope-ref">Provider account/project/workspace ID</label>
          <input id="billing-attribution-scope-ref" value={providerScopeRef} maxLength={256} required disabled={busy || !selected}
            onChange={(event) => setProviderScopeRef(event.target.value)} placeholder="Exact provider-side reference" />
          <label className={styles.attestation}>
            <input type="checkbox" checked={confirmed} disabled={busy || !selected} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>I confirm this credential epoch is billed to the account and provider scope entered above.</span>
          </label>
          <button className="auth-submit" type="submit" disabled={busy || loading || !selected || !confirmed}>
            {busy ? "Saving…" : "Record owner attestation"}
          </button>
        </form>
        {data.attributions.length > 0 && <ul className={styles.attributionList}>
          {data.attributions.map((item) => <li key={item.attributionId}>
            <div><strong>{item.providerKey} · {item.billingAccountRef}</strong>
              <span>{item.providerScopeKind}: {item.providerScopeRef}</span>
              <small>Credential {item.credentialHandleId.slice(0, 8)} · epoch {item.credentialEpoch} · {new Date(item.createdAtUtc).toLocaleString()}</small>
              <small>{item.state === "owner_attested" ? "Owner-attested · not provider-verified" : "Revoked · retained for audit"}</small>
            </div>
            {item.state === "owner_attested" && <button type="button" className={styles.previewButton}
              disabled={busy} onClick={() => void revoke(item.attributionId)}>Revoke mapping</button>}
          </li>)}
        </ul>}
      </>}
    {error && <p className="auth-error" role="alert">{error}</p>}
    {notice && <p className={styles.success} role="status">{notice}</p>}
  </section>;
}
