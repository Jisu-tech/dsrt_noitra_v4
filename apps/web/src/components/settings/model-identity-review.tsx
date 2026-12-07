"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ApiErrorV1, RegistryModelIdentityCandidateReviewReceiptV1, RegistryModelIdentityReviewPageV1,
  RegistryModelIdentityReviewReceiptV1, RegistryOpenRouterRouteFactsPageV1,
  RegistryOpenRouterRouteFactsReviewReceiptV1,
  type RegistryModelIdentityReviewPage, type RegistryOpenRouterRouteFactsPage } from "@noitra/contracts/v1";
import { BrandLogo } from "@/components/brand/brand-logo";
import styles from "./model-identity-review.module.css";

const CONFIRMATION = "I_REVIEWED_ALL_MODEL_IDENTITY_CANDIDATES" as const;
const ROUTE_FACTS_CONFIRMATION = "I_REVIEWED_ALL_OPENROUTER_ROUTE_FACTS" as const;
const PAGE_SIZE = 50;
const identityReviewableLifecycle = new Set(["active", "unknown"]);

export function ModelIdentityReview({ workspaceId }: { workspaceId: string }) {
  const [review, setReview] = useState<RegistryModelIdentityReviewPage | null>(null);
  const [routeFacts, setRouteFacts] = useState<RegistryOpenRouterRouteFactsPage | null>(null);
  const [routeFactsError, setRouteFactsError] = useState("");
  const [query, setQuery] = useState("");
  const [entriesPage, setEntriesPage] = useState(1);
  const [routeFactsPage, setRouteFactsPage] = useState(1);
  const [visitedIdentityPages, setVisitedIdentityPages] = useState<Record<string, number[]>>({});
  const [visitedRouteFactPages, setVisitedRouteFactPages] = useState<Record<string, number[]>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [selectedIdentityConfirmations, setSelectedIdentityConfirmations] = useState<Record<string, boolean>>({});
  const [selectedIdentityReviews, setSelectedIdentityReviews] = useState<Record<string, boolean>>({});
  const [routeFactsConfirmed, setRouteFactsConfirmed] = useState(false);
  const [routeFactsExpanded, setRouteFactsExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const identityListRef = useRef<HTMLUListElement>(null);
  const routeFactsListRef = useRef<HTMLUListElement>(null);
  const endpoint = `/api/v1/workspaces/${workspaceId}/model-identity-review`;

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(endpoint, { headers: { Accept: "application/json" }, cache: "no-store",
      ...(signal ? { signal } : {}) });
    if (!response.ok) throw new Error(await responseMessage(response));
    const parsed = RegistryModelIdentityReviewPageV1.safeParse(await response.json());
    if (!parsed.success || parsed.data.workspaceId !== workspaceId.toLowerCase()) {
      throw new Error("The model review service returned an invalid response.");
    }
    setReview(parsed.data);
  }, [endpoint, workspaceId]);

  const loadRouteFacts = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`${endpoint}?projection=openrouter-route-facts`, {
      headers: { Accept: "application/json" }, cache: "no-store", ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(await responseMessage(response));
    const parsed = RegistryOpenRouterRouteFactsPageV1.safeParse(await response.json());
    if (!parsed.success || parsed.data.workspaceId !== workspaceId.toLowerCase()) {
      throw new Error("The provider route-facts service returned an invalid response.");
    }
    setRouteFacts(parsed.data);
  }, [endpoint, workspaceId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Model review is unavailable.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    void loadRouteFacts(controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) setRouteFactsError(cause instanceof Error ? cause.message : "Provider route facts are unavailable.");
    });
    return () => controller.abort();
  }, [load, loadRouteFacts]);

  const visibleEntries = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return review?.entries ?? [];
    return (review?.entries ?? []).filter((entry) => entry.modelId.toLocaleLowerCase().includes(normalized)
      || entry.displayName.toLocaleLowerCase().includes(normalized));
  }, [query, review]);

  const visibleRouteFacts = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    const entries = routeFacts?.entries ?? [];
    return normalized ? entries.filter((entry) => entry.modelId.toLocaleLowerCase().includes(normalized)
      || entry.displayName.toLocaleLowerCase().includes(normalized)) : entries;
  }, [query, routeFacts]);
  const entriesPageCount = Math.max(1, Math.ceil(visibleEntries.length / PAGE_SIZE));
  const routeFactsPageCount = Math.max(1, Math.ceil(visibleRouteFacts.length / PAGE_SIZE));
  const pagedEntries = visibleEntries.slice((entriesPage - 1) * PAGE_SIZE, entriesPage * PAGE_SIZE);
  const pagedRouteFacts = visibleRouteFacts.slice((routeFactsPage - 1) * PAGE_SIZE, routeFactsPage * PAGE_SIZE);
  const identityScanDigest = review?.scan?.candidateSetDigest;
  const routeFactsScanDigest = routeFacts?.scan?.candidateSetDigest;
  const unfilteredIdentityPageCount = Math.max(1, Math.ceil((review?.entries.length ?? 0) / PAGE_SIZE));
  const unfilteredRouteFactPageCount = Math.max(1, Math.ceil((routeFacts?.entries.length ?? 0) / PAGE_SIZE));

  const markIdentityPageViewed = useCallback(() => {
    if (!identityScanDigest || query.trim() || review?.status !== "pending") return;
    const list = identityListRef.current;
    if (!list || list.getClientRects().length === 0
      || list.scrollTop + list.clientHeight < list.scrollHeight - 2) return;
    setVisitedIdentityPages((current) => {
      const visited = current[identityScanDigest] ?? [];
      return visited.includes(entriesPage) ? current : { ...current, [identityScanDigest]: [...visited, entriesPage] };
    });
  }, [entriesPage, identityScanDigest, query, review?.status]);

  const markRouteFactPageViewed = useCallback(() => {
    if (!routeFactsScanDigest || query.trim() || routeFacts?.scan?.reviewStatus !== "pending") return;
    const list = routeFactsListRef.current;
    if (!routeFactsExpanded || !list || list.getClientRects().length === 0
      || list.scrollTop + list.clientHeight < list.scrollHeight - 2) return;
    setVisitedRouteFactPages((current) => {
      const visited = current[routeFactsScanDigest] ?? [];
      return visited.includes(routeFactsPage) ? current : { ...current, [routeFactsScanDigest]: [...visited, routeFactsPage] };
    });
  }, [query, routeFacts?.scan?.reviewStatus, routeFactsExpanded, routeFactsPage, routeFactsScanDigest]);

  useEffect(() => {
    const list = identityListRef.current;
    if (list) list.scrollTop = 0;
    markIdentityPageViewed();
  }, [entriesPage, markIdentityPageViewed, review?.entries.length]);

  useEffect(() => {
    const list = routeFactsListRef.current;
    if (list) list.scrollTop = 0;
    markRouteFactPageViewed();
  }, [markRouteFactPageViewed, routeFacts?.entries.length, routeFactsPage]);

  const identityVisited = new Set(visitedIdentityPages[identityScanDigest ?? ""] ?? []);
  const routeFactsVisited = new Set(visitedRouteFactPages[routeFactsScanDigest ?? ""] ?? []);
  const identityPagesViewed = Array.from({ length: unfilteredIdentityPageCount }, (_, index) => index + 1)
    .filter((page) => identityVisited.has(page)).length;
  const routeFactPagesViewed = Array.from({ length: unfilteredRouteFactPageCount }, (_, index) => index + 1)
    .filter((page) => routeFactsVisited.has(page)).length;
  const allIdentityPagesViewed = !query.trim() && identityPagesViewed === unfilteredIdentityPageCount;
  const allRouteFactPagesViewed = !query.trim() && routeFactPagesViewed === unfilteredRouteFactPageCount;

  async function confirmReview() {
    if (!review?.scan || review.status !== "pending" || !confirmed) return;
    setSubmitting(true); setError(""); setNotice("");
    let outcome: "not_started" | "unconfirmed" | "confirmed" = "not_started";
    try {
      outcome = "unconfirmed";
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ schemaVersion: 1, syncJobId: review.scan.syncJobId,
          scanFence: review.scan.scanFence, sourceManifestId: review.scan.manifestId,
          candidateCount: review.scan.candidateCount, candidateSetDigest: review.scan.candidateSetDigest,
          confirmation: CONFIRMATION }), cache: "no-store" });
      if (!response.ok) {
        const message = await responseMessage(response);
        if (response.status < 500) outcome = "not_started";
        throw new Error(message);
      }
      const receipt = RegistryModelIdentityReviewReceiptV1.safeParse(await response.json());
      if (!receipt.success || receipt.data.syncJobId !== review.scan.syncJobId
        || receipt.data.scanFence !== review.scan.scanFence
        || receipt.data.sourceManifestId !== review.scan.manifestId
        || receipt.data.candidateSetDigest !== review.scan.candidateSetDigest) {
        throw new Error("The review confirmation could not be verified.");
      }
      outcome = "confirmed";
      setNotice(receipt.data.status === "reviewed"
        ? `${receipt.data.identityCount} provider model identities were recorded. No routes or provider sends were approved.`
        : "This candidate set was already reviewed. No routes or provider sends were approved.");
      setConfirmed(false);
      try { await load(); }
      catch { setError("The identity review was recorded, but the current review state could not be refreshed. Reload this page before submitting again."); }
    } catch (cause) {
      setError(outcome === "unconfirmed"
        ? "Noitra couldn't confirm whether the identity review was recorded. Reload this page to check its status before trying again."
        : cause instanceof Error ? cause.message : "The model review could not be saved.");
    }
    finally { setSubmitting(false); }
  }

  async function confirmRouteFactsReview() {
    if (!routeFacts?.scan || routeFacts.scan.reviewStatus !== "pending" || !routeFactsConfirmed) return;
    setSubmitting(true); setRouteFactsError(""); setNotice("");
    let outcome: "not_started" | "unconfirmed" | "confirmed" = "not_started";
    try {
      outcome = "unconfirmed";
      const response = await fetch(`${endpoint}?projection=openrouter-route-facts`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ schemaVersion: 1, syncJobId: routeFacts.scan.syncJobId,
          scanFence: routeFacts.scan.scanFence, sourceManifestId: routeFacts.scan.manifestId,
          candidateCount: routeFacts.scan.candidateCount, candidateSetDigest: routeFacts.scan.candidateSetDigest,
          confirmation: ROUTE_FACTS_CONFIRMATION }), cache: "no-store",
      });
      if (!response.ok) {
        const message = await responseMessage(response);
        if (response.status < 500) outcome = "not_started";
        throw new Error(message);
      }
      const receipt = RegistryOpenRouterRouteFactsReviewReceiptV1.safeParse(await response.json());
      if (!receipt.success || receipt.data.syncJobId !== routeFacts.scan.syncJobId
        || receipt.data.scanFence !== routeFacts.scan.scanFence
        || receipt.data.sourceManifestId !== routeFacts.scan.manifestId
        || receipt.data.candidateSetDigest !== routeFacts.scan.candidateSetDigest
        || receipt.data.routeAuthorityGranted) throw new Error("The source fact review could not be verified.");
      outcome = "confirmed";
      setNotice(receipt.data.status === "reviewed"
        ? `${receipt.data.candidateCount} OpenRouter source fact candidates were recorded as reviewed. No route, tariff, or provider send was approved.`
        : "This exact OpenRouter source fact set was already reviewed. No route, tariff, or provider send was approved.");
      setRouteFactsConfirmed(false);
      try { await loadRouteFacts(); }
      catch { setRouteFactsError("The source fact review was recorded, but its current status could not be refreshed. Reload this page before submitting again."); }
    } catch (cause) {
      setRouteFactsError(outcome === "unconfirmed"
        ? "Noitra couldn't confirm whether the source fact review was recorded. Reload this page to check its status before trying again."
        : cause instanceof Error ? cause.message : "OpenRouter source fact review is unavailable.");
    } finally { setSubmitting(false); }
  }

  async function reviewSelectedIdentity(entry: RegistryModelIdentityReviewPage["entries"][number]) {
    if (!review?.scan || !identityReviewableLifecycle.has(entry.lifecycle) || !selectedIdentityConfirmations[entry.modelId]
      || selectedIdentityReviews[entry.modelId]) return;
    setSubmitting(true); setError(""); setNotice("");
    try {
      const response = await fetch(`${endpoint}?review=selected-model`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ schemaVersion: 1, syncJobId: review.scan.syncJobId,
          scanFence: review.scan.scanFence, sourceManifestId: review.scan.manifestId,
          modelId: entry.modelId, candidateDigest: entry.candidateDigest,
          confirmation: "I_REVIEWED_THIS_MODEL_IDENTITY" }), cache: "no-store",
      });
      if (!response.ok) throw new Error(await responseMessage(response));
      const receipt = RegistryModelIdentityCandidateReviewReceiptV1.safeParse(await response.json());
      if (!receipt.success || receipt.data.syncJobId !== review.scan.syncJobId
        || receipt.data.scanFence !== review.scan.scanFence
        || receipt.data.sourceManifestId !== review.scan.manifestId
        || receipt.data.modelId !== entry.modelId || receipt.data.candidateDigest !== entry.candidateDigest
        || receipt.data.routeAuthorityGranted) {
        throw new Error("The selected identity review could not be verified.");
      }
      setSelectedIdentityReviews((current) => ({ ...current, [entry.modelId]: true }));
      setSelectedIdentityConfirmations((current) => ({ ...current, [entry.modelId]: false }));
      setNotice(`${entry.modelId}: identity evidence recorded. This did not approve a route or provider send.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The selected model identity could not be recorded.");
    } finally { setSubmitting(false); }
  }

  return <main className="auth-page">
    <Link className="brand auth-brand" href={`/workspaces/${workspaceId}`}><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
    <section className={styles.card}>
      <p className="eyebrow">WORKSPACE SETTINGS</p>
      <h1>Review provider model identities</h1>
      <p className={styles.intro}>This catalog is sourced from {review?.scan
        ? review.scan.sourceKey === "groq.public-models" ? "Groq's public model documentation" : "OpenRouter's public model catalog"
        : "an approved provider model inventory"}. Recording an identity confirms only the displayed model ID and name against the captured source evidence. Your provider key is verified separately. Identity review does not approve account access, capability, pricing, endpoints, routes, data permissions, or sending task content.</p>
      {loading && <p className={styles.muted} role="status">Loading the latest completed scan…</p>}
      {!loading && review?.status === "unavailable" && <p className={styles.muted} role="status">No completed provider identity scan is ready for review.</p>}
      {review?.scan && <>
        <div className={styles.summary}>
          <div><span>Source</span><strong>{review.scan.sourceKey}</strong></div>
          <div><span>Models</span><strong>{review.scan.candidateCount}</strong></div>
          <div><span>Captured</span><strong>{new Date(review.scan.completedAtUtc).toLocaleString()}</strong></div>
          <div><span>Review state</span><strong>{review.status === "reviewed" ? "Reviewed" : "Needs review"}</strong></div>
        </div>
        <p className={styles.digest}>Candidate set SHA-256: <code>{review.scan.candidateSetDigest}</code></p>
        <label className={styles.searchLabel} htmlFor="model-search">Filter model list</label>
        <input id="model-search" className={styles.search} type="search" value={query}
          onChange={(event) => { setQuery(event.target.value); setEntriesPage(1); setRouteFactsPage(1); setConfirmed(false); setRouteFactsConfirmed(false); }} placeholder="Search model ID or name" />
        <p className={styles.muted}>Showing {visibleEntries.length} matching identities. Review the exact model ID you plan to request; you do not need to attest to unrelated catalog entries. An unknown lifecycle stays unverified and cannot approve a route.</p>
        <ul ref={identityListRef} onScroll={markIdentityPageViewed} className={styles.list} tabIndex={0} aria-label="Complete model identity candidate list">
          {pagedEntries.map((entry) => <li key={entry.modelId}>
            <code>{entry.modelId}</code>
            {entry.displayName !== entry.modelId && <span>{entry.displayName}</span>}
            <small>{entry.lifecycle === "unknown" ? "Availability unverified" : `Lifecycle: ${entry.lifecycle}`}</small>
            <details className={styles.candidateEvidence}>
              <summary>Captured evidence · {entry.evidence.length}</summary>
              <p>Candidate SHA-256: <code>{entry.candidateDigest}</code></p>
              <ul>{entry.evidence.map((evidence, evidenceIndex) => <li key={`${evidence.observationId}-${evidence.responseDigest}-${evidenceIndex}`}>
                <span>Observed {new Date(evidence.fetchedAtUtc).toLocaleString()}</span>
                <span>Source URI: <code>{evidence.verifiedUri}</code></span>
                <span>Observation: <code>{evidence.observationId}</code></span>
                <span>Captured response SHA-256: <code>{evidence.responseDigest}</code></span>
              </li>)}</ul>
            </details>
            {identityReviewableLifecycle.has(entry.lifecycle) && <div className={styles.selectedReview}>
              {selectedIdentityReviews[entry.modelId] ? <span className={styles.success}>Identity reviewed · no route authority</span> : <>
                <label className={styles.selectedConfirm}>
                  <input type="checkbox" checked={selectedIdentityConfirmations[entry.modelId] === true}
                    disabled={submitting} onChange={(event) => setSelectedIdentityConfirmations((current) =>
                      ({ ...current, [entry.modelId]: event.target.checked }))} />
                  <span>I reviewed this exact model ID and its captured source evidence.</span>
                </label>
                <button type="button" className={styles.selectedReviewButton}
                  disabled={!selectedIdentityConfirmations[entry.modelId] || submitting}
                  onClick={() => void reviewSelectedIdentity(entry)}>
                  {submitting ? "Recording…" : "Record identity review"}
                </button>
              </>}
            </div>}
          </li>)}
          {visibleEntries.length === 0 && <li className={styles.muted}>No model IDs match this search.</li>}
        </ul>
        {visibleEntries.length > PAGE_SIZE && <PageControls page={entriesPage} pageCount={entriesPageCount}
          onPageChange={setEntriesPage} label="Model identity candidates" />}
        <details className={styles.evidence} open={routeFactsExpanded}
          onToggle={(event) => setRouteFactsExpanded(event.currentTarget.open)}>
          <summary>View captured OpenRouter route facts ({routeFacts?.scan?.candidateCount ?? 0})</summary>
          <p className={styles.muted}>These are claims from the captured public catalog response. They have not been independently verified and do not establish account access, accepted endpoints, current prices, capabilities, or permission to send data.</p>
          {routeFactsError && <p className="auth-error" role="alert">{routeFactsError}</p>}
          {!routeFacts && !routeFactsError && <p className={styles.muted} role="status">Loading captured facts…</p>}
          {routeFacts?.status === "unavailable" && <p className={styles.muted}>No completed route-facts capture is available.</p>}
          {routeFacts?.scan && <>
            <p className={styles.muted}>Capture: <a href={routeFacts.scan.verifiedUri} target="_blank" rel="noreferrer">official OpenRouter public model endpoint</a> · fetched {new Date(routeFacts.scan.fetchedAtUtc).toLocaleString()} · SHA-256 <code>{routeFacts.scan.capturedResponseDigest}</code></p>
            <p className={styles.muted}>Showing {visibleRouteFacts.length} matching captured entries, 50 per page.</p>
            <ul ref={routeFactsListRef} onScroll={markRouteFactPageViewed} className={styles.factList} tabIndex={0} aria-label="Captured OpenRouter route facts">
              {pagedRouteFacts.map((entry) => <li key={entry.modelId}>
                <details>
                  <summary><code>{entry.modelId}</code>{entry.displayName !== entry.modelId ? ` · ${entry.displayName}` : ""}</summary>
                  <dl>
                    <dt>Claimed context</dt><dd>{entry.facts.providerContextLengthTokens?.toLocaleString() ?? "Not provided"} tokens</dd>
                    <dt>Claimed top-provider context / completion</dt><dd>{entry.facts.topProviderContextLengthTokens?.toLocaleString() ?? "Not provided"} / {entry.facts.topProviderMaxCompletionTokens?.toLocaleString() ?? "not provided"} tokens</dd>
                    <dt>Claimed input / output modalities</dt><dd>{entry.facts.inputModalities?.join(", ") ?? "Not provided"} / {entry.facts.outputModalities?.join(", ") ?? "not provided"}</dd>
                    <dt>Claimed endpoint paths</dt><dd>{entry.facts.endpointPaths?.join(", ") ?? "Not provided"}</dd>
                    <dt>Claimed supported request parameters</dt><dd>{entry.facts.supportedParameters?.join(", ") ?? "Not provided"}</dd>
                    <dt>Claimed tokenizer</dt><dd>{entry.facts.tokenizer ?? "Not provided"}</dd>
                    <dt>Claimed top-provider moderation</dt><dd>{entry.facts.topProviderModerated === null ? "Not provided" : entry.facts.topProviderModerated ? "Moderated" : "Not moderated"}</dd>
                    <dt>Raw pricing values (uninterpreted)</dt><dd><pre>{entry.facts.rawPricingValues ? JSON.stringify(entry.facts.rawPricingValues, null, 2) : "Not provided"}</pre></dd>
                  </dl>
                </details>
              </li>)}
            </ul>
            {visibleRouteFacts.length > PAGE_SIZE && <PageControls page={routeFactsPage} pageCount={routeFactsPageCount}
              onPageChange={setRouteFactsPage} label="OpenRouter route facts" />}
            {routeFacts.scan.reviewStatus === "pending" && <>
              <p className={styles.muted}>Unfiltered pages scrolled to the end: {routeFactPagesViewed} of {unfilteredRouteFactPageCount}.</p>
              <label className={styles.confirm}>
                <input type="checkbox" checked={routeFactsConfirmed} disabled={!allRouteFactPagesViewed}
                  onChange={(event) => setRouteFactsConfirmed(event.target.checked)} />
                <span>I reviewed all {routeFacts.scan.candidateCount} captured source facts across the unfiltered list as provider claims only. This does not approve model capability, pricing, routes, or data egress.</span>
              </label>
              <button type="button" className="auth-submit" onClick={() => void confirmRouteFactsReview()}
                disabled={!routeFactsConfirmed || submitting}>
                {submitting ? "Recording source fact review…" : "Record source fact review"}
              </button>
            </>}
            {routeFacts.scan.reviewStatus === "reviewed" && <p className={styles.success} role="status">
              Source facts reviewed{routeFacts.scan.reviewedAtUtc
                ? ` on ${new Date(routeFacts.scan.reviewedAtUtc).toLocaleString()}` : ""}. This did not approve a route, tariff, or provider send.
            </p>}
          </>}
        </details>
        <details className={styles.evidence}>
          <summary>Capture evidence</summary>
          <p>Parser revision: <code>{review.scan.parserRevision}</code></p>
          <p>Source digest: <code>{review.scan.sourceDigest}</code></p>
          <p>Completed scan: <code>{review.scan.syncJobId}</code></p>
        </details>
        {review.status === "pending" && <details className={styles.evidence}>
          <summary>Review the entire model catalog ({review.scan.candidateCount} identities)</summary>
          <p>This broad review is optional. You can review one selected active model above. Full catalog review records provider identity facts only and grants no route or send authority.</p>
          <p className={styles.muted}>Unfiltered pages scrolled to the end: {identityPagesViewed} of {unfilteredIdentityPageCount}.</p>
          <label className={styles.confirm}>
            <input type="checkbox" checked={confirmed} disabled={!allIdentityPagesViewed}
              onChange={(event) => setConfirmed(event.target.checked)} />
            <span>I reviewed all {review.scan.candidateCount} model IDs and names across the unfiltered list. ({identityPagesViewed} of {unfilteredIdentityPageCount} pages viewed.)</span>
          </label>
          <button type="button" className="auth-submit" onClick={() => void confirmReview()}
            disabled={!confirmed || submitting}>{submitting ? "Recording review…" : "Record full catalog review"}</button>
        </details>}
        {review.status === "reviewed" && <p className={styles.success} role="status">
          Identity review recorded{review.scan.reviewedAtUtc ? ` on ${new Date(review.scan.reviewedAtUtc).toLocaleString()}` : ""}. Route authority was not granted.
        </p>}
      </>}
      {error && <p className="auth-error" role="alert">{error}</p>}
      {notice && <p className={styles.success} role="status">{notice}</p>}
      <Link className={styles.back} href={`/workspaces/${workspaceId}/settings/credentials`}>Back to provider keys</Link>
    </section>
  </main>;
}

function PageControls({ page, pageCount, onPageChange, label }: {
  page: number; pageCount: number; onPageChange(page: number): void; label: string;
}) {
  return <nav className={styles.pagination} aria-label={`${label} pages`}>
    <button type="button" className={styles.pageButton} disabled={page <= 1}
      onClick={() => onPageChange(page - 1)}>Previous</button>
    <span className={styles.muted} aria-live="polite">Page {page} of {pageCount}</span>
    <button type="button" className={styles.pageButton} disabled={page >= pageCount}
      onClick={() => onPageChange(page + 1)}>Next</button>
  </nav>;
}

async function responseMessage(response: Response): Promise<string> {
  try {
    const parsed = ApiErrorV1.safeParse(await response.json());
    if (parsed.success) return parsed.data.error.message;
  } catch { /* show the stable fallback below */ }
  return "Model identity review is temporarily unavailable.";
}
