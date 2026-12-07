"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import {
  ApiErrorV1, ByokCredentialManagementV1, ByokExecutionRouteOptionsV1,
  RunSnapshotV1, WorkRouteSelectionPinV1,
  type RunSnapshotV1 as RunSnapshot,
  type ByokExecutionRouteOptions as ByokRouteOptions,
} from "@noitra/contracts/v1";
import {
  WarSoulRouteAdmissionReceiptV2, WarSoulRouteQuoteRequestV2,
  WarSoulRouteQuoteResponseV2,
  type WarSoulRouteQuoteRequestV2 as WarSoulQuoteRequest,
  type WarSoulRouteQuoteResponseV2 as WarSoulQuoteResponse,
} from "@noitra/contracts/v2";
import { BrandLogo } from "@/components/brand/brand-logo";
import { DsrtIcon } from "@/components/icons/dsrt-icon";
import { ResponseActions } from "@/components/work/response-actions";
import { MarkdownContent } from "@/components/work/markdown-content";
import { PublishedAnswer } from "@/components/work/published-answer";
import { DemoExecutionPanel } from "@/components/work/demo-execution-panel";
import { releasedAmplificationStatusV1 } from "@/lib/amplification-status";
import styles from "./work-progress.module.css";

type Route = ByokRouteOptions["routes"][number];
type Props = { workspaceId: string; workspaceLabel: string; available: boolean; workspaceAllowed: boolean; executionReleased: boolean; demoExecutionAvailable?: boolean };
function recoveryStorageKey(workspaceId: string) { return `noitra:pending-war-soul:v1:${workspaceId}`; }
type PendingWarSoulQuote = { prompt: string; bindingId: string; request: WarSoulQuoteRequest; response: WarSoulQuoteResponse };

function formatUsdMicros(value: string): string {
  const micros = BigInt(value);
  return `$${(micros / 1_000_000n).toString()}.${(micros % 1_000_000n).toString().padStart(6, "0")}`;
}

function formatUnits(value: string): string { return BigInt(value).toLocaleString("en-US"); }

type RecordedActivity = { seq: string; occurredAt: string; label: string; inProgress?: boolean };

function activityTime(value: string): string {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(timestamp)
    : "";
}

function recordedActivities(snapshot: RunSnapshot): RecordedActivity[] {
  const events: RecordedActivity[] = [];
  const activePipelineStarts = new Map<string, string>();
  const activeExecutionPreparation = new Map<string, string>();
  const activeExecutionStreaming = new Map<string, string>();
  const executionKey = (laneId: unknown, executionJobId: unknown) =>
    typeof laneId === "string" && typeof executionJobId === "string" ? `${laneId}:${executionJobId}` : undefined;
  const clearExecution = (activities: Map<string, string>, laneId: unknown, executionJobId: unknown) => {
    if (typeof laneId !== "string") return;
    if (typeof executionJobId === "string") activities.delete(`${laneId}:${executionJobId}`);
    else for (const key of activities.keys()) if (key.startsWith(`${laneId}:`)) activities.delete(key);
  };

  for (const event of snapshot.events) {
    if (event.kind === "AssessmentStarted") activePipelineStarts.set("assessment", event.seq);
    else if (event.kind === "AssessmentCompleted" || event.kind === "AssessmentFailed") activePipelineStarts.delete("assessment");
    else if (event.kind === "ContextPackStarted") activePipelineStarts.set("context_pack", event.seq);
    else if (event.kind === "ContextPackCompleted" || event.kind === "ContextPackFailed") activePipelineStarts.delete("context_pack");
    else if (event.kind === "PlanStarted") activePipelineStarts.set("planning", event.seq);
    else if (event.kind === "PlanPrepared" || event.kind === "PlanPartial"
      || event.kind === "PlanClarificationRequired" || event.kind === "PlanBlocked") activePipelineStarts.delete("planning");

    if (event.kind === "ExecutionNodeStarted" || event.kind === "ExecutionRequestPrepared") {
      const key = executionKey(event.payload.laneId, event.payload.executionJobId);
      if (key) activeExecutionPreparation.set(key, event.seq);
    } else if (event.kind === "ExecutionModelStreaming") {
      const key = executionKey(event.payload.laneId, event.payload.executionJobId);
      if (key) {
        activeExecutionPreparation.delete(key);
        activeExecutionStreaming.set(key, event.seq);
      }
    } else if (event.kind === "ExecutionModelProgress") {
      const key = executionKey(event.payload.laneId, event.payload.executionJobId);
      if (key) activeExecutionStreaming.set(key, event.seq);
    } else if (event.kind === "ExecutionNodeCompleted" || event.kind === "ExecutionFailed") {
      clearExecution(activeExecutionPreparation, event.payload.laneId, event.payload.executionJobId);
      clearExecution(activeExecutionStreaming, event.payload.laneId, event.payload.executionJobId);
    }
    if (event.kind === "RunTerminal") {
      activePipelineStarts.clear();
      activeExecutionPreparation.clear();
      activeExecutionStreaming.clear();
    }
  }
  const inProgressSequences = new Set([
    ...activePipelineStarts.values(),
    ...activeExecutionPreparation.values(),
    ...activeExecutionStreaming.values(),
  ]);

  for (const event of snapshot.events) {
    let label: string | undefined;
    switch (event.kind) {
      case "RunAccepted": label = "Request accepted"; break;
      case "IntakePreflightCompleted": label = event.payload.stageDisposition === "allowed"
        ? "Input preflight passed" : event.payload.stageDisposition === "blocked"
          ? "Input preflight blocked this run" : "Input preflight result recorded"; break;
      case "AssessmentStarted": label = "Assessing request"; break;
      case "AssessmentCompleted": label = "Request assessment recorded"; break;
      case "AssessmentFailed": label = "Request assessment failed"; break;
      case "ContextPackStarted": label = "Building authorized context"; break;
      case "ContextPackCompleted": label = "Context pack recorded"; break;
      case "ContextPackFailed": label = "Context processing could not continue"; break;
      case "PlanStarted": label = "Preparing bounded execution plan"; break;
      case "PlanPrepared": label = "Execution plan prepared"; break;
      case "PlanPartial": label = "Plan prepared for an eligible subset"; break;
      case "PlanClarificationRequired": label = "Clarification needed before execution"; break;
      case "PlanBlocked": label = "Planning stopped at a required condition"; break;
      case "RouteSelectionFailed": label = "No eligible execution route"; break;
      case "ExecutionNodeStarted": label = "Preparing model request"; break;
      case "ExecutionRequestPrepared": label = "Model request prepared and checked"; break;
      case "ExecutionModelStreaming": label = "Model response streaming"; break;
      case "ExecutionModelProgress": {
        const amount = formatResponseBytes(event.payload.bytesReceived);
        label = amount ? `Model response streaming · ${amount}` : "Model response streaming";
        break;
      }
      case "ExecutionNodeCompleted": label = "Model response captured"; break;
      case "ExecutionFailed": label = "Model step failed or needs recovery"; break;
      case "EvaluatedAnswerPublished": label = "Verified result published"; break;
      case "RunTerminal": label = event.payload.status === "succeeded" ? "Run completed"
        : event.payload.status === "incomplete" ? "Run incomplete"
          : event.payload.status === "cancelled" ? "Run cancelled" : "Run failed"; break;
    }
    if (label) events.push({ seq: event.seq, occurredAt: event.occurredAt, label,
      inProgress: inProgressSequences.has(event.seq) });
  }
  return events;
}

function formatResponseBytes(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 2_097_152) return "";
  if (value < 1_024) return `${value} B received`;
  return `${(value / 1_024).toFixed(value >= 10_240 ? 0 : 1)} KB received`;
}

function ActivityRows({ items, runId }: { items: RecordedActivity[]; runId: string }) {
  return <ol className={styles.activityList} aria-label="Recorded run events">
    {items.map((item) => <li className={styles.activityItem} key={`${runId}-${item.seq}`}>
      <span className={styles.eventLabel}>{item.label}</span>
      <span className={styles.eventMeta}><time className={styles.eventTime} dateTime={item.occurredAt}>
        {activityTime(item.occurredAt)}
      </time><span className={styles.eventSequence}>#{item.seq}</span></span>
    </li>)}
  </ol>;
}

function activityTerminalSummary(snapshot: RunSnapshot, amplifiedResultReleased: boolean): string {
  const terminal = [...snapshot.events].reverse().find((event) => event.kind === "RunTerminal");
  const startedAt = Date.parse(snapshot.createdAt);
  const endedAt = Date.parse(terminal?.occurredAt ?? "");
  const seconds = Number.isFinite(startedAt) && Number.isFinite(endedAt)
    ? Math.max(0, Math.floor((endedAt - startedAt) / 1_000)) : null;
  const summary = snapshot.status === "succeeded"
    ? releasedAmplificationStatusV1(amplifiedResultReleased) ?? `Run ${snapshot.status}`
    : `Run ${snapshot.status}`;
  if (seconds === null) return summary;
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  return `${summary} · ${elapsed}`;
}

function ActivityStrip({ items, runId, active, terminalSummary }: {
  items: RecordedActivity[];
  runId: string;
  active: boolean;
  terminalSummary: string;
}) {
  const currentSeq = active ? [...items].reverse().find((item) => item.inProgress)?.seq : undefined;
  return <details className={`${styles.activity}${active ? ` ${styles.activityRunning}` : ""}`} aria-busy={active}>
    <summary className={styles.activitySummary} aria-label={active
      ? "System activity is processing. Open to view recorded backend events."
      : "System activity. Open to view recorded backend events."}>
      <span className={styles.activityLines} key={active ? items.at(-1)?.seq ?? "waiting" : `terminal-${terminalSummary}`}>
        {active ? items.slice(-3).map((item) => <span key={item.seq}
          className={`${styles.activityLine}${item.seq === currentSeq ? ` ${styles.currentActivityLine}` : ""}`}
          aria-live={item.seq === currentSeq ? "polite" : undefined} aria-current={item.seq === currentSeq ? "step" : undefined}>
          {item.label}
        </span>) : <span className={styles.activityTerminal}>{terminalSummary}</span>}
      </span>
      <span className={styles.activityDisclosure}>{items.length} updates · Details</span>
    </summary>
    <ActivityRows items={items} runId={runId} />
  </details>;
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try { const parsed = ApiErrorV1.safeParse(await response.json()); return parsed.success ? parsed.data.error.message : fallback; }
  catch { return fallback; }
}

export function WarSoulChat({ workspaceId, workspaceLabel, available, workspaceAllowed, executionReleased, demoExecutionAvailable = false }: Props) {
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const mobileNavigationRef = useRef<HTMLElement>(null);
  const mobileMenuToggleRef = useRef<HTMLButtonElement>(null);
  const previousMobileNavigationOpen = useRef(false);
  useEffect(() => {
    try { setSidebarCollapsed(window.localStorage.getItem("noitra:sidebar-collapsed:v1") === "true"); }
    catch { /* Sidebar preference is optional; keep the expanded default when storage is unavailable. */ }
  }, []);
  useEffect(() => {
    try { window.localStorage.setItem("noitra:sidebar-collapsed:v1", String(sidebarCollapsed)); }
    catch { /* Sidebar preference is optional and contains no workspace data. */ }
  }, [sidebarCollapsed]);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [selectedBinding, setSelectedBinding] = useState("");
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [pendingQuote, setPendingQuote] = useState<PendingWarSoulQuote | null>(null);
  const [snapshot, setSnapshot] = useState<RunSnapshot | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const active = snapshot !== null && ["queued", "running"].includes(snapshot.status);

  useEffect(() => {
    const viewport = window.matchMedia("(max-width: 760px)");
    function closeOnDesktop() {
      if (!viewport.matches) setMobileNavigationOpen(false);
    }
    viewport.addEventListener("change", closeOnDesktop);
    return () => viewport.removeEventListener("change", closeOnDesktop);
  }, []);

  useEffect(() => {
    const wasOpen = previousMobileNavigationOpen.current;
    previousMobileNavigationOpen.current = mobileNavigationOpen;
    if (!window.matchMedia("(max-width: 760px)").matches) return;
    if (mobileNavigationOpen && !wasOpen) {
      mobileNavigationRef.current?.querySelector<HTMLElement>(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )?.focus();
    } else if (!mobileNavigationOpen && wasOpen) {
      mobileMenuToggleRef.current?.focus();
    }
    if (!mobileNavigationOpen) return;
    const priorOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function keepFocusInNavigation(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      const items = [...(mobileNavigationRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? [])].filter((item) => item.offsetParent !== null);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || !mobileNavigationRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !mobileNavigationRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setMobileNavigationOpen(false);
    }
    window.addEventListener("keydown", closeOnEscape);
    window.addEventListener("keydown", keepFocusInNavigation);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("keydown", keepFocusInNavigation);
      document.body.style.overflow = priorOverflow;
    };
  }, [mobileNavigationOpen]);

  useEffect(() => {
    try { setRecoveryKey(window.sessionStorage.getItem(recoveryStorageKey(workspaceId)) ?? ""); }
    catch { setError("Submission recovery is unavailable in this browser session."); }
  }, [workspaceId]);

  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    setRouteLoading(true);
    void (async () => {
      const response = await fetch(`/api/v1/workspaces/${workspaceId}/credentials`, { cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal });
      if (!response.ok) throw new Error(await errorMessage(response, "Provider routes are unavailable."));
      const credentials = ByokCredentialManagementV1.safeParse(await response.json());
      if (!credentials.success) throw new Error("Provider settings returned an invalid response.");
      const activeCredentials = credentials.data.credentials.filter((credential) => credential.state === "active");
      const lists = await Promise.all(activeCredentials.map(async (credential) => {
        const routeResponse = await fetch(`/api/v1/workspaces/${workspaceId}/credentials/${credential.credentialHandleId}/routes`, { cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal });
        if (!routeResponse.ok) throw new Error(await errorMessage(routeResponse, "Approved provider routes are unavailable."));
        const parsed = ByokExecutionRouteOptionsV1.safeParse(await routeResponse.json());
        if (!parsed.success || parsed.data.credentialHandleId !== credential.credentialHandleId) throw new Error("Provider route settings returned an invalid response.");
        return parsed.data.routes;
      }));
      if (controller.signal.aborted) return;
      const result = lists.flat().sort((a, b) => `${a.providerKey}:${a.displayName}:${a.modelId}`.localeCompare(`${b.providerKey}:${b.displayName}:${b.modelId}`));
      setRoutes(result);
      setSelectedBinding((current) => result.some((item) => item.bindingId === current) ? current : result.length === 1 ? result[0]!.bindingId : "");
    })().catch((caught: unknown) => {
      if (!controller.signal.aborted) { setRoutes([]); setRouteError(caught instanceof Error ? caught.message : "Approved provider routes are unavailable."); }
    }).finally(() => { if (!controller.signal.aborted) setRouteLoading(false); });
    return () => controller.abort();
  }, [available, workspaceId]);

  useEffect(() => {
    if (!snapshot || !["queued", "running"].includes(snapshot.status)) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const response = await fetch(`/api/v1/workspaces/${workspaceId}/runs/${snapshot.runId}`, { headers: { Accept: "application/json" }, cache: "no-store" });
        if (!response.ok) throw new Error(await errorMessage(response, "Saved run status is unavailable."));
        const parsed = RunSnapshotV1.safeParse(await response.json());
        if (!parsed.success) throw new Error("Run status returned an invalid response.");
        if (!disposed) setSnapshot(parsed.data);
      } catch (caught) { if (!disposed) setError(caught instanceof Error ? caught.message : "Run status is unavailable."); }
    };
    const timer = setInterval(() => void refresh(), 2_500);
    void refresh();
    return () => { disposed = true; clearInterval(timer); };
  }, [snapshot?.runId, snapshot?.status, workspaceId]);

  const route = useMemo(() => routes.find((item) => item.bindingId === selectedBinding), [routes, selectedBinding]);
  const activities = useMemo(() => snapshot ? recordedActivities(snapshot) : [], [snapshot]);
  const rawLaneResult = snapshot?.lanes.find((lane) => lane.kind === "raw")?.result;
  const rawModelId = rawLaneResult && "requestedModelId" in rawLaneResult ? rawLaneResult.requestedModelId : null;
  const soulLaneResult = snapshot?.lanes.find((lane) => lane.kind === "soul")?.result;
  const soulResultReleased = !!soulLaneResult && "releaseReportDigest" in soulLaneResult;
  const terminalSummary = snapshot ? activityTerminalSummary(snapshot, soulResultReleased) : "Run status unavailable";
  async function findSubmission(key: string) {
    const response = await fetch(`/api/v2/workspaces/${workspaceId}/war-soul/runs/by-submission`, {
      headers: { Accept: "application/json", "Idempotency-Key": key }, cache: "no-store",
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(await errorMessage(response, "Submission status could not be checked."));
    const receipt = WarSoulRouteAdmissionReceiptV2.safeParse(await response.json());
    if (!receipt.success) throw new Error("Submission lookup returned an invalid War Mode receipt.");
    return receipt.data;
  }
  async function openReceipt(receipt: ReturnType<typeof WarSoulRouteAdmissionReceiptV2.parse>) {
    const response = await fetch(receipt.statusUrl, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!response.ok) throw new Error(await errorMessage(response, "Run status is temporarily unavailable."));
    const parsed = RunSnapshotV1.safeParse(await response.json());
    if (!parsed.success) throw new Error("Run status returned an invalid response.");
    try { window.sessionStorage.removeItem(recoveryStorageKey(workspaceId)); } catch { /* The validated run snapshot is available. */ }
    setRecoveryKey("");
    setPendingQuote(null);
    setSnapshot(parsed.data);
  }
  async function checkSubmission() {
    if (!recoveryKey || pending) return;
    setPending(true); setError("");
    try {
      const receipt = await findSubmission(recoveryKey);
      if (!receipt) { setError("No receipt is visible yet. Check again before submitting another request."); return; }
      await openReceipt(receipt);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Submission status could not be checked."); }
    finally { setPending(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || !route || pending || active || recoveryKey || !prompt.trim()) return;
    const body = WarSoulRouteQuoteRequestV2.parse({ schemaVersion: 2,
      mode: { kind: "war_soul", routeSelection: WorkRouteSelectionPinV1.parse({ kind: "byok_model", credentialHandleId: route.credentialHandleId, credentialEpoch: route.credentialEpoch, bindingId: route.bindingId, requestedModelId: route.modelId }) },
      input: { text: prompt, attachmentIds: [] },
    });
    const quoteIsCurrent = pendingQuote !== null && pendingQuote.prompt === prompt
      && pendingQuote.bindingId === route.bindingId && Date.parse(pendingQuote.response.expiresAt) > Date.now();
    if (!quoteIsCurrent) {
      setPending(true); setError(""); setPendingQuote(null);
      try {
        const quoteResponse = await fetch(`/api/v2/workspaces/${workspaceId}/war-soul/quotes`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body), cache: "no-store" });
        if (!quoteResponse.ok) throw new Error(await errorMessage(quoteResponse, "A War Mode quote could not be created."));
        const quote = WarSoulRouteQuoteResponseV2.safeParse(await quoteResponse.json());
        if (!quote.success) throw new Error("The workspace returned an invalid War Mode quote.");
        setPendingQuote({ prompt, bindingId: route.bindingId, request: body, response: quote.data });
      } catch (caught) { setError(caught instanceof Error ? caught.message : "A War Mode quote could not be created."); }
      finally { setPending(false); }
      return;
    }

    setPending(true); setError(""); setSnapshot(null);
    try {
      const quote = pendingQuote;
      if (!quote || quote.prompt !== prompt || quote.bindingId !== route.bindingId
        || Date.parse(quote.response.expiresAt) <= Date.now()) {
        throw new Error("The War Mode quote expired or no longer matches this request. Request a fresh quote before sending.");
      }
      const submissionKey = crypto.randomUUID();
      try { window.sessionStorage.setItem(recoveryStorageKey(workspaceId), submissionKey); }
      catch { throw new Error("This browser cannot store the recovery key, so the run was not submitted."); }
      setRecoveryKey(submissionKey);
      const submitAdmission = () => fetch(`/api/v2/workspaces/${workspaceId}/war-soul/runs`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": submissionKey }, body: JSON.stringify({ ...quote.request, quoteId: quote.response.quoteId }), cache: "no-store" });
      let receipt: ReturnType<typeof WarSoulRouteAdmissionReceiptV2.parse> | null = null;
      let admissionResponse: Response | null = null;
      try { admissionResponse = await submitAdmission(); } catch { /* Resolve with the stable idempotency key. */ }
      if (admissionResponse?.ok) {
        const parsed = WarSoulRouteAdmissionReceiptV2.safeParse(await admissionResponse.json());
        if (!parsed.success) throw new Error("The workspace returned an invalid War Mode admission receipt.");
        receipt = parsed.data;
      } else if (admissionResponse && admissionResponse.status < 500) {
        try { window.sessionStorage.removeItem(recoveryStorageKey(workspaceId)); } catch { /* No run was accepted. */ }
        setRecoveryKey("");
        throw new Error(await errorMessage(admissionResponse, "The War Mode run could not be admitted."));
      }
      if (!receipt) receipt = await findSubmission(submissionKey);
      if (!receipt) {
        try { admissionResponse = await submitAdmission(); } catch { /* A final lookup resolves the same key. */ }
        if (admissionResponse?.ok) {
          const parsed = WarSoulRouteAdmissionReceiptV2.safeParse(await admissionResponse.json());
          if (!parsed.success) throw new Error("The workspace returned an invalid War Mode admission receipt.");
          receipt = parsed.data;
        } else if (admissionResponse && admissionResponse.status < 500) {
          try { window.sessionStorage.removeItem(recoveryStorageKey(workspaceId)); } catch { /* No run was accepted. */ }
          setRecoveryKey("");
          throw new Error(await errorMessage(admissionResponse, "The War Mode run could not be admitted."));
        }
      }
      if (!receipt) receipt = await findSubmission(submissionKey);
      if (!receipt) throw new Error("The submission may have been accepted, but its status is not confirmed. Check status before sending again.");
      setPrompt("");
      setPendingQuote(null);
      await openReceipt(receipt);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "The War Mode request could not be submitted."); }
    finally { setPending(false); }
  }

  return <main className={`page-shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
    <aside ref={mobileNavigationRef} id="workspace-navigation" className={`sidebar${mobileNavigationOpen ? " mobile-open" : ""}`} aria-label="Main navigation">
      <div className="brand-row">
        <Link className="brand" href={`/workspaces/${workspaceId}`} onClick={() => setMobileNavigationOpen(false)}><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
        <button className="sidebar-collapse" type="button" aria-controls="workspace-navigation"
          aria-label={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"} title={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
          aria-expanded={!sidebarCollapsed} onClick={() => setSidebarCollapsed((value) => !value)}><DsrtIcon name="collapse" /></button>
      </div>
      <Link className="nav-item" href={`/workspaces/${workspaceId}`} onClick={() => setMobileNavigationOpen(false)}><DsrtIcon name="work" size={20} /><span>Work Mode</span></Link>
      <div className="nav-item active" aria-current="page"><DsrtIcon name="war" size={20} /><span>War Mode</span></div>
      <Link className="nav-item" href={`/workspaces/${workspaceId}/settings/credentials`} onClick={() => setMobileNavigationOpen(false)}><DsrtIcon name="key" /><span>Provider keys</span></Link>
      <div className="sidebar-spacer" /><div className="workspace-status"><div><strong>{workspaceLabel}</strong><small>Raw + DSRT amplified comparison</small></div></div>
    </aside>
    <button className="mobile-nav-backdrop" type="button" hidden={!mobileNavigationOpen}
      aria-label="Close navigation" onClick={() => setMobileNavigationOpen(false)} />
    <section className="main-panel chat-main" inert={mobileNavigationOpen}>
      <header className="topbar">
        <button ref={mobileMenuToggleRef} className="mobile-menu-toggle" type="button" aria-label={mobileNavigationOpen ? "Close navigation" : "Open navigation"}
          aria-controls="workspace-navigation" aria-expanded={mobileNavigationOpen}
          onClick={() => setMobileNavigationOpen((open) => !open)}><DsrtIcon name="menu" /></button>
        <div className="breadcrumb">{workspaceLabel}<span>/</span>War Mode</div><span className="workspace-product-label">Noitra N4</span>
      </header>
      <section className="chat-scroll" aria-label="War Mode comparison">
        {demoExecutionAvailable ? <DemoExecutionPanel workspaceId={workspaceId} mode="war" /> : <>
        {!snapshot && <section className="welcome-wrap chat-welcome"><div className="welcome-brand"><BrandLogo size="large" /></div>
          <h1>Compare Raw and Amplified</h1>
          <p className="intro">Both lanes use the same prompt and selected provider model. Raw shows the direct provider response; DSRT amplified shows the result produced by the Noitra execution plan. Verification status is shown only when a recorded release report is available.</p>
          {!executionReleased && <div className="setup-note"><span className="setup-icon">i</span><p><strong>War Mode execution is not released.</strong> The send gate only controls whether provider calls may run; it does not prove the amplification engine works. This workspace still needs a qualified route, an active amplification recipe, and verified Raw-versus-Amplified results. Changing workspace entitlements will not open the system gate.</p></div>}
          {executionReleased && !workspaceAllowed && <div className="setup-note"><span className="setup-icon">i</span><p><strong>War Mode is not enabled for this workspace.</strong> Ask a workspace owner to enable its mode entitlement.</p></div>}
          {available && routeError && <p className="inline-error" role="alert">{routeError}</p>}
          {available && !routeLoading && !routeError && routes.length === 0 && <div className="setup-note"><span className="setup-icon">i</span><p><strong>No approved BYOK route is available.</strong> Add a provider key, then have an administrator approve an executable model route.</p></div>}
          <div className="principles"><div><DsrtIcon name="document" size={18}/><span>Same prompt, one selected model</span></div><div><DsrtIcon name="activity" size={18}/><span>Two recorded result lanes</span></div><div><DsrtIcon name="receipt" size={18}/><span>Provider charges billed directly</span></div></div>
        </section>}
        {snapshot && <article className="conversation"><div className="user-message"><span className="message-role">YOU</span><p>{snapshot.input.text}</p></div>
          <section className="progress-band" aria-label="Run status"><div className="progress-head" role="status"><strong>{snapshot.status === "queued" ? "Waiting for workers" : snapshot.status === "running" ? "Processing both lanes" : `Run ${snapshot.status}`}</strong></div>
            <ol className="activity-list" aria-label="Lane status">{snapshot.lanes.map((lane) => <li key={lane.id}><span className="event-label">{lane.kind === "raw" ? "Raw provider response" : "DSRT amplified result"}</span><span className="event-sequence">{lane.status}</span></li>)}</ol>
          </section>
          <section className={styles.comparison} aria-label="Raw and amplified result comparison">
            <div className={styles.comparisonHeading}><strong>BYOK comparison</strong><span>{rawModelId ?? "Same selected model"}</span></div>
            <div className={styles.comparisonGrid}>{snapshot.lanes.map((lane) => <div className={`assistant-message ${styles.comparisonPanel}`} key={lane.id}>
            <span className="message-role">{lane.kind === "raw" ? "RAW PROVIDER RESPONSE" : "DSRT AMPLIFIED"}</span>
            {lane.kind === "soul" && active && activities.length === 0 && <div className={styles.activity} role="status"><div className={styles.activitySummary}><span className={styles.activityLines}><span className={styles.activityTerminal}>Waiting for the first recorded backend event</span></span></div></div>}
            {lane.kind === "soul" && activities.length > 0 && (active || !soulResultReleased)
              && <ActivityStrip items={activities} runId={snapshot.runId} active={active} terminalSummary={terminalSummary} />}
            {lane.result && "content" in lane.result ? lane.result.kind === "evaluated_answer"
              ? <PublishedAnswer content={lane.result.content} contentSha256={lane.result.contentSha256}
                fileName={`noitra-${lane.kind}-${snapshot.runId}-${lane.id}`} />
              : <><MarkdownContent content={lane.result.content} /><ResponseActions text={lane.result.content} fileName={`noitra-${lane.kind}-${snapshot.runId}-${lane.id}`} /></>
              : lane.result && "message" in lane.result ? <><p>{lane.result.message}</p><ResponseActions text={lane.result.message} fileName={`noitra-${lane.kind}-${snapshot.runId}-${lane.id}`} /></> : <p>{lane.status === "failed" ? "This lane failed. No result was published." : "No result has been published for this lane yet."}</p>}
            {lane.result && "assurance" in lane.result && <span className="fixture-label">Direct provider output · not amplified</span>}
            {lane.result && "releaseReportDigest" in lane.result && <span className="fixture-label">Verified result · report {lane.result.releaseReportDigest.slice(0, 12)}</span>}
          </div>)}</div>
          </section>
        </article>}
        </>}
      {recoveryKey && <div className="inline-notice" role="status">A submission may already be accepted. Check its saved status before sending anything else. <button className="reconcile-button" type="button" onClick={() => void checkSubmission()} disabled={pending}>Check submission status</button></div>}
      {error && <div className="inline-error" role="alert">{error}</div>}
      </section>
      {!demoExecutionAvailable && <div className="composer-wrap">
        {available && <label className="composer-hint" htmlFor="war-soul-route">Approved provider model<select id="war-soul-route" value={selectedBinding} onChange={(event) => { setPendingQuote(null); setSelectedBinding(event.currentTarget.value); }} disabled={pending || active || routeLoading}><option value="">{routeLoading ? "Loading approved routes…" : "Choose a provider model"}</option>{routes.map((item) => <option key={item.bindingId} value={item.bindingId}>{item.providerKey} · {item.displayName} ({item.modelId})</option>)}</select></label>}
        {pendingQuote && (() => {
          const exposure = pendingQuote.response.executionExposure;
          const quotedRoute = routes.find((item) => item.bindingId === pendingQuote.bindingId);
          return <section className={`inline-notice ${styles.quoteReview}`} aria-label="War Mode quote review">
            <h2>Review before comparing</h2>
            <p>{quotedRoute ? `${quotedRoute.providerKey} · ${quotedRoute.displayName} (${quotedRoute.modelId})` : "Selected approved provider model"} · same model for Raw and DSRT amplified</p>
            <dl>
              <div><dt>Noitra per-run exposure limit</dt><dd>{formatUsdMicros(exposure.perRunUsdMicros)}</dd></div>
              <div><dt>Raw lane internal limit</dt><dd>{formatUsdMicros(exposure.rawLaneUsdMicros)}</dd></div>
              <div><dt>DSRT amplified lane internal limit</dt><dd>{formatUsdMicros(exposure.soulLaneUsdMicros)}</dd></div>
              <div><dt>Rolling internal limit</dt><dd>{formatUsdMicros(exposure.rollingUsdMicros)} / {Math.round(exposure.rollingWindowSeconds / 60)} min</dd></div>
              {exposure.resourceLimits.map((limit) => <div key={limit.resourceUnit}>
                <dt>{limit.resourceUnit === "compute_ms" ? "Compute time" : limit.resourceUnit === "token" ? "Tokens" : "Requests"} · per run / Raw / amplified / rolling</dt>
                <dd>{formatUnits(limit.perRunUnits)} / {formatUnits(limit.rawLaneUnits)} / {formatUnits(limit.soulLaneUnits)} / {formatUnits(limit.rollingUnits)}</dd>
              </div>)}
            </dl>
            <p>No provider price estimate is available. Your provider bills both lanes directly; these internal limits do not cap that invoice. This quote reserves no funds and expires {new Date(pendingQuote.response.expiresAt).toLocaleTimeString()}.</p>
            <p>Press Run comparison again to accept these limits and submit both lanes.</p>
            <button type="button" onClick={() => setPendingQuote(null)} disabled={pending}>Discard quote</button>
          </section>;
        })()}
        <form className="composer-card chat-composer" onSubmit={(event) => void submit(event)}>
          <label className="sr-only" htmlFor="war-soul-prompt">Message DSRT amplified</label>
          <textarea id="war-soul-prompt" value={prompt} onChange={(event) => { setPendingQuote(null); setPrompt(event.currentTarget.value); }} placeholder={available ? "Enter a task to compare Raw and amplified output…" : "War Mode execution is not available yet."} maxLength={16_384} disabled={!available || !route || pending || active || Boolean(recoveryKey)} />
          <div className="composer-footer"><div className="composer-tools"><span>{new TextEncoder().encode(prompt).byteLength.toLocaleString()} / 16,384 UTF-8 bytes · provider charges billed directly</span></div><button className="send-button" type="submit" disabled={!available || !route || pending || active || Boolean(recoveryKey) || !prompt.trim()} aria-label={pendingQuote ? "Confirm quote and run comparison" : "Get War Mode quote"}>{pending ? <span className="button-spinner"/> : <DsrtIcon name="send" />}</button></div>
        </form>
        <p className="composer-hint">{pendingQuote ? "Review the quote above. Run comparison again to accept these limits and submit both lanes." : "Run comparison to review Noitra’s internal limits before either lane is admitted."}</p>
      </div>}
    </section>
  </main>;
}


