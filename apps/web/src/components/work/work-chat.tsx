"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AdmissionReceiptV1,
  ApiErrorV1,
  LaneKindV1,
  QuoteRequestV1,
  QuoteResponseV1,
  RunProgressSignalV1,
  RunHistoryV1,
  RunSnapshotV1,
  ByokCredentialManagementV1,
  ByokExecutionRouteOptionsV1,
  UuidV1,
  WorkRouteSelectionPinV1,
  type AdmissionReceiptV1 as AdmissionReceipt,
  type AdmissionRequestV1 as AdmissionRequest,
  type RunHistoryItemV1 as RunHistoryItem,
  type RunSnapshotV1 as RunSnapshot,
  type ByokExecutionRouteOptions,
  type WorkspaceEntryV1,
} from "@noitra/contracts/v1";
import {
  WorkRouteAdmissionReceiptV2,
  WorkRouteAdmissionRequestV2,
  WorkRouteQuoteRequestV2,
  WorkRouteQuoteResponseV2,
  type WorkRouteAdmissionRequestV2 as WorkRouteAdmissionRequest,
  type WorkRouteAdmissionReceiptV2 as WorkRouteAdmissionReceipt,
  type WorkRouteQuoteRequestV2 as WorkRouteQuoteRequest,
  type WorkRouteQuoteResponseV2 as WorkRouteQuoteResponse,
  type WorkRouteSelectionV2,
} from "@noitra/contracts/v2";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";
import styles from "./work-progress.module.css";
import { BrandLogo } from "@/components/brand/brand-logo";
import { DsrtIcon } from "@/components/icons/dsrt-icon";
import { ByokSetupChecklist } from "@/components/work/byok-setup-checklist";
import { ResponseActions } from "@/components/work/response-actions";
import { MarkdownContent } from "@/components/work/markdown-content";
import { DemoExecutionPanel } from "@/components/work/demo-execution-panel";
import { PublishedAnswer } from "@/components/work/published-answer";
import { releasedAmplificationStatusV1 } from "@/lib/amplification-status";

type TurnStatus = "submitting" | "queued" | "running" | "succeeded" | "incomplete" | "failed" | "cancelled";
type Turn = {
  id: string;
  prompt: string;
  status: TurnStatus;
  runId?: string;
  snapshot?: RunSnapshot;
  submissionKey?: string;
  admissionBody?: SubmissionAdmission;
  uncertain?: boolean;
  error?: string;
};

type SubmissionAdmission = AdmissionRequest | WorkRouteAdmissionRequest;
type SubmissionReceipt = AdmissionReceipt | WorkRouteAdmissionReceipt;
type PendingByokQuote = {
  prompt: string;
  bindingId: string;
  request: WorkRouteQuoteRequest;
  response: WorkRouteQuoteResponse;
};

class SubmissionUnconfirmedError extends Error {}

function pendingSubmissionKey(workspaceId: string): string {
  return `noitra:pending-submission:v1:${workspaceId}`;
}

const terminalStatuses = new Set<TurnStatus>(["succeeded", "incomplete", "failed", "cancelled"]);

function executionDisclosure(profile: WorkspaceEntryV1["executionProfile"]) {
  if (profile === "fixture") return {
    sidebar: "Fixture · no model calls",
    title: "Fixture environment.",
    detail: "This workspace checks request admission and worker plumbing. It does not produce model answers or call external providers.",
    placeholder: "Ask Noitra to check the fixture workflow…",
    disclaimer: "Fixture runs do not call a model.",
  };
  if (profile === "live") return {
    sidebar: "Live · Auto or BYOK",
    title: "Auto routing is available.",
    detail: "Auto uses configured Noitra routes. BYOK uses the exact model selected for your verified provider key after route and execution checks pass. No catalog-wide model review is required.",
    placeholder: "Ask Noitra to work on a task…",
    disclaimer: "Provider calls are billed by the provider. No cost or savings estimate is shown unless it is measured.",
  };
  return {
    sidebar: "Execution awaiting release",
    title: "Model execution is not released.",
    detail: "Task submissions are paused until a scoped release is approved. Opening the send gate alone does not prove amplification: this workspace also needs an authorized route, an active recipe, and qualified verification.",
    placeholder: "Model execution is not available yet.",
    disclaimer: "No provider request will be sent. Amplification quality and savings are not yet measured.",
  };
}

function statusFromSnapshot(snapshot: RunSnapshot): TurnStatus {
  return snapshot.status;
}

async function responseMessage(response: Response, fallback: string): Promise<string> {
  try {
    const value: unknown = await response.json();
    const parsed = ApiErrorV1.safeParse(value);
    if (!parsed.success) return fallback;
    const { message, requestId } = parsed.data.error;
    return response.status >= 500 ? `${message} (Reference: ${requestId})` : message;
  } catch { return fallback; }
}

async function fetchWithDeadline(input: RequestInfo | URL, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(input, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function parseReceipt(response: Response, liveByok?: boolean): Promise<SubmissionReceipt> {
  if (!response.ok) throw new Error(await responseMessage(response, "The request could not be admitted."));
  let value: unknown;
  try { value = await response.json(); }
  catch { throw new SubmissionUnconfirmedError("The admission response could not be read. Check the submission status before sending again."); }
  const v2 = liveByok === true || liveByok === undefined ? WorkRouteAdmissionReceiptV2.safeParse(value) : null;
  const parsed = liveByok === true ? v2! : liveByok === false ? AdmissionReceiptV1.safeParse(value)
    : v2?.success ? v2 : AdmissionReceiptV1.safeParse(value);
  if (!parsed.success) throw new SubmissionUnconfirmedError("The admission response could not be validated. Check the submission status before sending again.");
  return parsed.data;
}

async function lookupSubmission(workspaceId: string, submissionKey: string): Promise<SubmissionReceipt | null> {
  const request = (version: 1 | 2) => fetchWithDeadline(`/api/v${version}/workspaces/${workspaceId}/runs/by-submission`, {
    headers: { Accept: "application/json", "Idempotency-Key": submissionKey }, cache: "no-store",
  }, 8_000);
  const v2Response = await request(2);
  if (v2Response.ok) return parseReceipt(v2Response, true);
  if (v2Response.status !== 404) throw new Error(await responseMessage(v2Response, "Submission status could not be checked."));
  const v1Response = await request(1);
  if (v1Response.status === 404) return null;
  return parseReceipt(v1Response, false);
}

async function submitIdempotently(workspaceId: string, submissionKey: string, admissionBody: SubmissionAdmission): Promise<SubmissionReceipt> {
  const liveByok = "routeSelection" in admissionBody.mode;
  const endpoint = liveByok ? `/api/v2/workspaces/${workspaceId}/runs` : `/api/v1/workspaces/${workspaceId}/runs`;
  const post = () => fetchWithDeadline(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": submissionKey },
    body: JSON.stringify(admissionBody), cache: "no-store",
  }, 15_000);
  const request = post;
  if (liveByok) {
    let response: Response | null = null;
    try { response = await post(); } catch { /* Replaying the same key is idempotent at admission. */ }
    if (response?.ok) return parseReceipt(response, true);
    if (response && response.status < 500) throw new Error(await responseMessage(response, "The BYOK request could not be admitted."));
    try { response = await post(); } catch { /* Preserve uncertainty if the admission service cannot confirm. */ }
    if (response?.ok) return parseReceipt(response, true);
    if (response && response.status < 500) throw new Error(await responseMessage(response, "The BYOK request could not be admitted."));
    throw new SubmissionUnconfirmedError("The BYOK submission may have been accepted, but its status could not be confirmed. Check status before sending again.");
  }
  let first: Response | null = null;
  try { first = await request(); } catch { /* Resolve through the stable idempotency key below. */ }
  if (first?.ok) return parseReceipt(first);
  if (first && first.status < 500) throw new Error(await responseMessage(first, "The request could not be admitted."));

  let existing: SubmissionReceipt | null;
  try { existing = await lookupSubmission(workspaceId, submissionKey); }
  catch { throw new SubmissionUnconfirmedError("The submission may have been accepted, but its status could not be confirmed. Check status before sending another request."); }
  if (existing) return existing;

  let retry: Response | null = null;
  try { retry = await request(); } catch { /* A final lookup will decide whether the retry committed. */ }
  if (retry?.ok) return parseReceipt(retry);
  if (retry && retry.status < 500) throw new Error(await responseMessage(retry, "The request could not be admitted."));
  try { existing = await lookupSubmission(workspaceId, submissionKey); }
  catch { throw new SubmissionUnconfirmedError("The submission may have been accepted, but its status could not be confirmed. Check status before sending another request."); }
  if (existing) return existing;
  throw new SubmissionUnconfirmedError("The submission status is still unknown. Check it again before sending another request.");
}

async function loadRecentRuns(workspaceId: string): Promise<RunHistoryItem[]> {
  const response = await fetchWithDeadline(`/api/v1/workspaces/${workspaceId}/runs/history`, {
    headers: { Accept: "application/json" }, cache: "no-store",
  }, 8_000);
  if (!response.ok) throw new Error(await responseMessage(response, "Run history is temporarily unavailable."));
  const history = RunHistoryV1.safeParse(await response.json());
  if (!history.success) throw new Error("Run history returned an invalid response.");
  return history.data.runs;
}

function formatUsdMicros(value: string): string {
  const micros = BigInt(value);
  return `$${(micros / 1_000_000n).toString()}.${(micros % 1_000_000n).toString().padStart(6, "0")}`;
}

function formatUnits(value: string): string {
  return BigInt(value).toLocaleString("en-US");
}

type RecordedActivity = { seq: string; occurredAt: string; label: string; inProgress?: boolean };
type EvaluationDispositionEntry = NonNullable<RunSnapshot["evaluationDispositions"]>[number];
type ExecutableByokRoute = ByokExecutionRouteOptions["routes"][number];

function dispositionReasonLabel(code: string): string {
  const labels: Record<string, string> = {
    NO_REQUIRED_GATE_MAPPING: "No required verification gate was mapped.",
    ASSESSMENT_HAS_UNMAPPED_FAILURE: "An evaluation failure could not be safely mapped.",
    REQUIRED_RECEIPT_MISSING: "A required verification result is missing.",
    GATE_APPLICABILITY_UNRESOLVED: "Whether a required check applies is unresolved.",
    RECEIPT_BINDING_INVALID: "A verification result did not match this run.",
    MANDATORY_GATE_FAILED: "A required verification check did not pass.",
    MANDATORY_GATE_INSUFFICIENT: "There is not enough evidence for a required check.",
  };
  return labels[code] ?? "A required condition could not be verified.";
}

function EvaluationOutcomeDetails({ entry }: { entry: EvaluationDispositionEntry }) {
  const outcomes = entry.manifest.body.deliverables;
  const eligibleCount = outcomes.filter((item) => item.status === "eligible").length;
  const withheldCount = outcomes.length - eligibleCount;
  return <details className="run-details evaluation-outcomes">
    <summary>Deliverables · {eligibleCount} eligible · {withheldCount} withheld</summary>
    <ul>{outcomes.map((outcome) => <li key={outcome.deliverableId}>
      <span><strong>{outcome.deliverableId}</strong>{outcome.status === "withheld" && outcome.reasonCodes.map((reason) =>
        <small key={reason} title={reason}>{dispositionReasonLabel(reason)}</small>)}</span>
      <span className={`outcome-status ${outcome.status}`}>{outcome.status === "eligible" ? "Eligible" : "Withheld"}</span>
    </li>)}</ul>
  </details>;
}

function formatActivityTime(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(timestamp);
}

function terminalActivitySummary(turn: Turn, amplifiedResultReleased: boolean): string {
  const terminalEvent = [...(turn.snapshot?.events ?? [])].reverse().find((event) => event.kind === "RunTerminal");
  const startedAt = Date.parse(turn.snapshot?.createdAt ?? "");
  const endedAt = Date.parse(terminalEvent?.occurredAt ?? "");
  const elapsedSeconds = Number.isFinite(startedAt) && Number.isFinite(endedAt)
    ? Math.max(0, Math.floor((endedAt - startedAt) / 1_000)) : null;
  const summary = turn.status === "succeeded"
    ? releasedAmplificationStatusV1(amplifiedResultReleased) ?? progressLabel(turn)
    : progressLabel(turn);
  if (elapsedSeconds === null) return summary;
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  const elapsed = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  return `${summary} · ${elapsed}`;
}

function formatResponseBytes(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 2_097_152) return "";
  if (value < 1_024) return `${value} B received`;
  return `${(value / 1_024).toFixed(value >= 10_240 ? 0 : 1)} KB received`;
}

function RecordedActivityTimeline({ activities, active, terminalSummary }: {
  activities: RecordedActivity[];
  active: boolean;
  terminalSummary: string;
}) {
  const currentActivitySeq = active ? [...activities].reverse().find((activity) => activity.inProgress)?.seq : undefined;
  const recentActivities = active ? activities.slice(-3) : [];

  return (
    <details className={`${styles.activity}${active ? ` ${styles.activityRunning}` : ""}`} aria-busy={active}>
      <summary className={styles.activitySummary} aria-label={active
        ? "System activity is processing. Open to view recorded backend events."
        : "System activity. Open to view recorded backend events."}>
        <span className={styles.activityLines} key={active ? activities.at(-1)?.seq ?? "waiting" : `terminal-${terminalSummary}`}>
          {active ? recentActivities.map((activity) => {
            const isCurrentStep = activity.seq === currentActivitySeq;
            return <span key={activity.seq} className={`${styles.activityLine}${isCurrentStep ? ` ${styles.currentActivityLine}` : ""}`}
              aria-live={isCurrentStep ? "polite" : undefined} aria-current={isCurrentStep ? "step" : undefined}>
              {activity.label}
            </span>;
          }) : <span className={styles.activityTerminal}>{terminalSummary}</span>}
        </span>
        <span className={styles.activityDisclosure}>{activities.length} updates · Details</span>
      </summary>
      <ol className={styles.activityList} aria-label="Recorded run event history">
        {activities.map((activity) => {
          return <li className={styles.activityItem} key={activity.seq}>
            <span className={styles.eventLabel}>{activity.label}</span>
            <span className={styles.eventMeta}><time className={styles.eventTime} dateTime={activity.occurredAt}>{formatActivityTime(activity.occurredAt)}</time><span className={styles.eventSequence}>#{activity.seq}</span></span>
          </li>;
        })}
      </ol>
    </details>
  );
}

function safeActivity(snapshot: RunSnapshot): RecordedActivity[] {
  const messages: RecordedActivity[] = [];
  const activeFixtureStarts = new Map<string, string>();
  const activePipelineStarts = new Map<string, string>();
  const activeExecutionPreparation = new Map<string, Map<string, string>>();
  const activeExecutionStreaming = new Map<string, Map<string, string>>();
  const setActive = (map: Map<string, Map<string, string>>, laneId: string, jobId: unknown, seq: string) => {
    if (typeof jobId !== "string") return;
    const lane = map.get(laneId) ?? new Map<string, string>();
    lane.set(jobId, seq);
    map.set(laneId, lane);
  };
  const moveActive = (from: Map<string, Map<string, string>>, to: Map<string, Map<string, string>>,
    laneId: string, jobId: unknown, seq: string) => {
    if (typeof jobId !== "string") return;
    const previous = from.get(laneId);
    previous?.delete(jobId);
    if (previous?.size === 0) from.delete(laneId);
    setActive(to, laneId, jobId, seq);
  };
  const clearActive = (map: Map<string, Map<string, string>>, laneId: string, jobId: unknown) => {
    const lane = map.get(laneId);
    if (!lane) return;
    if (typeof jobId === "string") lane.delete(jobId);
    else lane.clear(); // Legacy failure events have no execution-job correlation.
    if (lane.size === 0) map.delete(laneId);
  };
  for (const event of snapshot.events) {
    if (event.kind === "StageStarted" && event.payload.stage === "fixture_execution") {
      const laneKind = LaneKindV1.safeParse(event.payload.laneKind);
      if (laneKind.success) activeFixtureStarts.set(laneKind.data, event.seq);
    } else if ((event.kind === "StageCompleted" || event.kind === "StageFailed")
      && event.payload.stage === "fixture_execution") {
      const laneKind = LaneKindV1.safeParse(event.payload.laneKind);
      if (laneKind.success) activeFixtureStarts.delete(laneKind.data);
    }
    if (event.kind === "AssessmentStarted") activePipelineStarts.set("assessment", event.seq);
    else if (event.kind === "AssessmentCompleted" || event.kind === "AssessmentFailed") activePipelineStarts.delete("assessment");
    else if (event.kind === "ContextPackStarted") activePipelineStarts.set("context_pack", event.seq);
    else if (event.kind === "ContextPackCompleted" || event.kind === "ContextPackFailed") activePipelineStarts.delete("context_pack");
    else if (event.kind === "PlanStarted") activePipelineStarts.set("planning", event.seq);
    else if (event.kind === "PlanPrepared" || event.kind === "PlanPartial"
      || event.kind === "PlanClarificationRequired" || event.kind === "PlanBlocked") activePipelineStarts.delete("planning");
    if (event.kind === "ExecutionNodeStarted" && typeof event.payload.laneId === "string") {
      setActive(activeExecutionPreparation, event.payload.laneId, event.payload.executionJobId, event.seq);
    } else if (event.kind === "ExecutionRequestPrepared" && typeof event.payload.laneId === "string") {
      setActive(activeExecutionPreparation, event.payload.laneId, event.payload.executionJobId, event.seq);
    } else if (event.kind === "ExecutionModelStreaming" && typeof event.payload.laneId === "string") {
      moveActive(activeExecutionPreparation, activeExecutionStreaming,
        event.payload.laneId, event.payload.executionJobId, event.seq);
    } else if (event.kind === "ExecutionModelProgress" && typeof event.payload.laneId === "string") {
      setActive(activeExecutionStreaming, event.payload.laneId, event.payload.executionJobId, event.seq);
    } else if (event.kind === "ExecutionNodeCompleted" && typeof event.payload.laneId === "string") {
      clearActive(activeExecutionStreaming, event.payload.laneId, event.payload.executionJobId);
      clearActive(activeExecutionPreparation, event.payload.laneId, event.payload.executionJobId);
    } else if (event.kind === "ExecutionFailed" && typeof event.payload.laneId === "string") {
      clearActive(activeExecutionStreaming, event.payload.laneId, event.payload.executionJobId);
      clearActive(activeExecutionPreparation, event.payload.laneId, event.payload.executionJobId);
    } else if (event.kind === "RunTerminal") {
      activeFixtureStarts.clear();
      activePipelineStarts.clear();
      activeExecutionPreparation.clear();
      activeExecutionStreaming.clear();
    }
  }
  const inProgressSequences = new Set([...activeFixtureStarts.values(), ...activePipelineStarts.values(),
    ...[...activeExecutionPreparation.values(), ...activeExecutionStreaming.values()]
      .flatMap((lane) => [...lane.values()])]);
  for (const event of snapshot.events) {
    if (event.kind === "RunAccepted") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Request accepted" });
    else if (event.kind === "StageStarted" && event.payload.stage === "fixture_execution") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Fixture worker started" });
    else if (event.kind === "StageCompleted" && event.payload.stage === "fixture_execution") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Fixture worker finished" });
    else if (event.kind === "StageFailed" && event.payload.stage === "fixture_execution") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Fixture lane failed after retries" });
    else if (event.kind === "AssessmentStarted") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Assessing request" });
    else if (event.kind === "ContextPackStarted") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Building authorized context" });
    else if (event.kind === "PlanStarted") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Preparing bounded execution plan" });
    else if (event.kind === "IntakePreflightCompleted") {
      const label = event.payload.stageDisposition === "allowed" ? "Input preflight passed"
        : event.payload.stageDisposition === "blocked" ? "Input preflight blocked this run"
          : "Input preflight result recorded";
      messages.push({ seq: event.seq, occurredAt: event.occurredAt, label });
    }
    else if (event.kind === "AssessmentCompleted") {
      const dispositionLabels: Record<string, string> = {
        proceed: "Request assessment complete",
        proceed_with_assumption: "Assessment complete with assumptions",
        conditional: "Assessment has conditions",
        clarify: "Clarification needed",
        defer: "Request deferred",
        partial: "Partial assessment recorded",
        restrict: "Request has restrictions",
        deny: "Request not eligible to proceed",
        blocked: "Request assessment blocked",
        failed: "Request assessment failed",
      };
      const disposition = event.payload.stageDisposition;
      messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: typeof disposition === "string" ? dispositionLabels[disposition] ?? "Request assessment recorded" : "Request assessment recorded" });
    }
    else if (event.kind === "AssessmentFailed") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Request assessment failed" });
    else if (event.kind === "ContextPackCompleted") {
      const dispositionLabels: Record<string, string> = {
        ready: "Context ready",
        partial: "Context partly available",
        blocked: "Context blocked",
        needs_segmented_plan: "Context requires a staged plan",
      };
      const disposition = event.payload.stageDisposition;
      messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: typeof disposition === "string" ? dispositionLabels[disposition] ?? "Context pack recorded" : "Context pack recorded" });
    }
    else if (event.kind === "ContextPackFailed") messages.push({ seq: event.seq, occurredAt: event.occurredAt,
      label: event.payload.reasonCategory === "CONTEXT_RETRY_EXHAUSTED"
        ? "Context processing stopped after retries"
        : event.payload.reasonCategory === "CONTEXT_ATTACHMENT_INDEX_UNSUPPORTED"
          ? "Attachments are not available for processing yet"
          : "Context processing could not continue" });
    else if (event.kind === "PlanPrepared") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Execution plan prepared for route checks" });
    else if (event.kind === "PlanPartial") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Plan prepared for an eligible subset of the request" });
    else if (event.kind === "PlanClarificationRequired") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Clarification needed before this plan can proceed" });
    else if (event.kind === "PlanBlocked") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Planning stopped because a required condition is unavailable" });
    else if (event.kind === "RouteSelectionFailed") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "No eligible execution route" });
    else if (event.kind === "ExecutionNodeStarted") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Preparing model request" });
    else if (event.kind === "ExecutionRequestPrepared") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Model request prepared and checked" });
    else if (event.kind === "ExecutionModelStreaming") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Model response streaming" });
    else if (event.kind === "ExecutionModelProgress") {
      const amount = formatResponseBytes(event.payload.bytesReceived);
      messages.push({ seq: event.seq, occurredAt: event.occurredAt,
        label: amount ? `Model response streaming · ${amount}` : "Model response streaming" });
    }
    else if (event.kind === "ExecutionNodeCompleted") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Model response captured" });
    else if (event.kind === "ExecutionFailed") messages.push({ seq: event.seq, occurredAt: event.occurredAt,
      label: event.payload.stageDisposition === "recovery_required" ? "Model step needs recovery" : "Model step failed" });
    else if (event.kind === "EvaluatedAnswerPublished") messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: "Evaluated answer released" });
    else if (event.kind === "RunTerminal" && typeof event.payload.status === "string") {
      const label: Record<string, string> = { succeeded: "Run completed", incomplete: "Run incomplete", failed: "Run failed", cancelled: "Run cancelled" };
      const item = label[event.payload.status];
      if (item) messages.push({ seq: event.seq, occurredAt: event.occurredAt, label: item });
    }
  }
  return messages.map((activity) => ({ ...activity, inProgress: inProgressSequences.has(activity.seq) }));
}

function progressLabel(turn: Turn): string {
  if (turn.status === "submitting") return turn.uncertain ? "Submission status unknown" : "Submitting request";
  if (turn.status === "queued") return "Waiting for the worker";
  if (turn.status === "running") {
    const latestEvent = turn.snapshot?.events.at(-1);
    if (latestEvent?.kind === "ExecutionRequestPrepared") return "Model request prepared and checked";
    if (latestEvent?.kind === "ExecutionNodeStarted") return "Preparing model request";
    if (latestEvent?.kind === "ExecutionModelProgress") {
      const amount = formatResponseBytes(latestEvent.payload.bytesReceived);
      return amount ? `Model response streaming · ${amount}` : "Model response streaming";
    }
    if (latestEvent?.kind === "ExecutionModelStreaming") return "Model response streaming";
    if (latestEvent?.kind === "ExecutionNodeCompleted") return "Model response captured";
    if (latestEvent?.kind === "ExecutionFailed") return latestEvent.payload.stageDisposition === "recovery_required"
      ? "Model step needs recovery" : "A model step failed";
    return turn.snapshot?.events.some((event) => event.kind === "StageStarted" || event.kind === "AssessmentStarted"
      || event.kind === "ContextPackStarted" || event.kind === "PlanStarted"
      || event.kind === "ExecutionNodeStarted" || event.kind === "ExecutionRequestPrepared" || event.kind === "ExecutionModelStreaming"
      || event.kind === "ExecutionModelProgress") ? "Processing request" : "Preparing request";
  }
  if (turn.status === "succeeded") return "Run complete";
  if (turn.status === "incomplete") return "Run incomplete";
  if (turn.status === "cancelled") return "Run cancelled";
  return "Run failed";
}

function ElapsedClock({ startedAt }: { startedAt: string }) {
  const [elapsedSeconds, setElapsedSeconds] = useState<number | null>(null);
  useEffect(() => {
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start)) return;
    const update = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - start) / 1_000)));
    update();
    const timer = setInterval(update, 1_000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const minutes = Math.floor((elapsedSeconds ?? 0) / 60);
  const seconds = (elapsedSeconds ?? 0) % 60;
  return <span className={styles.elapsed} aria-hidden="true">{elapsedSeconds === null ? "—" : `${minutes}:${String(seconds).padStart(2, "0")}`}</span>;
}

export function WorkChat({ entry }: { entry: WorkspaceEntryV1 }) {
  const router = useRouter();
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [collapsedHistoryOpen, setCollapsedHistoryOpen] = useState(false);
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
  useEffect(() => {
    if (sidebarCollapsed) setCollapsedHistoryOpen(false);
  }, [sidebarCollapsed]);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [recentRuns, setRecentRuns] = useState<RunHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [draft, setDraft] = useState("");
  const [executionMode, setExecutionMode] = useState<"auto" | "byok">("auto");
  const [byokRoutes, setByokRoutes] = useState<ExecutableByokRoute[]>([]);
  const [selectedByokBindingId, setSelectedByokBindingId] = useState("");
  const [pendingByokQuote, setPendingByokQuote] = useState<PendingByokQuote | null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState("");
  const [enterToSend, setEnterToSend] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [connectionNotice, setConnectionNotice] = useState("");
  const [pendingRecoveryKey, setPendingRecoveryKey] = useState("");
  const [recoveryNotice, setRecoveryNotice] = useState("");
  const [recoveryReadyWorkspace, setRecoveryReadyWorkspace] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const endOfConversation = useRef<HTMLDivElement>(null);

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
    const isMobile = window.matchMedia("(max-width: 760px)").matches;
    if (!isMobile) return;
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

  const activeRunIds = useMemo(() => turns
    .filter((turn): turn is Turn & { runId: string } => Boolean(turn.runId) && !terminalStatuses.has(turn.status))
    .map((turn) => turn.runId)
    .join(","), [turns]);
  const modeAllowed = entry.enabledModes.includes("work");
  const workEnabled = modeAllowed && (entry.executionProfile === "fixture"
    || (entry.executionProfile === "live" && (executionMode === "auto"
      || (entry.workByokEnabled === true && byokRoutes.some((route) => route.bindingId === selectedByokBindingId)))));
  const disclosure = executionDisclosure(entry.executionProfile);
  const activeWork = turns.some((turn) => !terminalStatuses.has(turn.status));
  const byteLength = new TextEncoder().encode(draft).byteLength;
  const canSubmit = workEnabled && recoveryReadyWorkspace === entry.workspaceId && !pending && !activeWork && !pendingRecoveryKey && draft.trim().length > 0 && byteLength <= 16_384;

  useEffect(() => {
    if (entry.executionProfile !== "live" || !modeAllowed || entry.workByokEnabled !== true) {
      setByokRoutes([]);
      setSelectedByokBindingId("");
      setRouteError("");
      return;
    }
    const controller = new AbortController();
    setRouteLoading(true);
    setRouteError("");
    void (async () => {
      const credentialsResponse = await fetch(`/api/v1/workspaces/${entry.workspaceId}/credentials`, {
        cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal,
      });
      if (!credentialsResponse.ok) throw new Error(await responseMessage(credentialsResponse, "Approved provider routes are unavailable."));
      const credentials = ByokCredentialManagementV1.safeParse(await credentialsResponse.json());
      if (!credentials.success) throw new Error("Provider settings returned an invalid response.");
      const active = credentials.data.credentials.filter((credential) => credential.state === "active");
      const routeLists = await Promise.all(active.map(async (credential) => {
        const response = await fetch(`/api/v1/workspaces/${entry.workspaceId}/credentials/${credential.credentialHandleId}/routes`, {
          cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal,
        });
        if (!response.ok) throw new Error(await responseMessage(response, "Approved provider routes are unavailable."));
        const parsed = ByokExecutionRouteOptionsV1.safeParse(await response.json());
        if (!parsed.success || parsed.data.credentialHandleId !== credential.credentialHandleId) {
          throw new Error("Provider route settings returned an invalid response.");
        }
        return parsed.data.routes;
      }));
      if (controller.signal.aborted) return;
      const routes = routeLists.flat().sort((a, b) =>
        `${a.providerKey}:${a.displayName}:${a.modelId}`.localeCompare(`${b.providerKey}:${b.displayName}:${b.modelId}`));
      setByokRoutes(routes);
      setSelectedByokBindingId((current) => routes.some((route) => route.bindingId === current)
        ? current : routes.length === 1 ? routes[0]!.bindingId : "");
    })().catch((caught: unknown) => {
      if (!controller.signal.aborted) {
        setByokRoutes([]);
        setSelectedByokBindingId("");
        setRouteError(caught instanceof Error ? caught.message : "Approved provider routes are unavailable.");
      }
    }).finally(() => { if (!controller.signal.aborted) setRouteLoading(false); });
    return () => controller.abort();
  }, [entry.workspaceId, entry.executionProfile, modeAllowed]);

  useEffect(() => {
    let active = true;
    let key = "";
    setPendingRecoveryKey("");
    setRecoveryNotice("");
    try { key = window.sessionStorage.getItem(pendingSubmissionKey(entry.workspaceId)) ?? ""; }
    catch { setRecoveryNotice("A previous submission may need checking, but this browser cannot access its recovery key."); }
    setRecoveryReadyWorkspace(entry.workspaceId);
    if (!key) return () => { active = false; };
    setPendingRecoveryKey(key);
    setRecoveryNotice("Checking whether the previous submission was accepted. Its prompt was not saved in this browser.");
    void lookupSubmission(entry.workspaceId, key).then(async (receipt) => {
      if (!active) return;
      if (!receipt) {
        setRecoveryNotice("No receipt is available yet. Check again before sending another request.");
        return;
      }
      const response = await fetchWithDeadline(`/api/v1/workspaces/${entry.workspaceId}/runs/${receipt.runId}`, {
        headers: { Accept: "application/json" }, cache: "no-store",
      }, 8_000);
      if (!response.ok) throw new Error("The accepted run could not be loaded yet.");
      const parsed = RunSnapshotV1.safeParse(await response.json());
      if (!parsed.success) throw new Error("The accepted run returned an invalid status.");
      if (!active) return;
      try { window.sessionStorage.removeItem(pendingSubmissionKey(entry.workspaceId)); } catch { /* The recovered run is already confirmed. */ }
      setPendingRecoveryKey("");
      setRecoveryNotice("");
      const snapshot = parsed.data;
      setTurns([{ id: snapshot.runId, runId: snapshot.runId, prompt: snapshot.input.text,
        status: statusFromSnapshot(snapshot), snapshot }]);
      const url = new URL(window.location.href);
      url.searchParams.set("run", snapshot.runId);
      window.history.replaceState(null, "", url);
    }).catch(() => {
      if (active) setRecoveryNotice("The previous submission status is still unknown. Check again before sending another request.");
    });
    return () => { active = false; };
  }, [entry.workspaceId]);

  useEffect(() => {
    const requestedRun = new URLSearchParams(window.location.search).get("run");
    if (!requestedRun || !UuidV1.safeParse(requestedRun).success) return;
    const controller = new AbortController();
    void fetch(`/api/v1/workspaces/${entry.workspaceId}/runs/${requestedRun}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(await responseMessage(response, "This run is not available."));
        const parsed = RunSnapshotV1.safeParse(await response.json());
        if (!parsed.success) throw new Error("The run status response was invalid.");
        const snapshot = parsed.data;
        setTurns([{ id: snapshot.runId, runId: snapshot.runId, prompt: snapshot.input.text,
          status: statusFromSnapshot(snapshot), snapshot }]);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "This run is not available.");
      });
    return () => controller.abort();
  }, [entry.workspaceId]);

  useEffect(() => {
    let active = true;
    setHistoryLoading(true);
    void loadRecentRuns(entry.workspaceId)
      .then((runs) => { if (active) { setRecentRuns(runs); setHistoryError(""); } })
      .catch(() => { if (active) setHistoryError("Run history is temporarily unavailable."); })
      .finally(() => { if (active) setHistoryLoading(false); });
    return () => { active = false; };
  }, [entry.workspaceId]);

  useEffect(() => { endOfConversation.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [turns.length]);

  useEffect(() => {
    if (!activeRunIds) return;
    const runIds = activeRunIds.split(",");
    const sources: EventSource[] = [];
    const pollTimers = new Map<string, ReturnType<typeof setInterval>>();
    const polling = new Set<string>();
    let disposed = false;

    const refresh = async (runId: string) => {
      if (disposed || polling.has(runId)) return;
      polling.add(runId);
      try {
        const response = await fetchWithDeadline(`/api/v1/workspaces/${entry.workspaceId}/runs/${runId}`, {
          cache: "no-store", headers: { Accept: "application/json" },
        }, 8_000);
        if (!response.ok) throw new Error(await responseMessage(response, "Run status is temporarily unavailable."));
        const parsed = RunSnapshotV1.safeParse(await response.json());
        if (!parsed.success) throw new Error("The run status response was invalid.");
        const snapshot = parsed.data;
        setTurns((current) => current.map((turn) => turn.runId === runId
          ? { ...turn, status: statusFromSnapshot(snapshot), snapshot }
          : turn));
        if (terminalStatuses.has(statusFromSnapshot(snapshot))) {
          void loadRecentRuns(entry.workspaceId).then(setRecentRuns).catch(() => setHistoryError("Run history is temporarily unavailable."));
        }
      } catch {
        setConnectionNotice("Run updates are reconnecting. The saved run remains available.");
      } finally { polling.delete(runId); }
    };

    for (const runId of runIds) {
      const source = new EventSource(`/api/v1/workspaces/${entry.workspaceId}/runs/${runId}/events`);
      sources.push(source);
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      const startPolling = () => {
        if (pollTimer || disposed) return;
        setConnectionNotice("Live updates paused; checking the saved run status.");
        pollTimer = setInterval(() => { void refresh(runId); }, 3_000);
        pollTimers.set(runId, pollTimer);
      };
      const stopPolling = () => {
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = undefined;
        pollTimers.delete(runId);
        if (pollTimers.size === 0) setConnectionNotice("");
      };
      source.onopen = stopPolling;
      const onSignal = (event: Event) => {
        const message = event as MessageEvent<string>;
        try {
          const signal = RunProgressSignalV1.safeParse(JSON.parse(message.data) as unknown);
          if (!signal.success) { setConnectionNotice("A progress update could not be read. Checking the saved run status."); startPolling(); return; }
          void refresh(runId);
        } catch { setConnectionNotice("A progress update could not be read. Checking the saved run status."); startPolling(); }
      };
      source.addEventListener("sync", onSignal);
      source.addEventListener("progress", onSignal);
      source.addEventListener("reset", onSignal);
      source.addEventListener("stream-error", startPolling);
      source.onerror = startPolling;
      void refresh(runId);
    }

    return () => {
      disposed = true;
      for (const source of sources) source.close();
      for (const timer of pollTimers.values()) clearInterval(timer);
      pollTimers.clear();
    };
  }, [activeRunIds, entry.workspaceId]);

  async function createByokQuote(prompt: string, route: ExecutableByokRoute): Promise<PendingByokQuote> {
    const routeSelection: WorkRouteSelectionV2 = WorkRouteSelectionPinV1.parse({
      kind: "byok_model", credentialHandleId: route.credentialHandleId,
      credentialEpoch: route.credentialEpoch, bindingId: route.bindingId, requestedModelId: route.modelId,
    });
    const quoteRequest = WorkRouteQuoteRequestV2.parse({
      schemaVersion: 2, mode: { kind: "work", routeSelection }, input: { text: prompt, attachmentIds: [] },
    });
    const quoteResponse = await fetchWithDeadline(`/api/v2/workspaces/${entry.workspaceId}/quotes`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(quoteRequest), cache: "no-store",
    }, 12_000);
    if (!quoteResponse.ok) throw new Error(await responseMessage(quoteResponse, "A BYOK quote could not be created."));
    const response = WorkRouteQuoteResponseV2.safeParse(await quoteResponse.json());
    if (!response.success || response.data.profile !== "live") throw new Error("The workspace returned an invalid BYOK quote.");
    return { prompt, bindingId: route.bindingId, request: quoteRequest, response: response.data };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    const prompt = draft;
    const isLiveByok = entry.executionProfile === "live" && executionMode === "byok";
    if (isLiveByok) {
      const route = byokRoutes.find((candidate) => candidate.bindingId === selectedByokBindingId);
      if (!route) { setError("Select an approved provider route before requesting a quote."); return; }
      const quoteIsCurrent = pendingByokQuote !== null
        && pendingByokQuote.prompt === prompt
        && pendingByokQuote.bindingId === route.bindingId
        && Date.parse(pendingByokQuote.response.expiresAt) > Date.now();
      if (!quoteIsCurrent) {
        setPending(true);
        setError("");
        setPendingByokQuote(null);
        try { setPendingByokQuote(await createByokQuote(prompt, route)); }
        catch (cause) { setError(cause instanceof Error ? cause.message : "A BYOK quote could not be created."); }
        finally { setPending(false); }
        return;
      }
    }
    const localId = crypto.randomUUID();
    const submissionKey = crypto.randomUUID();
    setPending(true);
    setError("");
    setTurns((current) => [...current, { id: localId, prompt, status: "submitting", submissionKey }]);

    const fail = (message: string) => {
      try { window.sessionStorage.removeItem(pendingSubmissionKey(entry.workspaceId)); } catch { /* Keep UI behavior independent of storage cleanup. */ }
      setTurns((current) => current.map((turn) => turn.id === localId ? { ...turn, status: "failed" } : turn));
      setError(message);
    };

    try {
      let admissionBody: SubmissionAdmission;
      if (entry.executionProfile === "live" && executionMode === "byok") {
        const quote = pendingByokQuote;
        if (!quote || quote.prompt !== prompt || quote.bindingId !== selectedByokBindingId
          || Date.parse(quote.response.expiresAt) <= Date.now()) {
          throw new Error("The BYOK quote expired or no longer matches this request. Request a fresh quote before sending.");
        }
        admissionBody = WorkRouteAdmissionRequestV2.parse({ ...quote.request, quoteId: quote.response.quoteId });
      } else {
        const quoteRequest = QuoteRequestV1.parse({ schemaVersion: 1, mode: { kind: "work" }, input: { text: prompt, attachmentIds: [] } });
        const quoteResponse = await fetchWithDeadline(`/api/v1/workspaces/${entry.workspaceId}/quotes`, {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(quoteRequest), cache: "no-store",
        }, 12_000);
        if (!quoteResponse.ok) throw new Error(await responseMessage(quoteResponse, "A request quote could not be created."));
        const quote = QuoteResponseV1.safeParse(await quoteResponse.json());
        const expectedProfile = entry.executionProfile === "live" ? "live" : "fixture";
        if (!quote.success || quote.data.profile !== expectedProfile) throw new Error("The workspace returned an unsupported execution quote.");
        admissionBody = { ...quoteRequest, quoteId: quote.data.quoteId } satisfies AdmissionRequest;
      }
      setTurns((current) => current.map((turn) => turn.id === localId ? { ...turn, admissionBody } : turn));
      try { window.sessionStorage.setItem(pendingSubmissionKey(entry.workspaceId), submissionKey); }
      catch { throw new Error("This browser could not store the temporary recovery key, so the request was not sent."); }
      const receipt = await submitIdempotently(entry.workspaceId, submissionKey, admissionBody);
      finishSubmission(localId, receipt, prompt);
    } catch (caught) {
      if (caught instanceof SubmissionUnconfirmedError) {
        setTurns((current) => current.map((turn) => turn.id === localId
          ? { ...turn, status: "submitting", uncertain: true, error: caught.message }
          : turn));
      } else fail(caught instanceof Error ? caught.message : "The request could not be admitted.");
    } finally { setPending(false); }
  }

  function finishSubmission(localId: string, receipt: SubmissionReceipt, prompt: string) {
    try { window.sessionStorage.removeItem(pendingSubmissionKey(entry.workspaceId)); } catch { /* The receipt confirms admission. */ }
    setPendingRecoveryKey("");
    setRecoveryNotice("");
    setTurns((current) => current.map((turn) => {
      if (turn.id !== localId) return turn;
      const recovered = { ...turn, runId: receipt.runId, status: receipt.status, uncertain: false };
      delete recovered.error;
      return recovered;
    }));
    const url = new URL(window.location.href);
    url.searchParams.set("run", receipt.runId);
    window.history.replaceState(null, "", url);
    setDraft((current) => current === prompt ? "" : current);
    setPendingByokQuote(null);
    setError("");
    void loadRecentRuns(entry.workspaceId).then(setRecentRuns).catch(() => setHistoryError("Run history is temporarily unavailable."));
  }

  async function openRecentRun(runId: string) {
    if (pending || activeWork || pendingRecoveryKey) return;
    setPending(true);
    setError("");
    try {
      const response = await fetchWithDeadline(`/api/v1/workspaces/${entry.workspaceId}/runs/${runId}`, {
        headers: { Accept: "application/json" }, cache: "no-store",
      }, 8_000);
      if (!response.ok) throw new Error(await responseMessage(response, "This run is not available."));
      const parsed = RunSnapshotV1.safeParse(await response.json());
      if (!parsed.success) throw new Error("The run status response was invalid.");
      const snapshot = parsed.data;
      setTurns([{ id: snapshot.runId, runId: snapshot.runId, prompt: snapshot.input.text,
        status: statusFromSnapshot(snapshot), snapshot }]);
      setDraft("");
      setPendingByokQuote(null);
      const url = new URL(window.location.href);
      url.searchParams.set("run", runId);
      window.history.replaceState(null, "", url);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "This run is not available."); }
    finally { setPending(false); }
  }

  async function checkSubmission(turn: Turn) {
    if (pending || !turn.uncertain || !turn.submissionKey || !turn.admissionBody) return;
    setPending(true);
    setError("");
    try {
      const receipt = await submitIdempotently(entry.workspaceId, turn.submissionKey, turn.admissionBody);
      finishSubmission(turn.id, receipt, turn.prompt);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Submission status could not be confirmed.";
      if (caught instanceof SubmissionUnconfirmedError) {
        setTurns((current) => current.map((item) => item.id === turn.id ? { ...item, status: "submitting", uncertain: true, error: message } : item));
      } else {
        setTurns((current) => current.map((item) => item.id === turn.id ? { ...item, status: "failed", uncertain: false, error: message } : item));
        setError(message);
      }
    } finally { setPending(false); }
  }

  async function cancelRun(turn: Turn) {
    if (!turn.runId || pending || terminalStatuses.has(turn.status)) return;
    setPending(true);
    setError("");
    try {
      const response = await fetchWithDeadline(`/api/v1/workspaces/${entry.workspaceId}/runs/${turn.runId}/cancel`, {
        method: "POST", headers: { Accept: "application/json" }, cache: "no-store",
      }, 12_000);
      if (!response.ok) throw new Error(await responseMessage(response, "The run could not be stopped."));
      const parsed = RunSnapshotV1.safeParse(await response.json());
      if (!parsed.success) throw new Error("The stop request returned an invalid run status.");
      const snapshot = parsed.data;
      setTurns((current) => current.map((item) => item.runId === snapshot.runId
        ? { ...item, status: statusFromSnapshot(snapshot), snapshot }
        : item));
      if (snapshot.status !== "cancelled") setConnectionNotice("The run finished before the stop request took effect.");
      else setConnectionNotice("");
      void loadRecentRuns(entry.workspaceId).then(setRecentRuns).catch(() => setHistoryError("Run history is temporarily unavailable."));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The run could not be stopped.");
    } finally { setPending(false); }
  }

  async function checkRecoveredSubmission() {
    if (!pendingRecoveryKey || pending) return;
    setPending(true);
    try {
      const receipt = await lookupSubmission(entry.workspaceId, pendingRecoveryKey);
      if (!receipt) {
        setRecoveryNotice("No receipt is available yet. Check again before sending another request.");
        return;
      }
      const response = await fetchWithDeadline(`/api/v1/workspaces/${entry.workspaceId}/runs/${receipt.runId}`, {
        headers: { Accept: "application/json" }, cache: "no-store",
      }, 8_000);
      if (!response.ok) throw new Error("The accepted run could not be loaded yet.");
      const parsed = RunSnapshotV1.safeParse(await response.json());
      if (!parsed.success) throw new Error("The accepted run returned an invalid status.");
      try { window.sessionStorage.removeItem(pendingSubmissionKey(entry.workspaceId)); } catch { /* The recovered run is already confirmed. */ }
      setPendingRecoveryKey("");
      setRecoveryNotice("");
      const snapshot = parsed.data;
      setTurns([{ id: snapshot.runId, runId: snapshot.runId, prompt: snapshot.input.text,
        status: statusFromSnapshot(snapshot), snapshot }]);
      const url = new URL(window.location.href);
      url.searchParams.set("run", snapshot.runId);
      window.history.replaceState(null, "", url);
    } catch {
      setRecoveryNotice("The previous submission status is still unknown. Check again before sending another request.");
    } finally { setPending(false); }
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setError("");
    try {
      const { error: authError } = await createSupabaseBrowserClient().auth.signOut();
      if (authError) throw authError;
      router.replace("/sign-in");
      router.refresh();
    } catch { setError("Sign-out is temporarily unavailable."); }
    finally { setSigningOut(false); }
  }

  function newChat() {
    if (pending || activeWork) return;
    setMobileNavigationOpen(false);
    setTurns([]);
    setDraft("");
    setPendingByokQuote(null);
    setError("");
    setConnectionNotice("");
    const url = new URL(window.location.href);
    url.searchParams.delete("run");
    window.history.replaceState(null, "", url);
  }

  return (
    <main className={`page-shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <aside ref={mobileNavigationRef} id="workspace-navigation" className={`sidebar${mobileNavigationOpen ? " mobile-open" : ""}`} aria-label="Main navigation">
        <div className="brand-row">
          <Link className="brand" href="/" onClick={() => setMobileNavigationOpen(false)}><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
          <button className="sidebar-collapse" type="button" aria-controls="workspace-navigation"
            aria-label={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"} title={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
            aria-expanded={!sidebarCollapsed} onClick={() => setSidebarCollapsed((value) => !value)}><DsrtIcon name="collapse" /></button>
        </div>
        <button className="new-chat" type="button" onClick={newChat} disabled={pending || activeWork || Boolean(pendingRecoveryKey)} aria-label="Start a new chat">
          <DsrtIcon name="plus" /><span>New chat</span>
        </button>
        <nav className="nav-list" aria-label="Modes">
          <div className="nav-item active" aria-current="page"><DsrtIcon name="work" size={20} /><span>Work Mode</span></div>
          <Link className="nav-item" href={`/workspaces/${entry.workspaceId}/war-soul`} onClick={() => setMobileNavigationOpen(false)}><DsrtIcon name="war" size={20} /><span>War Mode</span></Link>
          <Link className="nav-item" href={`/workspaces/${entry.workspaceId}/settings/credentials`} onClick={() => setMobileNavigationOpen(false)}><DsrtIcon name="key" /><span>Provider keys</span></Link>
          <Link className="nav-item" href={`/workspaces/${entry.workspaceId}/settings/billing-exports`} onClick={() => setMobileNavigationOpen(false)}><span aria-hidden="true">$</span><span>Billing exports</span></Link>
        </nav>
        <div className={`sidebar-history${collapsedHistoryOpen ? " history-open" : ""}`}>
          <div className="side-label">RECENT RUNS</div>
          <button className="collapsed-history-toggle" type="button" aria-expanded={collapsedHistoryOpen}
            aria-label={collapsedHistoryOpen ? "Close recent runs" : "Open recent runs"}
            onClick={() => setCollapsedHistoryOpen((open) => !open)}><DsrtIcon name="history" /><span>Recent runs</span></button>
          <div className="sidebar-history-content">
            {historyLoading ? <p className="recent-empty">Loading saved runs…</p>
              : historyError ? <p className="recent-empty" role="status">{historyError}</p>
              : recentRuns.length === 0 ? <p className="recent-empty">Your saved runs will appear here.</p>
              : <ol className="recent-list">{recentRuns.map((run) => <li key={run.runId}><button type="button" onClick={() => { setCollapsedHistoryOpen(false); void openRecentRun(run.runId); }} disabled={pending || activeWork || Boolean(pendingRecoveryKey)} aria-label={`${run.title || "Untitled run"}, ${run.status}`} aria-current={turns.some((turn) => turn.runId === run.runId) ? "page" : undefined}><span className="recent-title">{run.title || "Untitled run"}</span><span className="recent-status">{run.status}</span></button></li>)}</ol>}
          </div>
        </div>
        <div className="sidebar-spacer" />
        <div className="workspace-status"><div><strong>{entry.workspaceLabel}</strong><small>{disclosure.sidebar}</small></div></div>
        <button className="signout-link" onClick={() => void signOut()} disabled={signingOut}>{signingOut ? "Signing out…" : "Sign out"}</button>
      </aside>
      <button className="mobile-nav-backdrop" type="button" hidden={!mobileNavigationOpen}
        aria-label="Close navigation" onClick={() => setMobileNavigationOpen(false)} />

      <section className="main-panel chat-main" inert={mobileNavigationOpen}>
        <header className="topbar">
          <button ref={mobileMenuToggleRef} className="mobile-menu-toggle" type="button" aria-label={mobileNavigationOpen ? "Close navigation" : "Open navigation"}
            aria-controls="workspace-navigation" aria-expanded={mobileNavigationOpen}
            onClick={() => setMobileNavigationOpen((open) => !open)}><DsrtIcon name="menu" /></button>
          <div className="breadcrumb">{entry.workspaceLabel}<span>/</span>Work</div>
          <Link className="profile-button" href={`/workspaces/${entry.workspaceId}/settings/credentials`}>Provider keys</Link>
          <details className="mobile-recent">
            <summary>Recent</summary>
            <div className="mobile-recent-panel">
              <h2>Recent runs</h2>
              {historyLoading ? <p className="recent-empty">Loading saved runs…</p>
                : historyError ? <p className="recent-empty" role="status">{historyError}</p>
                : recentRuns.length === 0 ? <p className="recent-empty">Your saved runs will appear here.</p>
                : <ol className="recent-list">{recentRuns.map((run) => <li key={run.runId}><button type="button" onClick={() => void openRecentRun(run.runId)} disabled={pending || activeWork || Boolean(pendingRecoveryKey)} aria-current={turns.some((turn) => turn.runId === run.runId) ? "page" : undefined}><span className="recent-title">{run.title || "Untitled run"}</span><span className="recent-status">{run.status}</span></button></li>)}</ol>}
            </div>
          </details>
          <span className="workspace-product-label">Noitra N4</span>
        </header>
        <section className="chat-scroll" aria-label="Conversation">
          {entry.demoExecutionAvailable === true ? <DemoExecutionPanel workspaceId={entry.workspaceId} mode="work" /> : turns.length === 0 ? (
            <section className="welcome-wrap chat-welcome">
              <div className="welcome-brand"><BrandLogo size="large" /></div>
              <h1>What are we working on today?</h1>
              <p className="intro">A clear space for complex work. Noitra shows recorded progress and what the system actually did.</p>
              <div className="suggestions" aria-label="Suggested tasks">
                <button type="button" onClick={() => { setPendingByokQuote(null); setDraft("Help me analyze this problem and outline an approach."); }} disabled={!workEnabled}>Analyze a problem</button>
                <button type="button" onClick={() => { setPendingByokQuote(null); setDraft("Help me research this topic and summarize the key evidence."); }} disabled={!workEnabled}>Research a topic</button>
                <button type="button" onClick={() => { setPendingByokQuote(null); setDraft("Help me draft and improve this document."); }} disabled={!workEnabled}>Draft or improve writing</button>
              </div>
              <div className="setup-note"><span className="setup-icon">i</span><p><strong>{disclosure.title}</strong> {disclosure.detail}</p></div>
              {entry.executionProfile === "disabled" && <ByokSetupChecklist workspaceId={entry.workspaceId} />}
              <div className="principles"><div><DsrtIcon name="activity" size={18}/><span>Recorded run status</span></div><div><DsrtIcon name="details" size={18}/><span>Run details on demand</span></div><div><DsrtIcon name="verified" size={18}/><span>No simulated model work</span></div></div>
            </section>
          ) : turns.map((turn) => {
            const activities = turn.snapshot ? safeActivity(turn.snapshot) : [];
            const lanes = turn.snapshot?.lanes ?? [];
            const fixtureLane = lanes.find((lane) => lane.result !== null && "fixture" in lane.result && lane.result.fixture);
            const fixtureResult = fixtureLane?.result && "fixture" in fixtureLane.result ? fixtureLane.result : null;
            const evaluatedResults = lanes.flatMap((lane) => lane.result !== null && "kind" in lane.result
              && lane.result.kind === "evaluated_answer" ? [{ lane, result: lane.result }] : []);
            const rawProviderResults = lanes.flatMap((lane) => lane.result !== null && "kind" in lane.result
              && lane.result.kind === "byok_raw_answer" ? [{ lane, result: lane.result }] : []);
            const noitraResults = evaluatedResults.filter(({ lane }) => lane.kind === "noitra");
            const turnIsActive = turn.status === "queued" || turn.status === "running";
            const terminalSummary = terminalActivitySummary(turn, noitraResults.length > 0);
            const attachActivityToAmplifiedOutput = !turnIsActive && noitraResults.length > 0;
            const requestedWorkRoute = turn.admissionBody && "routeSelection" in turn.admissionBody.mode
              ? turn.admissionBody.mode.routeSelection : null;
            const canCompareByok = requestedWorkRoute?.kind === "byok_model"
              && rawProviderResults.length === 1 && noitraResults.length === 1
              && rawProviderResults[0]?.result.requestedModelId === requestedWorkRoute.requestedModelId;
            const dispositionEntry = turn.snapshot?.evaluationDispositions?.find((entry) =>
              lanes.find((lane) => lane.id === entry.laneId)?.kind === "noitra")
              ?? turn.snapshot?.evaluationDispositions?.[0];
            return (
              <article className="conversation" id={`turn-${turn.id}`} key={turn.id}>
                <div className="user-message"><span className="message-role">YOU</span><p>{turn.prompt}</p></div>
                <section className={`progress-band ${styles.band}`} aria-label="Recorded run progress">
                  <div className={`progress-head ${styles.head}`} role="status" aria-live="polite"><strong>{progressLabel(turn)}</strong><span className="profile-chip">{entry.executionProfile.toUpperCase()}</span>{(turn.status === "queued" || turn.status === "running") && turn.snapshot && <ElapsedClock startedAt={turn.snapshot.createdAt} />}</div>
                  {activities.length > 0 && !attachActivityToAmplifiedOutput && <RecordedActivityTimeline
                    key={turn.runId ?? turn.id} activities={activities} active={turnIsActive} terminalSummary={terminalSummary} />}
                  {turn.status === "submitting" && !turn.uncertain && <p className="pending-copy">Creating a request quote and submitting the run.</p>}
                  {turn.status === "submitting" && turn.uncertain && <><p className="inline-error" role="alert">{turn.error ?? "The submission may have been accepted, but its status is not confirmed."}</p><p className="pending-copy">Checking status reuses the same idempotency key; it cannot create a second run.</p><button className="reconcile-button" type="button" onClick={() => void checkSubmission(turn)} disabled={pending}>Check submission status</button></>}
                  {turn.status === "queued" && activities.length === 0 && <p className="pending-copy">Waiting for a worker update. No model activity is being simulated.</p>}
                  {turn.status === "running" && activities.length === 0 && <p className="pending-copy">The system has not recorded a stage event yet.</p>}
                  {(turn.status === "queued" || turn.status === "running") && turn.runId && <button className="reconcile-button" type="button" onClick={() => void cancelRun(turn)} disabled={pending}>Stop run</button>}
                  {turn.snapshot && <details className="run-details"><summary>Run details</summary><dl><div><dt>Run ID</dt><dd>{turn.snapshot.runId}</dd></div><div><dt>Status</dt><dd>{turn.snapshot.status}</dd></div><div><dt>Snapshot version</dt><dd>{turn.snapshot.statusVersion}</dd></div><div><dt>Lanes</dt><dd>{lanes.length ? lanes.map((lane) => `${lane.kind}: ${lane.status}`).join(", ") : "Not recorded"}</dd></div><div><dt>Retained events</dt><dd>{turn.snapshot.events.length}</dd></div></dl></details>}
                </section>
                {fixtureResult && <div className="assistant-message"><span className="message-role">NOITRA · FIXTURE</span><p>{fixtureResult.message ?? "Fixture processing completed. No model answer was generated."}</p><span className="fixture-label">Plumbing result · no provider inference</span><ResponseActions text={fixtureResult.message ?? "Fixture processing completed. No model answer was generated."} fileName={`noitra-fixture-${turn.runId ?? turn.id}`} /></div>}
                {canCompareByok ? <section className={styles.comparison} aria-label="Raw and amplified BYOK comparison">
                  <div className={styles.comparisonHeading}><strong>BYOK comparison</strong><span>{requestedWorkRoute.requestedModelId} · same selected model</span></div>
                  <div className={styles.comparisonGrid}>
                    <div className={`assistant-message raw-provider-answer ${styles.comparisonPanel}`}>
                      <span className="message-role">RAW PROVIDER RESPONSE</span>
                      <MarkdownContent content={rawProviderResults[0]!.result.content} />
                      <span className="fixture-label">Direct provider output · not amplified</span>
                      <ResponseActions text={rawProviderResults[0]!.result.content} fileName={`noitra-raw-${turn.runId ?? turn.id}`} />
                    </div>
                    <div className={`assistant-message ${styles.comparisonPanel}`}>
                      <span className="message-role">NOITRA AMPLIFIED · EVALUATED</span>
                      {attachActivityToAmplifiedOutput && <RecordedActivityTimeline activities={activities} active={false} terminalSummary={terminalSummary} />}
                      <PublishedAnswer content={noitraResults[0]!.result.content}
                        contentSha256={noitraResults[0]!.result.contentSha256}
                        fileName={`noitra-amplified-${turn.runId ?? turn.id}`} />
                      <span className="fixture-label">Required evaluation gates passed · report {noitraResults[0]!.result.releaseReportDigest.slice(0, 12)}</span>
                      {dispositionEntry && <EvaluationOutcomeDetails entry={dispositionEntry} />}
                    </div>
                  </div>
                </section> : <>
                  {rawProviderResults.map(({ lane, result }) => <div className="assistant-message raw-provider-answer" key={`${turn.id}-raw-${lane.id}`}>
                    <span className="message-role">RAW PROVIDER RESPONSE</span>
                    <MarkdownContent content={result.content} />
                    <span className="fixture-label">{result.requestedModelId} · direct provider output · not amplified</span>
                    <ResponseActions text={result.content} fileName={`noitra-raw-${turn.runId ?? turn.id}-${lane.id}`} />
                  </div>)}
                  {evaluatedResults.map(({ lane, result }, index) => <div className="assistant-message" key={`${turn.id}-${lane.id}`}>
                  <span className="message-role">{lane.kind === "raw" ? "RAW BASELINE · EVALUATED"
                    : lane.kind === "soul" ? "SOUL AMPLIFIED · EVALUATED" : "NOITRA AMPLIFIED · EVALUATED"}</span>
                  {attachActivityToAmplifiedOutput && lane.kind === "noitra"
                    && evaluatedResults.findIndex((item) => item.lane.kind === "noitra") === index
                    && <RecordedActivityTimeline activities={activities} active={false} terminalSummary={terminalSummary} />}
                  <PublishedAnswer content={result.content} contentSha256={result.contentSha256}
                    fileName={`noitra-${lane.kind}-${turn.runId ?? turn.id}-${lane.id}`} />
                  <span className="fixture-label">Required evaluation gates passed · report {result.releaseReportDigest.slice(0, 12)}</span>
                  {lane.kind === "noitra" && dispositionEntry && <EvaluationOutcomeDetails entry={dispositionEntry} />}
                  </div>)}
                </>}
                {dispositionEntry && evaluatedResults.length === 0 && !fixtureResult && <div className="assistant-message"><span className="message-role">RUN OUTCOME</span><p>{dispositionEntry.manifest.body.deliverables.some((item) => item.status === "withheld")
                  ? "Some deliverables were withheld because required checks did not pass or lacked evidence. No unverified answer is shown."
                  : "No answer was released for this run. The recorded deliverable outcomes are shown below."}</p><EvaluationOutcomeDetails entry={dispositionEntry} /></div>}
                {turn.snapshot && turn.status === "succeeded" && !fixtureResult && evaluatedResults.length === 0 && !dispositionEntry && <div className="assistant-message"><span className="message-role">NOITRA</span><p>Run completed. No user-facing result was returned by this execution profile.</p></div>}
                {turn.status === "incomplete" && !dispositionEntry && <div className="assistant-message"><span className="message-role">RUN STATUS</span><p>This run ended incomplete. Review its run details before continuing.</p></div>}
              </article>
            );
          })}
          <div ref={endOfConversation} aria-hidden="true" />
        </section>
        {(connectionNotice || error) && <div className={error ? "inline-error" : "inline-notice"} role={error ? "alert" : "status"}>{error || connectionNotice}</div>}
        {recoveryNotice && <div className="inline-notice" role="status">{recoveryNotice}{pendingRecoveryKey && <button className="reconcile-button" type="button" onClick={() => void checkRecoveredSubmission()} disabled={pending}>Check previous submission</button>}</div>}
        {!entry.demoExecutionAvailable && <div className="composer-wrap">
          {entry.executionProfile === "live" && <label className="composer-hint" htmlFor="execution-mode-select">
            Execution mode
            <select id="execution-mode-select" value={executionMode} disabled={pending || activeWork}
              onChange={(event) => {
                setPendingByokQuote(null);
                setExecutionMode(event.currentTarget.value === "byok" ? "byok" : "auto");
              }}>
              <option value="auto">Noitra Auto · approved routing</option>
              <option value="byok" disabled={entry.workByokEnabled !== true}>
                {entry.workByokEnabled === true ? "BYOK · select a provider model" : "BYOK · pending release qualification"}
              </option>
            </select>
          </label>}
          {entry.workByokEnabled !== true && <div className="inline-notice" role="status">
            <p>Live provider execution is unavailable in this environment. Prompts are not sent to an LLM; fixture results, when enabled, are labeled as fixtures. Key verification and model selection do not bypass route or execution checks.</p>
            <p><Link href={`/workspaces/${entry.workspaceId}/settings/credentials`}>Provider keys and model setup</Link></p>
          </div>}
          {entry.executionProfile === "live" && entry.workByokEnabled === true && executionMode === "byok" && <label className="composer-hint" htmlFor="byok-route-select">
            Approved provider model
            <select id="byok-route-select" value={selectedByokBindingId} disabled={routeLoading || pending || activeWork}
              onChange={(event) => {
                setPendingByokQuote(null);
                setSelectedByokBindingId(event.currentTarget.value);
              }}>
              <option value="">{routeLoading ? "Loading approved routes…" : "Choose a provider model"}</option>
              {byokRoutes.map((route) => <option key={route.bindingId} value={route.bindingId}>
                {route.providerKey} · {route.displayName} ({route.modelId})
              </option>)}
            </select>
          </label>}
          {entry.executionProfile === "live" && entry.workByokEnabled === true && executionMode === "byok" && <p className="composer-hint">
            Your provider bills both lanes directly. Noitra’s internal controls do not cap your provider invoice.
          </p>}
          {pendingByokQuote && entry.executionProfile === "live" && entry.workByokEnabled === true && executionMode === "byok" && (() => {
            const exposure = pendingByokQuote.response.executionExposure;
            const quoteRoute = byokRoutes.find((route) => route.bindingId === pendingByokQuote.bindingId);
            return <section className={`inline-notice ${styles.quoteReview}`} aria-label="BYOK quote review">
              <h2>Review before sending</h2>
              <p>{quoteRoute ? `${quoteRoute.providerKey} · ${quoteRoute.displayName} (${quoteRoute.modelId})` : "Selected approved provider model"}</p>
              <dl>
                <div><dt>Noitra per-run exposure limit</dt><dd>{formatUsdMicros(exposure.perRunUsdMicros)}</dd></div>
                <div><dt>Raw lane internal limit</dt><dd>{formatUsdMicros(exposure.rawLaneUsdMicros)}</dd></div>
                <div><dt>Noitra lane internal limit</dt><dd>{formatUsdMicros(exposure.noitraLaneUsdMicros)}</dd></div>
                <div><dt>Rolling internal limit</dt><dd>{formatUsdMicros(exposure.rollingUsdMicros)} / {Math.round(exposure.rollingWindowSeconds / 60)} min</dd></div>
                {exposure.resourceLimits.map((limit) => <div key={limit.resourceUnit}>
                  <dt>{limit.resourceUnit === "compute_ms" ? "Compute time" : limit.resourceUnit === "token" ? "Tokens" : "Requests"} · per run / Raw / Noitra / rolling</dt>
                  <dd>{formatUnits(limit.perRunUnits)} / {formatUnits(limit.rawLaneUnits)} / {formatUnits(limit.noitraLaneUnits)} / {formatUnits(limit.rollingUnits)}</dd>
                </div>)}
              </dl>
              <p>No provider price estimate is available. These are Noitra internal limits, not a provider invoice cap. This quote reserves no funds and expires {new Date(pendingByokQuote.response.expiresAt).toLocaleTimeString()}.</p>
              <p>Press Send again to accept these limits and submit both lanes.</p>
              <button type="button" onClick={() => setPendingByokQuote(null)} disabled={pending}>Discard quote</button>
            </section>;
          })()}
          {routeError && entry.executionProfile === "live" && entry.workByokEnabled === true && executionMode === "byok" && <p className="inline-error" role="alert">{routeError}</p>}
          {!routeLoading && entry.executionProfile === "live" && entry.workByokEnabled === true && executionMode === "byok" && !routeError && byokRoutes.length === 0
            && <div className="inline-notice" role="status">
              <p>No executable provider route is available yet. Add or verify a provider key and select an account-listed model; the workspace will show when required route checks are complete.</p>
              <p><Link href={`/workspaces/${entry.workspaceId}/settings/credentials`}>Provider keys and model selection</Link></p>
            </div>}
          <form className="composer-card chat-composer" onSubmit={(event) => void submit(event)}>
            <label className="sr-only" htmlFor="work-prompt">Message Noitra</label>
            <textarea id="work-prompt" value={draft} onChange={(event) => {
              setPendingByokQuote(null);
              setDraft(event.target.value);
            }} onKeyDown={(event) => {
              const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
              if (enterToSend && event.key === "Enter" && !event.shiftKey && !composing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }} placeholder={pendingRecoveryKey ? "Check the previous submission before sending another request." : !workEnabled && entry.executionProfile === "fixture" ? "Work mode is not enabled in this workspace." : disclosure.placeholder} maxLength={16_384} disabled={!workEnabled || recoveryReadyWorkspace !== entry.workspaceId || pending || activeWork || Boolean(pendingRecoveryKey)} aria-describedby="composer-hint" />
            <div className="composer-footer"><div className="composer-tools"><button type="button" disabled title="Files are unavailable until both BYOK lanes can classify and context-check their contents" aria-label="Attachments unavailable until both BYOK lanes can classify and context-check file contents"><DsrtIcon name="plus" /></button><span>{byteLength.toLocaleString()} / 16,384 UTF-8 bytes · {entry.executionProfile} profile</span><button type="button" className={`enter-send-toggle${enterToSend ? " enabled" : ""}`} aria-pressed={enterToSend} onClick={() => setEnterToSend((enabled) => !enabled)}>Enter to send</button></div><button className="send-button" type="submit" disabled={!canSubmit} aria-label={entry.executionProfile === "live" && executionMode === "byok" ? pendingByokQuote ? "Confirm quote and send both lanes" : "Get BYOK quote" : "Send message"}>{pending ? <span className="button-spinner"/> : <DsrtIcon name="send" />}</button></div>
          </form>
          <p id="composer-hint" className="composer-hint">{activeWork ? "Wait for this run to finish before sending another request." : pendingByokQuote && executionMode === "byok" ? "Review the quote above. Send again to accept these limits and submit both lanes." : entry.executionProfile === "live" && executionMode === "byok" ? "Send to review Noitra’s internal limits before either lane is admitted." : enterToSend ? "Enter sends · Shift+Enter adds a line" : "Enter adds a line · Use the send button to submit"}</p>
          <p className="composer-disclaimer">{disclosure.disclaimer}</p>
        </div>}
      </section>
    </main>
  );
}


