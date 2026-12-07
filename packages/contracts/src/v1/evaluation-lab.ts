import { z } from "zod";
import { EvaluationAssignmentInputV1, EvaluationAssignmentMaterializationV1 } from "./evaluation.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const CanonicalUtc = z.iso.datetime().refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}, "Timestamp must use canonical UTC milliseconds.");
const PositiveInteger = z.number().int().min(1).max(1_000_000);

/** Named independently operated duties in N4-13. They are not serving-worker permissions. */
export const EvaluationLabDutyV1 = z.enum([
  "benchmark_steward", "trial_operator", "finops", "evaluation_lead",
  "domain_reviewer", "statistician", "release_approver",
]);

export const EvaluationLabPrincipalV1 = z.strictObject({
  principalId: z.uuid(),
  duty: EvaluationLabDutyV1,
});

/** Opaque, revision-only assignment manifest imported before a benchmark is sealed. */
export const EvaluationLabAssignmentImportV1 = z.strictObject({
  schemaVersion: z.literal(1),
  input: EvaluationAssignmentInputV1,
  materialization: EvaluationAssignmentMaterializationV1,
});

/** Independent service identities for the experiment execution and evidence stages. */
export const EvaluationLabDeploymentIdentityV1 = z.strictObject({
  stage: z.enum(["generation", "validation", "judging", "adjudication", "accounting"]),
  deploymentIdentity: Id,
});

/**
 * Immutable preregistration header. Task data stays in the lab's rights-controlled
 * corpus store; the serving system receives only opaque revision references.
 */
export const EvaluationLabRegistrationV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  tenantId: z.uuid(),
  registrationId: z.uuid(),
  registrationDigest: Digest,
  createdAtUtc: CanonicalUtc,
  protocolRevision: Id,
  corpusRevision: Id,
  corpusRightsEvidenceDigest: Digest,
  splitRevision: Id,
  splitDigest: Digest,
  assignmentMethod: z.literal("balanced_latin_square_v1"),
  assignmentSeedCommitment: Digest,
  assignmentDigest: Digest,
  arms: z.array(z.strictObject({
    armId: Id,
    immutableConfigDigest: Digest,
    role: z.enum(["baseline", "candidate"]),
  })).length(2),
  taskRevisionSetDigest: Digest,
  rubricRevision: Id,
  rubricDigest: Digest,
  primaryOutcome: z.strictObject({
    measureRevision: Id,
    direction: z.enum(["higher_is_better", "lower_is_better"]),
    evidenceClass: z.enum(["objective_external", "independent_domain_review", "model_judgment_proxy"]),
    minimumSupport: PositiveInteger,
  }),
  statisticalPlan: z.strictObject({
    estimandRevision: Id,
    estimator: z.enum(["paired_mean_difference_v1", "paired_log_cost_ratio_v1"]),
    confidenceLevel: z.number().finite().gt(0.5).lt(1),
    bootstrapRevision: Id,
    minimumPairedUnits: PositiveInteger,
    maximumMissingFraction: z.number().finite().min(0).max(0.5),
  }),
  gates: z.strictObject({
    qualityNonInferiorityMargin: z.number().finite().min(0).max(1),
    maximumSevereHarmRate: z.number().finite().min(0).max(1),
    maximumCostMicros: z.string().regex(/^(0|[1-9][0-9]{0,39})$/),
    maximumLatencyMillis: PositiveInteger,
  }),
  resourceLimits: z.strictObject({
    maximumUnits: z.number().int().min(1).max(100_000),
    maximumAttemptsPerUnit: z.number().int().min(1).max(20),
    maximumConcurrentTrials: z.number().int().min(1).max(10_000),
    maximumWallClockSeconds: z.number().int().min(1).max(31_536_000),
  }),
  principals: z.array(EvaluationLabPrincipalV1).min(7).max(64),
  deploymentIdentities: z.array(EvaluationLabDeploymentIdentityV1).length(5),
  twoPersonControls: z.array(z.strictObject({
    action: z.enum(["seal_benchmark", "unblind", "publish_report"]),
    principalIds: z.array(z.uuid()).length(2),
  })).length(3),
}).superRefine((registration, ctx) => {
  const armIds = registration.arms.map((arm) => arm.armId);
  const armRoles = registration.arms.map((arm) => arm.role);
  if (new Set(armIds).size !== 2 || new Set(armRoles).size !== 2) {
    ctx.addIssue({ code: "custom", path: ["arms"], message: "The frozen design requires exactly one distinct baseline and candidate arm." });
  }
  if (registration.arms[0]!.armId >= registration.arms[1]!.armId) {
    ctx.addIssue({ code: "custom", path: ["arms"], message: "Arm declarations must use stable lexical order." });
  }
  const duties = registration.principals.map((principal) => principal.duty);
  const principalIds = registration.principals.map((principal) => principal.principalId);
  if (new Set(duties).size !== duties.length || new Set(principalIds).size !== principalIds.length) {
    ctx.addIssue({ code: "custom", path: ["principals"], message: "Each N4-13 human duty must map to its own principal." });
  }
  const requiredDuties = EvaluationLabDutyV1.options;
  if (requiredDuties.some((duty) => !duties.includes(duty))) {
    ctx.addIssue({ code: "custom", path: ["principals"], message: "All seven independent N4-13 duties must be assigned before registration." });
  }
  const deploymentStages = registration.deploymentIdentities.map((deployment) => deployment.stage);
  const deploymentNames = registration.deploymentIdentities.map((deployment) => deployment.deploymentIdentity);
  if (new Set(deploymentStages).size !== 5 || new Set(deploymentNames).size !== 5) {
    ctx.addIssue({ code: "custom", path: ["deploymentIdentities"], message: "Generation, validation, judging, adjudication, and accounting require distinct deployment identities." });
  }
  const controlActions = registration.twoPersonControls.map((control) => control.action);
  if (new Set(controlActions).size !== 3) {
    ctx.addIssue({ code: "custom", path: ["twoPersonControls"], message: "Seal, unblind, and publish each require a declared two-person control." });
  }
  for (const [index, control] of registration.twoPersonControls.entries()) {
    if (control.principalIds[0] === control.principalIds[1]
      || control.principalIds.some((principalId) => !principalIds.includes(principalId))) {
      ctx.addIssue({ code: "custom", path: ["twoPersonControls", index], message: "Two-person controls require two registered, distinct principals." });
    }
  }
  if (registration.resourceLimits.maximumUnits < registration.statisticalPlan.minimumPairedUnits) {
    ctx.addIssue({ code: "custom", path: ["resourceLimits", "maximumUnits"], message: "The run budget cannot be smaller than its preregistered minimum paired support." });
  }
});

/** Durable at-least-once lab event envelope. Payloads are stored separately by digest. */
export const EvaluationLabEventEnvelopeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: z.uuid(),
  studyId: z.uuid(),
  sequence: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n),
  eventType: z.enum([
    "study_registered", "benchmark_sealed", "trial_scheduled", "trial_leased",
    "generation_recorded", "validation_recorded", "judgment_recorded",
    "human_review_recorded", "accounting_posted", "trial_finalized",
    "study_unblinded", "report_published", "study_cancelled",
  ]),
  actorPrincipalId: z.uuid(),
  idempotencyKey: z.string().min(16).max(256),
  payloadDigest: Digest,
  previousEventDigest: Digest.nullable(),
  occurredAtUtc: CanonicalUtc,
  digest: Digest,
}).superRefine((event, ctx) => {
  if ((event.sequence === "0") !== (event.previousEventDigest === null)) {
    ctx.addIssue({ code: "custom", path: ["previousEventDigest"], message: "Only the first event may omit a predecessor digest." });
  }
});

/** Explicitly non-promotable runtime diagnostics; graders cannot consume these as outcomes. */
export const EvaluationRuntimeDiagnosticV1 = z.strictObject({
  schemaVersion: z.literal(1),
  runtimeRunRef: Id,
  runtimeReceiptDigest: Digest,
  diagnosticType: z.enum(["critic_score", "self_verification", "planner_confidence", "provider_usage"]),
  valueDigest: Digest,
  recordedAtUtc: CanonicalUtc,
  eligibility: z.literal("diagnostic_only_not_an_independent_grade"),
});

export type EvaluationLabRegistration = z.infer<typeof EvaluationLabRegistrationV1>;
export type EvaluationLabAssignmentImport = z.infer<typeof EvaluationLabAssignmentImportV1>;
export type EvaluationLabEventEnvelope = z.infer<typeof EvaluationLabEventEnvelopeV1>;
