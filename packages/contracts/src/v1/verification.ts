import { z } from "zod";
import { EXECUTION_MAX_OUTPUT_BYTES_V1 } from "./execution.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const CanonicalDecimal = z.string().max(128).regex(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/)
  .refine((value) => value !== "-0", "Negative zero is not canonical.");
const IdSet = z.array(Id).max(256).refine((items) => new Set(items).size === items.length
  && items.every((item, index) => index === 0 || items[index - 1]! < item),
"IDs must be unique and in stable ASCII order.");
const ObligationSet = z.array(Id).min(1).max(256).refine((items) => new Set(items).size === items.length
  && items.every((item, index) => index === 0 || items[index - 1]! < item),
"Obligation IDs must be nonempty, unique and in stable ASCII order.");
/** Frozen executable check declaration; predicate semantics live in an approved versioned verifier registry. */
export const EvaluationGateDefinitionV1 = z.strictObject({
  gateId: Id,
  gateRevision: Id,
  obligationIds: ObligationSet,
  targetKind: z.enum(["artifact", "deliverable", "objective", "claim", "citation", "source_span", "calculation", "artifact_set"]),
  classification: z.enum(["mandatory", "diagnostic", "conditional"]),
  conditionalActivationPredicateDigest: Digest.nullable(),
  acceptancePredicate: z.strictObject({
    kind: z.enum(["exact_equality", "requirement_predicate", "coverage_set", "calculation_interval", "bounded_count", "source_span_linkage", "qualified_rubric"]),
    revision: Id,
    configDigest: Digest,
  }),
  eligibleVerifierIds: z.array(Id).min(1).max(64).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item),
  "Verifier IDs must be unique and in stable ASCII order."),
  independencePolicyRevision: Id.nullable(),
  requiredSourceScopeDigest: Digest,
  resourceLimits: z.strictObject({
    maxWallMs: z.number().int().min(1).max(2_147_483_647),
    maxInputBytes: z.number().int().min(1).max(2_097_152),
    maxOutputBytes: z.number().int().min(1).max(2_097_152),
    maxAttempts: z.number().int().min(1).max(2_147_483_647),
    maxCostMicrosUsd: z.string().regex(/^(0|[1-9][0-9]{0,39})$/),
  }),
  failureSemantics: z.strictObject({
    missingEvidence: z.literal("insufficient_evidence"),
    timeout: z.literal("insufficient_evidence"),
    malformedVerifierResult: z.literal("insufficient_evidence"),
  }),
}).superRefine((definition, ctx) => {
  if ((definition.classification === "conditional") !== (definition.conditionalActivationPredicateDigest !== null)) {
    ctx.addIssue({ code: "custom", path: ["conditionalActivationPredicateDigest"], message: "Conditional gates require a pinned activation predicate; other gates cannot carry one." });
  }
});

/** Immutable gate declarations that an operator may register for one rubric and policy revision. */
export const EvaluationGatePolicyBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  evaluationPolicyRevision: Id,
  rubricDigest: Digest,
  definitions: z.array(EvaluationGateDefinitionV1).min(1).max(256),
}).superRefine((policy, ctx) => {
  if (policy.definitions.some((definition, index) => index > 0
    && policy.definitions[index - 1]!.gateId >= definition.gateId)) {
    ctx.addIssue({ code: "custom", path: ["definitions"], message: "Gate definitions must be unique and ordered by gate ID." });
  }
  if (!policy.definitions.some((definition) => definition.classification === "mandatory" || definition.classification === "conditional")) {
    ctx.addIssue({ code: "custom", path: ["definitions"], message: "A registered gate policy must contain at least one required gate." });
  }
});

export const EvaluationGatePolicyRevisionV1 = EvaluationGatePolicyBodyV1.extend({ digest: Digest });

/** Digest-bound configs for deterministic N4-09 checks. Other predicate kinds require a qualified adapter. */
export const EvaluationPredicateConfigV1 = z.discriminatedUnion("kind", [
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("exact_equality"),
    predicateRevision: Id,
    canonicalizationRevision: Id,
    expectedValueDigest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("coverage_set"),
    predicateRevision: Id,
    requiredItemIds: ObligationSet,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("calculation_interval"),
    predicateRevision: Id,
    operation: z.enum(["sum", "difference"]),
    inputIds: ObligationSet,
    outputUnit: Id,
    lowerBound: CanonicalDecimal,
    upperBound: CanonicalDecimal,
    tolerance: CanonicalDecimal,
  }).superRefine((config, ctx) => {
    if (config.operation === "difference" && config.inputIds.length !== 2) {
      ctx.addIssue({ code: "custom", path: ["inputIds"], message: "Difference requires exactly two inputs." });
    }
    if (config.tolerance.startsWith("-")) {
      ctx.addIssue({ code: "custom", path: ["tolerance"], message: "Tolerance must be nonnegative." });
    }
    if (compareCanonicalDecimals(config.lowerBound, config.upperBound) > 0) {
      ctx.addIssue({ code: "custom", path: ["upperBound"], message: "Calculation interval bounds must be ordered." });
    }
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("bounded_count"),
    predicateRevision: Id,
    unit: z.enum(["utf8_bytes", "unicode_scalars"]),
    minimum: z.number().int().min(0).max(2_097_152),
    maximum: z.number().int().min(0).max(2_097_152),
  }).refine((config) => config.minimum <= config.maximum, "Count bounds must be ordered."),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("source_span_linkage"),
    predicateRevision: Id,
    candidateFormat: z.enum(["noitra.claims.v1", "noitra.extractive-answer.v1"]),
    requireEveryClaimLinked: z.literal(true),
  }),
]);

/** Output from a bounded parser or deterministic source reader, bound to exact target bytes and evidence refs. */
export const EvaluationPredicateObservationV1 = z.discriminatedUnion("kind", [
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("exact_equality"),
    completeness: z.enum(["complete", "incomplete"]),
    targetArtifactDigest: Digest,
    observedValue: z.unknown(),
    observedValueDigest: Digest,
    evidenceRefs: IdSet,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("coverage_set"),
    completeness: z.enum(["complete", "incomplete"]),
    targetArtifactDigest: Digest,
    observedItemIds: IdSet,
    evidenceRefs: IdSet,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("calculation_interval"),
    completeness: z.enum(["complete", "incomplete"]),
    targetArtifactDigest: Digest,
    inputs: z.array(z.strictObject({ inputId: Id, amount: CanonicalDecimal, unit: Id, evidenceRef: Id })).max(256)
      .refine((items) => new Set(items.map((item) => item.inputId)).size === items.length
        && items.every((item, index) => index === 0 || items[index - 1]!.inputId < item.inputId),
      "Calculation inputs must be unique and ordered by input ID."),
    evidenceRefs: IdSet,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("bounded_count"),
    completeness: z.enum(["complete", "incomplete"]),
    targetArtifactDigest: Digest,
    unit: z.enum(["utf8_bytes", "unicode_scalars"]),
    observedCount: z.number().int().min(0).max(2_097_152),
    evidenceRefs: IdSet,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("source_span_linkage"),
    completeness: z.enum(["complete", "incomplete"]),
    targetArtifactDigest: Digest,
    linkage: z.strictObject({
      status: z.literal("evaluated"),
      schemaVersion: z.literal(1),
      interpretation: z.literal("exact_source_span_linkage_only"),
      candidateFormat: z.enum(["noitra.claims.v1", "noitra.extractive-answer.v1"]),
      candidateDigest: Digest,
      overall: z.enum(["all_linked", "unlinked_evidence"]),
      claims: z.array(z.strictObject({
        claimId: Id,
        links: z.array(z.strictObject({
          fragmentId: Id,
          sourceVersionId: Id.nullable(),
          representationId: Id.nullable(),
          representationDigest: Digest.nullable(),
          fragmentDigest: Digest.nullable(),
          sourceStartByte: z.number().int().min(0).max(2_147_483_647).nullable(),
          sourceEndByte: z.number().int().min(1).max(2_147_483_647).nullable(),
          startByte: z.number().int().min(0).max(2_147_483_647),
          endByte: z.number().int().min(1).max(2_147_483_647),
          verdict: z.enum(["exact_match", "fragment_missing", "fragment_digest_mismatch", "span_invalid", "quote_mismatch"]),
        })).min(1).max(16),
      })).min(1).max(128),
      digest: Digest,
    }),
    evidenceRefs: IdSet,
  }),
]);

/** A gate projection loaded from the frozen rubric and current trusted applicability state. */
export const EvaluationGateRequirementV1 = z.strictObject({
  gateId: Id,
  gateRevision: Id,
  obligationIds: ObligationSet,
  targetArtifactDigest: Digest,
  verifierRevision: Id,
  independencePolicyRevision: Id.nullable(),
  mandatory: z.boolean(),
  applicability: z.enum(["applicable", "proven_not_applicable", "unresolved"]),
  applicabilityEvidenceDigest: Digest.nullable(),
}).superRefine((gate, ctx) => {
  if ((gate.applicability === "proven_not_applicable") !== (gate.applicabilityEvidenceDigest !== null)) {
    ctx.addIssue({ code: "custom", path: ["applicabilityEvidenceDigest"], message: "Not-applicable gates require bound applicability evidence; other states cannot carry it." });
  }
});

export const EvaluationDeterministicCheckInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  gate: EvaluationGateRequirementV1,
  definition: EvaluationGateDefinitionV1,
  predicateConfig: EvaluationPredicateConfigV1,
  observation: EvaluationPredicateObservationV1,
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  subjectManifestDigest: Digest,
  intakeDigest: Digest,
  rubricDigest: Digest,
  scopeDigest: Digest,
  verifierId: Id,
  verifierRevision: Id,
  activation: z.strictObject({
    predicateDigest: Digest,
    evidenceDigest: Digest,
    verdict: z.enum(["applicable", "proven_not_applicable", "unresolved"]),
  }).nullable(),
}).superRefine((input, ctx) => {
  if (input.definition.classification === "conditional") {
    const applicabilityEvidenceMatches = input.activation !== null && (input.gate.applicability === "proven_not_applicable"
      ? input.activation.evidenceDigest === input.gate.applicabilityEvidenceDigest
      : input.gate.applicabilityEvidenceDigest === null);
    if (input.activation === null
      || input.activation.predicateDigest !== input.definition.conditionalActivationPredicateDigest
      || !applicabilityEvidenceMatches
      || input.activation.verdict !== input.gate.applicability) {
      ctx.addIssue({ code: "custom", path: ["activation"], message: "Conditional gates require an exact, matching activation observation." });
    }
  } else if (input.activation !== null) {
    ctx.addIssue({ code: "custom", path: ["activation"], message: "Unconditional gates cannot carry activation evidence." });
  }
});

/** Receipt for one exact target and verifier revision. A digest is integrity evidence, not source authentication. */
export const EvaluationGateReceiptBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  gateId: Id,
  gateRevision: Id,
  obligationIds: ObligationSet,
  targetArtifactDigest: Digest,
  subjectManifestDigest: Digest,
  intakeDigest: Digest,
  rubricDigest: Digest,
  scopeDigest: Digest,
  verifierRevision: Id,
  independencePolicyRevision: Id.nullable(),
  evidenceRefs: z.array(Id).min(1).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item),
  "Evidence references must be unique and in stable ASCII order."),
  verdict: z.enum(["pass", "fail", "insufficient_evidence"]),
  reasonCodes: IdSet,
}).superRefine((receipt, ctx) => {
  if (receipt.verdict !== "pass" && receipt.reasonCodes.length === 0) {
    ctx.addIssue({ code: "custom", path: ["reasonCodes"], message: "Fail and insufficient-evidence receipts require at least one reason code." });
  }
});

export const EvaluationGateReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  body: EvaluationGateReceiptBodyV1,
  digest: Digest,
});

export const EvaluationGateAssessmentInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  candidateManifestDigest: Digest,
  subjectManifestDigest: Digest,
  intakeDigest: Digest,
  rubricDigest: Digest,
  scopeDigest: Digest,
  evaluationPolicyRevision: Id,
  gates: z.array(EvaluationGateRequirementV1).min(1).max(256),
  receipts: z.array(EvaluationGateReceiptV1).max(256),
}).superRefine((input, ctx) => {
  if (input.gates.some((gate, index) => index > 0 && input.gates[index - 1]!.gateId >= gate.gateId)) {
    ctx.addIssue({ code: "custom", path: ["gates"], message: "Gate requirements must be unique and ordered by gate ID." });
  }
  if (input.receipts.some((receipt, index) => index > 0 && input.receipts[index - 1]!.body.gateId >= receipt.body.gateId)) {
    ctx.addIssue({ code: "custom", path: ["receipts"], message: "Gate receipts must be unique and ordered by gate ID." });
  }
  if (!input.gates.some((gate) => gate.mandatory)) {
    ctx.addIssue({ code: "custom", path: ["gates"], message: "At least one mandatory gate is required for a structural assessment." });
  }
});

export const EvaluationGateAssessmentResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  inputDigest: Digest,
  evaluationPolicyRevision: Id,
  interpretation: z.literal("receipt_binding_only"),
  overall: z.enum(["all_pass", "failed", "incomplete"]),
  gateResults: z.array(z.strictObject({
    gateId: Id,
    mandatory: z.boolean(),
    verdict: z.enum(["pass", "fail", "insufficient_evidence", "not_applicable"]),
    receiptDigest: Digest.nullable(),
    applicabilityEvidenceDigest: Digest.nullable(),
    reasonCodes: IdSet,
  })).min(1).max(256),
  reasons: IdSet,
  digest: Digest,
});

export const EvaluationCandidateHandoffResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("ready_for_evaluation"),
    interpretation: z.literal("candidate_integrity_only"),
    runId: z.uuid(),
    laneId: z.uuid(),
    attemptId: z.uuid(),
    providerId: z.uuid(),
    modelIdentityId: z.uuid(),
    deploymentRevisionId: z.uuid(),
    adapterRevision: Id,
    endpointConfigDigest: Digest,
    requestedModelId: z.string().min(1).max(512),
    observedModels: z.array(z.string().min(1).max(512)).max(2).refine((items) => new Set(items).size === items.length),
    finish: z.literal("complete"),
    candidateManifestDigest: Digest,
    requestProofDigest: Digest,
    contentSha256: Digest,
    byteLength: z.number().int().min(1).max(EXECUTION_MAX_OUTPUT_BYTES_V1),
    declaredMediaType: z.enum(["text/plain", "application/json"]),
    schemaValidation: z.strictObject({
      schemaDigest: Digest,
      validatorRevision: Id,
      validatedContentSha256: Digest,
      verdict: z.literal("pass"),
    }).nullable(),
    settlement: z.enum(["unstarted", "reserved", "estimated", "pending", "settled", "adjusted"]),
    digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("unavailable"),
    reason: z.enum([
      "INPUT_INVALID", "RUN_MISMATCH", "LANE_MISMATCH", "ATTEMPT_MISMATCH",
      "ATTEMPT_NOT_FINISHED", "CONTENT_NOT_CANDIDATE", "ARTIFACT_INTEGRITY_INVALID",
    ]),
  }),
]);

export const EvaluationCandidateAssessmentInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  candidateHandoff: EvaluationCandidateHandoffResultV1,
  gateAssessmentInput: EvaluationGateAssessmentInputV1,
});

export const EvaluationCandidateAssessmentResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("assessed"),
    interpretation: z.literal("candidate_integrity_and_receipt_binding_only"),
    candidateHandoffDigest: Digest,
    candidateManifestDigest: Digest,
    requestProofDigest: Digest,
    assessment: EvaluationGateAssessmentResultV1,
    digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("unavailable"),
    reason: z.enum(["CANDIDATE_UNAVAILABLE", "CANDIDATE_HANDOFF_INVALID", "ASSESSMENT_INPUT_INVALID", "SUBJECT_MISMATCH", "GATE_ASSESSMENT_INVALID"]),
  }),
]);

/** A specific, artifact-bound finding for the N4-10 repair selector; it is guidance, never executable input. */
export const EvaluationDefectV1 = z.strictObject({
  defectId: Id,
  targetArtifactDigest: Digest,
  targetNodeId: Id.optional(),
  objectiveId: Id,
  deliverableId: Id.optional(),
  gateId: Id,
  claimIds: IdSet,
  severity: z.enum(["critical", "major", "minor"]),
  kind: z.enum(["omission", "format", "calculation", "unsupported_claim", "conflict", "authority", "integrity", "insufficient_proof"]),
  evidenceRefs: IdSet,
  reasonCode: Id,
  repairClass: z.enum(["local_transform", "targeted_recompute", "evidence_required", "policy_blocked", "unrepairable"]),
});

export const EvaluationBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intakeDigest: Digest,
  subjectManifestDigest: Digest,
  scopeDigest: Digest,
  rubricDigest: Digest,
  evaluationPolicyRevision: Id,
  receiptDigests: z.array(Digest).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item),
  "Receipt digests must be unique and in stable ASCII order."),
  unresolvedGateIds: IdSet,
  defects: z.array(EvaluationDefectV1).max(256).refine((items) => new Set(items.map((item) => item.defectId)).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]!.defectId < item.defectId),
  "Defects must be unique and ordered by defect ID."),
  eligibleDeliverableIds: IdSet,
  omittedDeliverableIds: IdSet,
  recommendation: z.enum(["eligible", "eligible_partial", "repair_candidate", "withhold", "policy_blocked"]),
}).superRefine((report, ctx) => {
  const eligible = new Set(report.eligibleDeliverableIds);
  if (report.omittedDeliverableIds.some((id) => eligible.has(id))) {
    ctx.addIssue({ code: "custom", path: ["omittedDeliverableIds"], message: "A deliverable cannot be both eligible and omitted." });
  }
  if (report.recommendation === "eligible"
    && (report.unresolvedGateIds.length > 0 || report.omittedDeliverableIds.length > 0 || report.eligibleDeliverableIds.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["recommendation"], message: "Eligible requires at least one eligible deliverable and no unresolved gates or omissions." });
  }
  if (report.recommendation === "eligible_partial"
    && (report.eligibleDeliverableIds.length === 0 || report.omittedDeliverableIds.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["recommendation"], message: "Eligible partial requires a nonempty eligible subset and disclosed omissions." });
  }
  if (report.recommendation === "repair_candidate"
    && !report.defects.some((defect) => defect.repairClass === "local_transform" || defect.repairClass === "targeted_recompute")) {
    ctx.addIssue({ code: "custom", path: ["recommendation"], message: "Repair candidate requires at least one specifically mapped, remediable defect." });
  }
});

export const EvaluationReportV1 = z.strictObject({
  schemaVersion: z.literal(1),
  body: EvaluationBodyV1,
  digest: Digest,
});

/** Per-deliverable gate disposition, kept separate from the user-facing release report. */
export const EvaluationDeliverableDispositionV1 = z.strictObject({
  deliverableId: Id,
  status: z.enum(["eligible", "withheld"]),
  applicableGateIds: IdSet,
  blockingGateIds: IdSet,
  reasonCodes: IdSet,
}).superRefine((disposition, ctx) => {
  const applicable = new Set(disposition.applicableGateIds);
  if (disposition.blockingGateIds.some((gateId) => !applicable.has(gateId))) {
    ctx.addIssue({ code: "custom", path: ["blockingGateIds"], message: "Blocking gates must be applicable to this deliverable." });
  }
  if (disposition.status === "eligible" && (disposition.blockingGateIds.length > 0 || disposition.reasonCodes.length > 0)) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "Eligible deliverables cannot carry blockers or withholding reasons." });
  }
  if (disposition.status === "withheld" && disposition.reasonCodes.length === 0) {
    ctx.addIssue({ code: "custom", path: ["reasonCodes"], message: "Withheld deliverables require an explicit reason." });
  }
});

export const EvaluationDeliverableDispositionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  interpretation: z.literal("plan_gate_receipt_join_only"),
  planDigest: Digest,
  assessmentDigest: Digest,
  deliverables: z.array(EvaluationDeliverableDispositionV1).min(1).max(128)
    .refine((items) => items.every((item, index) => index === 0 || items[index - 1]!.deliverableId < item.deliverableId),
      "Deliverable dispositions must be unique and ordered by deliverable ID."),
});

export const EvaluationDeliverableDispositionManifestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  body: EvaluationDeliverableDispositionBodyV1,
  digest: Digest,
});

export type EvaluationGateRequirement = z.infer<typeof EvaluationGateRequirementV1>;
export type EvaluationGateDefinition = z.infer<typeof EvaluationGateDefinitionV1>;
export type EvaluationGatePolicyBody = z.infer<typeof EvaluationGatePolicyBodyV1>;
export type EvaluationGatePolicyRevision = z.infer<typeof EvaluationGatePolicyRevisionV1>;
export type EvaluationPredicateConfig = z.infer<typeof EvaluationPredicateConfigV1>;
export type EvaluationPredicateObservation = z.infer<typeof EvaluationPredicateObservationV1>;
export type EvaluationDeterministicCheckInput = z.infer<typeof EvaluationDeterministicCheckInputV1>;
export type EvaluationGateReceiptBody = z.infer<typeof EvaluationGateReceiptBodyV1>;
export type EvaluationGateReceipt = z.infer<typeof EvaluationGateReceiptV1>;
export type EvaluationGateAssessmentInput = z.infer<typeof EvaluationGateAssessmentInputV1>;
export type EvaluationGateAssessmentResult = z.infer<typeof EvaluationGateAssessmentResultV1>;
export type EvaluationCandidateHandoffResult = z.infer<typeof EvaluationCandidateHandoffResultV1>;
export type EvaluationCandidateAssessmentResult = z.infer<typeof EvaluationCandidateAssessmentResultV1>;
export type EvaluationDefect = z.infer<typeof EvaluationDefectV1>;
export type EvaluationBody = z.infer<typeof EvaluationBodyV1>;
export type EvaluationReport = z.infer<typeof EvaluationReportV1>;
export type EvaluationDeliverableDisposition = z.infer<typeof EvaluationDeliverableDispositionV1>;
export type EvaluationDeliverableDispositionBody = z.infer<typeof EvaluationDeliverableDispositionBodyV1>;
export type EvaluationDeliverableDispositionManifest = z.infer<typeof EvaluationDeliverableDispositionManifestV1>;

function compareCanonicalDecimals(left: string, right: string): number {
  const toParts = (value: string) => {
    const negative = value.startsWith("-");
    const unsigned = negative ? value.slice(1) : value;
    const [whole, fraction = ""] = unsigned.split(".");
    return { coefficient: BigInt(`${whole}${fraction}`) * (negative ? -1n : 1n), scale: fraction.length };
  };
  const a = toParts(left);
  const b = toParts(right);
  const scale = Math.max(a.scale, b.scale);
  const aAligned = a.coefficient * 10n ** BigInt(scale - a.scale);
  const bAligned = b.coefficient * 10n ** BigInt(scale - b.scale);
  return aAligned < bAligned ? -1 : aAligned > bAligned ? 1 : 0;
}
