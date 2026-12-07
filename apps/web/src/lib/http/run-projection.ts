import {
  LaneKindV1,
  RunSnapshotV1,
  UuidV1,
  type RunSnapshotV1 as RunSnapshot,
} from "@noitra/contracts/v1";
import { digestJson } from "@noitra/admission";
import { z } from "zod";

const PublicRunEventPayloadV1 = {
  RunAccepted: z.strictObject({
    profile: z.enum(["fixture", "live"]),
    laneKinds: z.array(LaneKindV1).min(1).max(2),
  }),
  StageStarted: z.strictObject({
    stage: z.literal("fixture_execution"),
    laneKind: LaneKindV1,
  }),
  StageCompleted: z.strictObject({
    stage: z.literal("fixture_execution"),
    laneKind: LaneKindV1,
    profile: z.literal("fixture"),
  }),
  StageFailed: z.strictObject({
    stage: z.literal("fixture_execution"),
    laneKind: LaneKindV1,
    reasonCategory: z.literal("RETRY_EXHAUSTED"),
  }),
  RunTerminal: z.strictObject({
    status: z.enum(["succeeded", "incomplete", "failed", "cancelled"]),
    profile: z.string().min(1).max(64).optional(),
    reasonCategory: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable().optional(),
  }),
} as const;

type PublicRunEventKind = keyof typeof PublicRunEventPayloadV1;

const MAX_SIGNED_BIGINT = 9_223_372_036_854_775_807n;
const EventSequenceV1 = z.string().regex(/^[1-9][0-9]{0,18}$/);
// Older event payloads may embed PostgreSQL bigint values as JSON numbers.
// Accept only exactly representable integers before comparing to the outer row sequence.
const LifecycleSequenceV1 = z.union([
  EventSequenceV1,
  z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).transform((value) => String(value)),
]);
const EventCursorV1 = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
const ReasonCategoryV1 = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable();
const LifecyclePayloadBaseV1 = {
  schemaVersion: z.literal(1),
  runId: UuidV1,
  seq: LifecycleSequenceV1,
  reasonCategory: ReasonCategoryV1,
} as const;
const PlanningPayloadBaseV1 = {
  ...LifecyclePayloadBaseV1,
  laneId: UuidV1,
  stage: z.literal("planning"),
  candidateCount: z.number().int().min(0).max(3),
} as const;
const LifecycleEventPayloadV1 = {
  IntakePreflightCompleted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    stageDisposition: z.enum(["allowed", "blocked"]),
  }),
  AssessmentCompleted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    stageDisposition: z.enum(["proceed", "proceed_with_assumption", "conditional", "clarify", "defer", "partial", "restrict", "deny", "blocked", "failed"]),
  }),
  AssessmentStarted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stageGeneration: z.number().int().min(1).max(2_147_483_647),
  }),
  AssessmentFailed: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stageDisposition: z.literal("failed"),
  }),
  ContextPackCompleted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    stageDisposition: z.enum(["ready", "partial", "blocked", "needs_segmented_plan"]),
  }),
  ContextPackStarted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stageGeneration: z.number().int().min(1).max(2_147_483_647),
  }),
  ContextPackFailed: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stageDisposition: z.literal("failed"),
  }),
  RouteSelectionFailed: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stageDisposition: z.literal("blocked"),
  }),
  ExecutionNodeStarted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stage: z.literal("execution"),
    stageDisposition: z.literal("started"),
    executionJobId: UuidV1,
    leaseFence: EventSequenceV1,
  }),
  ExecutionRequestPrepared: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stage: z.literal("execution"),
    stageDisposition: z.literal("request_prepared"),
    executionJobId: UuidV1,
    leaseFence: EventSequenceV1,
  }),
  ExecutionNodeCompleted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stage: z.literal("execution"),
    stageDisposition: z.literal("response_captured"),
    executionJobId: UuidV1,
    leaseFence: EventSequenceV1,
  }),
  ExecutionModelStreaming: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stage: z.literal("execution"),
    stageDisposition: z.literal("streaming"),
    executionJobId: UuidV1,
    leaseFence: EventSequenceV1,
  }),
  ExecutionModelProgress: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stage: z.literal("execution"),
    stageDisposition: z.literal("streaming"),
    executionJobId: UuidV1,
    leaseFence: EventSequenceV1,
    bytesReceived: z.number().int().min(1).max(2_097_152),
    observationSequence: z.number().int().min(1).max(2_147_483_647),
  }),
  ExecutionFailed: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    // Added by migration 26. Optional to preserve already persisted event history.
    executionJobId: UuidV1.optional(),
    stage: z.literal("execution"),
    stageDisposition: z.enum(["failed", "recovery_required"]),
  }),
  EvaluatedAnswerPublished: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
    evaluationDigest: z.string().regex(/^[0-9a-f]{64}$/),
    releaseReportDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  PlanPrepared: z.strictObject({ ...PlanningPayloadBaseV1, disposition: z.literal("prepared") }),
  PlanStarted: z.strictObject({
    ...LifecyclePayloadBaseV1,
    laneId: UuidV1,
    stageGeneration: z.number().int().min(1).max(2_147_483_647),
  }),
  PlanPartial: z.strictObject({ ...PlanningPayloadBaseV1, disposition: z.literal("partial") }),
  PlanClarificationRequired: z.strictObject({ ...PlanningPayloadBaseV1, disposition: z.literal("clarify") }),
  PlanBlocked: z.strictObject({ ...PlanningPayloadBaseV1, disposition: z.literal("blocked") }),
} as const;

type LifecycleEventKind = keyof typeof LifecycleEventPayloadV1;

function isLifecycleEventKind(kind: string): kind is LifecycleEventKind {
  return Object.hasOwn(LifecycleEventPayloadV1, kind);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isPublicRunEventKind(value: string): value is PublicRunEventKind {
  return Object.hasOwn(PublicRunEventPayloadV1, value);
}

/**
 * Project the private run ledger onto the small event vocabulary the user interface
 * is allowed to display. Unknown kinds, malformed payloads, and extra fields are
 * omitted; provider, candidate, verifier, prompt, and billing details never pass
 * through this boundary as public events.
 */
export function projectPublicRunSnapshotV1(value: unknown): RunSnapshot | null {
  const source = asRecord(value);
  if (!source || !Array.isArray(source.events) || source.events.length > 25) return null;
  const cursorResult = EventCursorV1.safeParse(source.eventCursor);
  if (!cursorResult.success) return null;
  const cursor = BigInt(cursorResult.data);
  if (cursor > MAX_SIGNED_BIGINT) return null;

  // Validate ordering against every raw event, but inspect only fields in the public
  // allowlist. Internal payloads are not recursively copied or passed to Zod.
  const safeEvents: RunSnapshot["events"] = [];
  let previousSequence = 0n;
  for (const rawEvent of source.events) {
    const event = asRecord(rawEvent);
    if (!event) return null;
    const sequenceResult = EventSequenceV1.safeParse(event.seq);
    if (!sequenceResult.success) return null;
    const sequence = BigInt(sequenceResult.data);
    if (sequence <= previousSequence || sequence > cursor) return null;
    previousSequence = sequence;

    if (typeof event.kind !== "string") continue;
    const occurredAt = z.iso.datetime().safeParse(event.occurredAt);
    if (!occurredAt.success) continue;
    const rawPayload = asRecord(event.payload);
    if (!rawPayload) continue;
    if (isLifecycleEventKind(event.kind)) {
      const lifecycle = LifecycleEventPayloadV1[event.kind].safeParse(rawPayload);
      if (!lifecycle.success || lifecycle.data.runId !== source.runId || lifecycle.data.seq !== sequenceResult.data) continue;
      const stage = event.kind === "IntakePreflightCompleted" ? "intake_preflight"
        : event.kind === "AssessmentCompleted" || event.kind === "AssessmentFailed" || event.kind === "AssessmentStarted" ? "assessment"
          : event.kind === "ContextPackStarted" || event.kind === "ContextPackCompleted" || event.kind === "ContextPackFailed" ? "context_pack"
            : event.kind === "RouteSelectionFailed" ? "routing"
              : event.kind === "EvaluatedAnswerPublished" ? "evaluation"
              : event.kind === "ExecutionNodeStarted" || event.kind === "ExecutionRequestPrepared" || event.kind === "ExecutionModelStreaming"
                || event.kind === "ExecutionModelProgress"
                || event.kind === "ExecutionNodeCompleted" || event.kind === "ExecutionFailed" ? "execution"
                : event.kind === "PlanStarted" || event.kind === "PlanPrepared" || event.kind === "PlanPartial"
                || event.kind === "PlanClarificationRequired" || event.kind === "PlanBlocked" ? "planning" : "context_pack";
      const projectedPayload = "stageDisposition" in lifecycle.data
        ? { stage, stageDisposition: lifecycle.data.stageDisposition }
        : "disposition" in lifecycle.data ? { stage, stageDisposition: lifecycle.data.disposition } : { stage };
      const payload = {
        ...projectedPayload,
        ...( "laneId" in lifecycle.data ? { laneId: lifecycle.data.laneId } : {}),
        ...(event.kind === "ExecutionModelProgress" && "bytesReceived" in lifecycle.data
          ? { bytesReceived: lifecycle.data.bytesReceived } : {}),
      };
      safeEvents.push({
        seq: sequenceResult.data,
        occurredAt: occurredAt.data,
        kind: event.kind,
        payload,
      });
      continue;
    }
    if (!isPublicRunEventKind(event.kind) || Object.keys(rawPayload).length > 3) continue;
    if (event.kind === "RunAccepted" && (!Array.isArray(rawPayload.laneKinds) || rawPayload.laneKinds.length > 2)) continue;
    const payload = PublicRunEventPayloadV1[event.kind].safeParse(rawPayload);
    if (!payload.success) continue;
    safeEvents.push({ seq: sequenceResult.data, occurredAt: occurredAt.data, kind: event.kind, payload: payload.data });
  }

  const parsed = RunSnapshotV1.safeParse({ ...source, events: safeEvents });
  if (!parsed.success || parsed.data.evaluationDispositions?.some(({ manifest }) =>
    digestJson(manifest.body) !== manifest.digest)) return null;
  return parsed.data;
}
