"use client";

import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import {
  ApiErrorV1,
  ProviderBillingExportUploadBeginRequestV1,
  ProviderBillingExportPreviewV1,
  ProviderBillingExportUploadListV1,
  ProviderBillingExportUploadReceiptV1,
  type ProviderBillingExportUploadReceipt,
} from "@noitra/contracts/v1";
import { BrandLogo } from "@/components/brand/brand-logo";
import { BillingAttributionSettings } from "./billing-attribution-settings";
import styles from "./billing-exports.module.css";

const MAX_BYTES = 8 * 1024 * 1024;
const EXPORT_KINDS = {
  openai: [{ value: "openai_cost_csv", label: "OpenAI Costs export" }],
  anthropic: [
    { value: "anthropic_platform_cost_csv", label: "Anthropic Platform Cost CSV" },
    { value: "anthropic_enterprise_analytics_csv", label: "Anthropic Enterprise Analytics CSV" },
  ],
} as const;

async function responseError(response: Response): Promise<string> {
  const parsed = ApiErrorV1.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error.message : `The request failed (${response.status}).`;
}

function formatDate(value: string | null): string {
  if (!value) return "Not uploaded";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "Time unavailable" : date.toLocaleString();
}

export function BillingExports({ workspaceId, workspaceLabel }: { workspaceId: string; workspaceLabel: string }) {
  const endpoint = `/api/v1/workspaces/${workspaceId}/billing-exports`;
  const [provider, setProvider] = useState<"openai" | "anthropic">("openai");
  const [exportKind, setExportKind] = useState<string>(EXPORT_KINDS.openai[0].value);
  const [accountRef, setAccountRef] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [selection, setSelection] = useState("{}");
  const [file, setFile] = useState<File | null>(null);
  const [uploads, setUploads] = useState<ProviderBillingExportUploadReceipt[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<ReturnType<typeof ProviderBillingExportPreviewV1.parse> | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(endpoint, { headers: { Accept: "application/json" }, cache: "no-store", ...(signal ? { signal } : {}) });
    if (!response.ok) throw new Error(await responseError(response));
    const parsed = ProviderBillingExportUploadListV1.safeParse(await response.json());
    if (!parsed.success) throw new Error("Billing export service returned an invalid list.");
    setUploads(parsed.data.uploads);
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Billing exports are unavailable.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [load]);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) { setError("Choose a CSV file first."); return; }
    if (file.size < 1 || file.size > MAX_BYTES) { setError("Choose a non-empty CSV file up to 8 MiB."); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const selected = JSON.parse(selection) as unknown;
      const bytes = await file.arrayBuffer();
      const digestBytes = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = Array.from(new Uint8Array(digestBytes), (value) => value.toString(16).padStart(2, "0")).join("");
      const request = ProviderBillingExportUploadBeginRequestV1.safeParse({
        schemaVersion: 1, uploadId: crypto.randomUUID(), provider, billingAccountRef: accountRef.trim(), exportKind,
        periodStartUtc: new Date(start).toISOString(), periodEndUtc: new Date(end).toISOString(), selection: selected,
        fileName: file.name, sha256, byteLength: file.size,
      });
      if (!request.success) throw new Error("Check the account, export type, date range, selected dimensions, and CSV file.");
      const preparedResponse = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(request.data), cache: "no-store" });
      if (!preparedResponse.ok) throw new Error(await responseError(preparedResponse));
      const prepared = ProviderBillingExportUploadReceiptV1.safeParse(await preparedResponse.json());
      if (!prepared.success || prepared.data.uploadId !== request.data.uploadId || prepared.data.state !== "prepared") {
        throw new Error("Billing export service returned an invalid upload reservation.");
      }
      const contentResponse = await fetch(`${endpoint}/${prepared.data.uploadId}/content`, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream", Accept: "application/json" },
        body: bytes, cache: "no-store",
      });
      if (!contentResponse.ok) throw new Error(await responseError(contentResponse));
      const receipt = ProviderBillingExportUploadReceiptV1.safeParse(await contentResponse.json());
      if (!receipt.success || receipt.data.uploadId !== prepared.data.uploadId || receipt.data.state !== "review_required"
        || receipt.data.sha256 !== sha256 || receipt.data.byteLength !== file.size) {
        throw new Error("The stored export receipt did not match the file that was selected.");
      }
      setNotice("CSV stored as review-only source evidence. Provider account, coverage, and amounts have not been verified.");
      setFile(null);
      const input = document.getElementById("billing-export-file") as HTMLInputElement | null;
      if (input) input.value = "";
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The billing export could not be uploaded.");
    } finally { setBusy(false); }
  }

  async function inspect(uploadId: string) {
    setPreviewing(uploadId); setError(""); setPreview(null);
    try {
      const response = await fetch(`${endpoint}/${uploadId}/content`, { headers: { Accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error(await responseError(response));
      const parsed = ProviderBillingExportPreviewV1.safeParse(await response.json());
      if (!parsed.success || parsed.data.uploadId !== uploadId) throw new Error("The preview response did not match this export.");
      setPreview(parsed.data);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "This export could not be previewed."); }
    finally { setPreviewing(null); }
  }

  return <main className="auth-page">
    <Link className="brand auth-brand" href={`/workspaces/${workspaceId}`}><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
    <section className={styles.card}>
      <p className="eyebrow">{workspaceLabel} · SETTINGS</p>
      <h1>Billing exports</h1>
      <p className={styles.intro}>Keep provider CSVs as private source evidence for later reconciliation.</p>
      <div className={styles.warning} role="note"><strong>Review only.</strong> Upload metadata and CSV contents are not provider-authenticated, mapped, or invoice-verified. This page cannot settle charges or make savings claims.</div>
      <BillingAttributionSettings workspaceId={workspaceId} />
      <form className={styles.form} onSubmit={(event) => void upload(event)}>
        <label htmlFor="billing-export-provider">Provider</label>
        <select id="billing-export-provider" value={provider} disabled={busy} onChange={(event) => {
          const next = event.target.value as "openai" | "anthropic";
          setProvider(next); setExportKind(EXPORT_KINDS[next][0].value);
        }}><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option></select>
        <label htmlFor="billing-export-kind">Export type</label>
        <select id="billing-export-kind" value={exportKind} disabled={busy} onChange={(event) => setExportKind(event.target.value)}>
          {EXPORT_KINDS[provider].map((kind) => <option key={kind.value} value={kind.value}>{kind.label}</option>)}
        </select>
        <label htmlFor="billing-export-account">Provider billing account</label>
        <input id="billing-export-account" value={accountRef} maxLength={256} required disabled={busy}
          onChange={(event) => setAccountRef(event.target.value)} placeholder="Organization or workspace reference" />
        <div className={styles.dateFields}>
          <div><label htmlFor="billing-export-start">Period start</label><input id="billing-export-start" type="datetime-local" value={start} required disabled={busy} onChange={(event) => setStart(event.target.value)} /></div>
          <div><label htmlFor="billing-export-end">Period end</label><input id="billing-export-end" type="datetime-local" value={end} required disabled={busy} onChange={(event) => setEnd(event.target.value)} /></div>
        </div>
        <label htmlFor="billing-export-selection">Export selection (JSON)</label>
        <textarea id="billing-export-selection" value={selection} rows={3} maxLength={8192} required disabled={busy}
          onChange={(event) => setSelection(event.target.value)} aria-describedby="billing-export-selection-help" />
        <small id="billing-export-selection-help" className={styles.muted}>Record filters and dimensions used in the provider export, for example {`{"group_by":"project"}`}.</small>
        <label htmlFor="billing-export-file">Provider CSV file</label>
        <input id="billing-export-file" type="file" accept=".csv,text/csv" required disabled={busy} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
        <small className={styles.muted}>Maximum 8 MiB. The exact file digest is checked before and after private storage upload.</small>
        <button className="auth-submit" type="submit" disabled={busy || loading}>{busy ? "Verifying and storing…" : "Store export for review"}</button>
      </form>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {notice && <p className={styles.success} role="status">{notice}</p>}
      <section className={styles.saved} aria-labelledby="billing-export-history">
        <h2 id="billing-export-history">Recent exports</h2>
        {loading ? <p className={styles.muted}>Loading…</p> : !uploads.length ? <p className={styles.muted}>No provider exports have been stored.</p>
          : <ul>{uploads.map((item) => <li key={item.uploadId}>
            <div><strong>{item.provider === "openai" ? "OpenAI" : "Anthropic"} · {item.fileName}</strong>
              <span>{item.billingAccountRef} · {item.exportKind.replaceAll("_", " ")}</span>
              <small>{formatDate(item.periodStartUtc)} – {formatDate(item.periodEndUtc)}</small>
              <small className={styles.digest}>SHA-256 · {item.sha256}</small></div>
            <span className={item.state === "review_required" ? styles.review : styles.pending}>
              {item.state === "review_required" ? "Review required" : "Upload incomplete"}
            </span>
            {item.state === "review_required" && <button type="button" className={styles.previewButton}
              onClick={() => void inspect(item.uploadId)} disabled={previewing !== null}>
              {previewing === item.uploadId ? "Loading…" : "Preview CSV"}
            </button>}
          </li>)}</ul>}
      </section>
      {preview && <section className={styles.preview} aria-labelledby="billing-export-preview">
        <div className={styles.previewHeading}><h2 id="billing-export-preview">CSV preview</h2>
          <button type="button" onClick={() => setPreview(null)} aria-label="Close CSV preview">Close</button></div>
        <p className={styles.muted}>Showing {preview.sampleRows.length} of {preview.totalRows} rows. Raw source only; values are not mapped, provider-verified, or used for settlement.</p>
        <div className={styles.tableWrap}><table><thead><tr>{preview.headers.map((header, index) => <th key={`${index}-${header}`}>{header}</th>)}</tr></thead>
          <tbody>{preview.sampleRows.map((row, rowIndex) => <tr key={rowIndex}>{preview.headers.map((_, columnIndex) => <td key={columnIndex}>{row[columnIndex] ?? ""}</td>)}</tr>)}</tbody>
        </table></div>
        <small className={styles.digest}>SHA-256 · {preview.sha256}</small>
      </section>}
      <Link className={styles.back} href={`/workspaces/${workspaceId}`}>Back to chat</Link>
    </section>
  </main>;
}
