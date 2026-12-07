import { z } from "zod";
import { EvaluationDeliverableDispositionManifestV1 } from "./verification.js";

export * from "./plan.js";
export * from "./assessment.js";
export * from "./context.js";
export * from "./intake.js";
export * from "./registry.js";
export * from "./execution.js";
export * from "./extractive-answer.js";
export * from "./execution-queue.js";
export * from "./routing.js";
export * from "./evaluation.js";
export * from "./evaluation-lab.js";
export * from "./evaluation-lab-grade.js";
export * from "./verification.js";
export * from "./repair.js";
export * from "./qualification.js";
export * from "./release-qualification.js";
export * from "./study-qualification.js";
export * from "./credentials.js";
export * from "./demo-execution.js";
export * from "./model-identity-review.js";
export * from "./registry-route-fact-review.js";
export * from "./provider-billing.js";
export * from "./provider-billing-reconciliation.js";
export * from "./provider-billing-attribution.js";

export const UuidV1 = z.uuid();
export const WorkModeV1 = z.strictObject({ kind: z.literal("work") });
export const WarSoulModeV1 = z.strictObject({
  kind: z.literal("war_soul"),
  baseline: z.strictObject({ modelRevisionId: UuidV1, credentialHandleId: UuidV1 }),
});
export const WarNoitraModeV1 = z.strictObject({
  kind: z.literal("war_noitra"),
  baseline: z.strictObject({ modelRevisionId: UuidV1, credentialHandleId: UuidV1 }),
});
export const ModeV1 = z.discriminatedUnion("kind", [WorkModeV1, WarSoulModeV1, WarNoitraModeV1]);
const UserTextV1 = z.string().refine(
  (value) => value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= 16_384,
  "Text must contain non-whitespace content and be at most 16 KiB in UTF-8.",
);
export const QuoteRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: ModeV1,
  input: z.strictObject({ text: UserTextV1, attachmentIds: z.array(UuidV1).max(4).refine((ids) => new Set(ids).size === ids.length) }),
});
export const AdmissionRequestV1 = QuoteRequestV1.extend({ quoteId: UuidV1 });
export const LaneKindV1 = z.enum(["raw", "soul", "noitra"]);
export const RunStatusV1 = z.enum(["queued", "running", "succeeded", "incomplete", "failed", "cancelled"]);
export const AdmissionReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  runId: UuidV1,
  status: z.literal("queued"),
  lanes: z.array(z.strictObject({ id: UuidV1, kind: LaneKindV1 })).min(1).max(2),
  admittedAt: z.iso.datetime(),
  statusUrl: z.string().min(1),
});
export const ApiErrorCodeV1 = z.enum([
  "INVALID_REQUEST", "BODY_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "AUTH_REQUIRED",
  "AUTH_UNAVAILABLE",
  "MODE_FORBIDDEN", "ORIGIN_FORBIDDEN", "NOT_FOUND", "IDEMPOTENCY_CONFLICT", "ATTACHMENT_REVISION_CONFLICT",
  "ROUTE_UNAVAILABLE",
  "QUOTE_STALE", "QUOTE_MISMATCH", "ATTACHMENTS_UNAVAILABLE", "BASELINE_INELIGIBLE",
  "DESTINATION_INELIGIBLE", "QUOTA_EXCEEDED", "RATE_LIMITED", "ADMISSION_UNAVAILABLE",
  "MODEL_EXECUTION_NOT_RELEASED",
  "BYOK_EXECUTION_POLICY_UNAVAILABLE", "BYOK_EXECUTION_POLICY_INVALID", "BYOK_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE",
  "PROVIDER_RATE_LIMITED", "PROVIDER_KEY_REJECTED", "PROVIDER_CATALOG_UNAVAILABLE", "PROVIDER_CATALOG_INVALID",
  "CREDENTIALS_READ_ONLY",
  "REGISTRY_REVIEW_FORBIDDEN", "REGISTRY_REVIEW_NOT_READY", "REGISTRY_REVIEW_CONFLICT",
  "PROVIDER_BILLING_EXPORT_INVALID", "PROVIDER_BILLING_EXPORT_FORBIDDEN", "PROVIDER_BILLING_EXPORT_UNAVAILABLE",
  "PROVIDER_BILLING_ATTRIBUTION_INVALID", "PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN",
  "PROVIDER_BILLING_ATTRIBUTION_CONFLICT", "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE",
  "ATTACHMENT_LIMIT", "INTAKE_UNAVAILABLE", "CREDENTIALS_UNAVAILABLE", "CREDENTIAL_VERIFICATION_UNAVAILABLE", "CREDENTIAL_SAVE_REJECTED", "WORKSPACE_ALREADY_ASSIGNED",
]);
export const ApiErrorV1 = z.strictObject({
  error: z.strictObject({ code: ApiErrorCodeV1, message: z.string(), requestId: UuidV1 }),
});
export type ApiErrorCode = z.infer<typeof ApiErrorCodeV1>;

export type QuoteRequestV1 = z.infer<typeof QuoteRequestV1>;
export type AdmissionRequestV1 = z.infer<typeof AdmissionRequestV1>;
export type AdmissionReceiptV1 = z.infer<typeof AdmissionReceiptV1>;
export type WorkspaceCreateRequestV1 = z.infer<typeof WorkspaceCreateRequestV1>;
export type WorkspaceCreateResponseV1 = z.infer<typeof WorkspaceCreateResponseV1>;
export type LaneKindV1 = z.infer<typeof LaneKindV1>;
export type RunStatusV1 = z.infer<typeof RunStatusV1>;

const FixtureQuoteResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  quoteId: UuidV1,
  expiresAt: z.iso.datetime(),
  mode: z.literal("work"),
  profile: z.literal("fixture"),
  costBasis: z.string(),
});
const LiveQuoteResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  quoteId: UuidV1,
  expiresAt: z.iso.datetime(),
  mode: z.literal("work"),
  profile: z.literal("live"),
  currency: z.literal("USD"),
  maxCostUsdMicros: z.string().regex(/^[1-9][0-9]{0,18}$/),
  costModelRevision: z.string().min(1).max(128),
  costModelDigest: z.string().regex(/^[0-9a-f]{64}$/),
});
export const QuoteResponseV1 = z.discriminatedUnion("profile", [FixtureQuoteResponseV1, LiveQuoteResponseV1]);
export const WorkspaceEntryV1 = z.strictObject({
  schemaVersion: z.literal(1), workspaceId: UuidV1, workspaceLabel: z.string(),
  enabledModes: z.array(z.enum(["work", "war_soul", "war_noitra"])),
  executionProfile: z.enum(["fixture", "live", "disabled"]),
  workByokEnabled: z.boolean().optional(),
  demoExecutionAvailable: z.boolean().optional(),
});
export const WorkspaceCreateRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.string().trim().min(2).max(120).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
});
export const WorkspaceCreateResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: UuidV1,
  workspaceLabel: z.string().min(2).max(120),
});export const WorkspaceListV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaces: z.array(z.strictObject({
    workspaceId: UuidV1, workspaceLabel: z.string(),
    enabledModes: z.array(z.enum(["work", "war_soul", "war_noitra"])),
  })).max(100),
});
export const RunSnapshotV1 = z.strictObject({
  schemaVersion: z.literal(1), runId: UuidV1, status: RunStatusV1,
  statusVersion: z.string().regex(/^[0-9]+$/), createdAt: z.iso.datetime(),
  input: z.strictObject({ text: z.string(), attachmentIds: z.array(UuidV1) }),
  eventCursor: z.string().regex(/^[0-9]+$/),
  events: z.array(z.strictObject({ seq: z.string().regex(/^[0-9]+$/), kind: z.string(), occurredAt: z.iso.datetime(), payload: z.record(z.string(), z.unknown()) })),
  evaluationDispositions: z.array(z.strictObject({
    laneId: UuidV1,
    manifest: EvaluationDeliverableDispositionManifestV1,
  })).max(2).refine((items) => new Set(items.map((item) => item.laneId)).size === items.length,
    "Evaluation disposition manifests must have unique lane IDs.").optional(),
  lanes: z.array(z.strictObject({
    id: UuidV1, kind: LaneKindV1, status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
    result: z.strictObject({
      fixture: z.boolean(), fixtureId: z.string(),
      laneKind: LaneKindV1, message: z.string(),
    }).or(z.strictObject({
      schemaVersion: z.literal(1), kind: z.literal("evaluated_answer"),
      content: z.string().min(1).max(2_097_152),
      contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
      candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
      evaluationDigest: z.string().regex(/^[0-9a-f]{64}$/),
      releaseReportDigest: z.string().regex(/^[0-9a-f]{64}$/),
    })).or(z.strictObject({
      schemaVersion: z.literal(1), kind: z.literal("byok_raw_answer"),
      content: z.string().min(1).max(2_097_152),
      contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
      candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
      routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
      providerId: UuidV1,
      requestedModelId: z.string().min(1).max(512),
      assurance: z.literal("provider_response_not_amplified"),
    })).nullable(),
  })),
});
export const RunProgressSignalV1 = z.strictObject({
  schemaVersion: z.literal(1),
  eventCursor: z.string().regex(/^[0-9]+$/),
  statusVersion: z.string().regex(/^[0-9]+$/),
  status: RunStatusV1,
});
export const SystemStatusV1 = z.strictObject({
  schemaVersion: z.literal(1),
  app: z.literal("noitra"),
  configured: z.boolean(),
  databaseReady: z.boolean(),
  executionProfile: z.enum(["fixture", "live", "unavailable"]),
  modelExecutionAvailable: z.literal(false),
  workerAvailability: z.enum(["available", "unavailable", "unknown"]),
  reason: z.enum([
    "APPLICATION_CONFIGURATION_UNAVAILABLE",
    "DATABASE_UNAVAILABLE",
    "FIXTURE_PROFILE_DOES_NOT_CALL_MODELS",
    "MODEL_EXECUTION_NOT_RELEASED",
  ]),
}).superRefine((status, ctx) => {
  const expectedReason = !status.configured ? "APPLICATION_CONFIGURATION_UNAVAILABLE"
    : !status.databaseReady ? "DATABASE_UNAVAILABLE"
      : status.executionProfile === "fixture" ? "FIXTURE_PROFILE_DOES_NOT_CALL_MODELS"
        : "MODEL_EXECUTION_NOT_RELEASED";
  if (status.databaseReady && !status.configured) {
    ctx.addIssue({ code: "custom", path: ["databaseReady"], message: "Database cannot be ready when application configuration is invalid." });
  }
  if (status.reason !== expectedReason) {
    ctx.addIssue({ code: "custom", path: ["reason"], message: "Status reason must match the reported configuration, database, and profile state." });
  }
});
export const WorkerAvailabilityV1 = z.strictObject({
  schemaVersion: z.literal(1),
  availability: z.enum(["available", "unavailable"]),
});
export const FixtureJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: UuidV1,
  runId: UuidV1,
  laneId: UuidV1,
  kind: z.enum(["raw", "soul", "noitra"]),
  fence: z.string().refine(
    (value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
    "Fence must be a positive PostgreSQL bigint encoded as decimal text.",
  ),
  manifest: z.record(z.string(), z.unknown()),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).superRefine((claim, ctx) => {
  if (claim.manifest.profile !== "fixture") {
    ctx.addIssue({ code: "custom", path: ["manifest", "profile"], message: "Fixture claims require the fixture profile." });
  }
  if (claim.manifest.inputDigest !== claim.inputDigest) {
    ctx.addIssue({ code: "custom", path: ["inputDigest"], message: "Claim digest must match the run manifest." });
  }
});
export const RunHistoryItemV1 = z.strictObject({
  runId: UuidV1,
  title: z.string().max(128),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  status: RunStatusV1,
  statusVersion: z.string().regex(/^[0-9]+$/),
  createdAt: z.iso.datetime(),
  lanes: z.array(z.strictObject({ kind: LaneKindV1, status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]) })).max(2),
});
export const RunHistoryV1 = z.strictObject({ schemaVersion: z.literal(1), runs: z.array(RunHistoryItemV1).max(100) });
export type QuoteResponseV1 = z.infer<typeof QuoteResponseV1>;
export type WorkspaceEntryV1 = z.infer<typeof WorkspaceEntryV1>;
export type WorkspaceListV1 = z.infer<typeof WorkspaceListV1>;
export type RunSnapshotV1 = z.infer<typeof RunSnapshotV1>;
export type RunProgressSignalV1 = z.infer<typeof RunProgressSignalV1>;
export type SystemStatusV1 = z.infer<typeof SystemStatusV1>;
export type FixtureJobClaimV1 = z.infer<typeof FixtureJobClaimV1>;
export type RunHistoryItemV1 = z.infer<typeof RunHistoryItemV1>;
export type RunHistoryV1 = z.infer<typeof RunHistoryV1>;
