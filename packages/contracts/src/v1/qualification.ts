import { z } from "zod";
import { EvaluationSharedCostAllocationResultV1, EvaluationSharedCostPoolRegistrationV1 } from "./evaluation.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Micros = z.string().regex(/^(0|[1-9][0-9]{0,39})$/);
const Probability = z.number().finite().min(0).max(1);
const Weight = z.number().finite().gt(0).max(1_000_000_000_000);

/** Exact one-sided sentinel bound input; valid only for independent unweighted PSU samples. */
export const ZeroEventSentinelPsuInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  claimSlotId: Id,
  assignmentDigest: Digest,
  manifestDigest: Digest,
  independentPsuEvidenceDigest: Digest,
  samplingDesign: z.literal("independent_unweighted_sentinel_psus"),
  familyClaimCount: z.number().int().min(1).max(100_000),
  alphaClaim: z.number().finite().gt(0).max(0.05),
  maximumEventRate: Probability,
  minimumRequiredPsuCount: z.number().int().min(2).max(100_000),
  psus: z.array(z.strictObject({ psuId: Id, eventObserved: z.boolean() })).min(1).max(100_000),
}).superRefine((value, ctx) => {
  if (value.alphaClaim > 0.05 / value.familyClaimCount) {
    ctx.addIssue({ code: "custom", path: ["alphaClaim"], message: "Sentinel alpha must respect the preregistered familywise allocation." });
  }
  if (new Set(value.psus.map((item) => item.psuId)).size !== value.psus.length) {
    ctx.addIssue({ code: "custom", path: ["psus"], message: "Each independent PSU must appear exactly once." });
  }
  if (value.psus.some((item, index) => index > 0 && value.psus[index - 1]!.psuId >= item.psuId)) {
    ctx.addIssue({ code: "custom", path: ["psus"], message: "Sentinel PSU records must use stable ascending identifiers." });
  }
});

export const ZeroEventSentinelPsuResultBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  method: z.literal("zero_event_exact_binomial_upper_float64_outward_v1"),
  studyId: z.uuid(),
  claimSlotId: Id,
  assignmentDigest: Digest,
  manifestDigest: Digest,
  inputDigest: Digest,
  independentPsuEvidenceDigest: Digest,
  samplingDesign: z.literal("independent_unweighted_sentinel_psus"),
  familyClaimCount: z.number().int().min(1).max(100_000),
  alphaClaim: z.number().finite().gt(0).max(0.05),
  maximumEventRate: Probability,
  minimumRequiredPsuCount: z.number().int().min(2).max(100_000),
  independentPsuCount: z.number().int().min(1).max(100_000),
  eventCount: z.literal(0),
  conservativeUpperBound: z.number().finite().gt(0).lt(1),
  decision: z.enum(["PASS", "INCONCLUSIVE"]),
  reasonCodes: z.array(z.enum(["SUPPORT_BELOW_REGISTERED_MINIMUM", "UPPER_BOUND_EXCEEDS_REGISTERED_LIMIT"])).max(2),
}).superRefine((value, ctx) => {
  const expectedReasons: typeof value.reasonCodes = [
    ...(value.independentPsuCount < value.minimumRequiredPsuCount ? ["SUPPORT_BELOW_REGISTERED_MINIMUM" as const] : []),
    ...(value.conservativeUpperBound > value.maximumEventRate ? ["UPPER_BOUND_EXCEEDS_REGISTERED_LIMIT" as const] : []),
  ];
  const expectedDecision = expectedReasons.length === 0 ? "PASS" : "INCONCLUSIVE";
  if (value.alphaClaim > 0.05 / value.familyClaimCount) {
    ctx.addIssue({ code: "custom", path: ["alphaClaim"], message: "Sentinel alpha must respect the registered familywise allocation." });
  }
  if (value.decision !== expectedDecision || expectedReasons.length !== value.reasonCodes.length
    || expectedReasons.some((reason) => !value.reasonCodes.includes(reason))) {
    ctx.addIssue({ code: "custom", path: ["decision"], message: "Sentinel decision must match its support and conservative bound." });
  }
});

export const ZeroEventSentinelPsuResultV1 = z.strictObject({
  ...ZeroEventSentinelPsuResultBodyV1.shape,
  digest: Digest,
});

/** Registered fallback for nonzero event counts; valid only for independent, unweighted PSU samples. */
export const NonzeroEventSentinelPsuInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  methodRevision: z.literal("hoeffding_nonzero_event_upper_v1"),
  studyId: z.uuid(),
  claimSlotId: Id,
  assignmentDigest: Digest,
  manifestDigest: Digest,
  independentPsuEvidenceDigest: Digest,
  samplingDesign: z.literal("independent_unweighted_sentinel_psus"),
  familyClaimCount: z.number().int().min(1).max(100_000),
  alphaClaim: z.number().finite().gt(0).max(0.05),
  maximumEventRate: Probability,
  minimumRequiredPsuCount: z.number().int().min(2).max(100_000),
  psus: z.array(z.strictObject({ psuId: Id, eventObserved: z.boolean() })).min(1).max(100_000),
}).superRefine((value, ctx) => {
  if (value.alphaClaim > 0.05 / value.familyClaimCount) {
    ctx.addIssue({ code: "custom", path: ["alphaClaim"], message: "Sentinel alpha must respect the preregistered familywise allocation." });
  }
  if (new Set(value.psus.map((item) => item.psuId)).size !== value.psus.length) {
    ctx.addIssue({ code: "custom", path: ["psus"], message: "Each independent PSU must appear exactly once." });
  }
  if (value.psus.some((item, index) => index > 0 && value.psus[index - 1]!.psuId >= item.psuId)) {
    ctx.addIssue({ code: "custom", path: ["psus"], message: "Sentinel PSU records must use stable ascending identifiers." });
  }
  if (!value.psus.some((item) => item.eventObserved)) {
    ctx.addIssue({ code: "custom", path: ["psus"], message: "Use the exact zero-event method when no events were observed." });
  }
});

export const NonzeroEventSentinelPsuResultBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  method: z.literal("hoeffding_nonzero_event_upper_v1"),
  studyId: z.uuid(),
  claimSlotId: Id,
  assignmentDigest: Digest,
  manifestDigest: Digest,
  inputDigest: Digest,
  independentPsuEvidenceDigest: Digest,
  samplingDesign: z.literal("independent_unweighted_sentinel_psus"),
  familyClaimCount: z.number().int().min(1).max(100_000),
  alphaClaim: z.number().finite().gt(0).max(0.05),
  maximumEventRate: Probability,
  minimumRequiredPsuCount: z.number().int().min(2).max(100_000),
  independentPsuCount: z.number().int().min(1).max(100_000),
  eventCount: z.number().int().min(1).max(100_000),
  conservativeUpperBound: Probability,
  decision: z.enum(["PASS", "INCONCLUSIVE"]),
  reasonCodes: z.array(z.enum(["SUPPORT_BELOW_REGISTERED_MINIMUM", "UPPER_BOUND_EXCEEDS_REGISTERED_LIMIT"])).max(2),
}).superRefine((value, ctx) => {
  const expectedReasons: typeof value.reasonCodes = [
    ...(value.independentPsuCount < value.minimumRequiredPsuCount ? ["SUPPORT_BELOW_REGISTERED_MINIMUM" as const] : []),
    ...(value.conservativeUpperBound > value.maximumEventRate ? ["UPPER_BOUND_EXCEEDS_REGISTERED_LIMIT" as const] : []),
  ];
  const expectedDecision = expectedReasons.length === 0 ? "PASS" : "INCONCLUSIVE";
  if (value.eventCount > value.independentPsuCount) {
    ctx.addIssue({ code: "custom", path: ["eventCount"], message: "Event count cannot exceed the independent PSU count." });
  }
  if (value.alphaClaim > 0.05 / value.familyClaimCount) {
    ctx.addIssue({ code: "custom", path: ["alphaClaim"], message: "Sentinel alpha must respect the registered familywise allocation." });
  }
  if (value.decision !== expectedDecision || expectedReasons.length !== value.reasonCodes.length
    || expectedReasons.some((reason) => !value.reasonCodes.includes(reason))) {
    ctx.addIssue({ code: "custom", path: ["decision"], message: "Sentinel decision must match its support and conservative bound." });
  }
});

export const NonzeroEventSentinelPsuResultV1 = z.strictObject({
  ...NonzeroEventSentinelPsuResultBodyV1.shape,
  digest: Digest,
});

const RegisteredGuardrailRequirementV1 = z.strictObject({
  gateId: Id,
  populationDigest: Digest,
  boundSide: z.enum(["lower", "upper"]),
  threshold: z.number().finite(),
  strict: z.boolean(),
  alpha: z.number().finite().gt(0).max(0.05),
  minimumIndependentUnitCount: z.number().int().min(1).max(1_000_000),
  boundMethodRevision: Id,
});

const RegisteredGuardrailFindingV1 = z.discriminatedUnion("status", [
  z.strictObject({
    gateId: Id,
    populationDigest: Digest,
    evidenceDigest: Digest,
    independentUnitCount: z.number().int().min(0).max(1_000_000),
    boundMethodRevision: Id,
    alpha: z.number().finite().gt(0).max(0.05),
    status: z.literal("measured"),
    lowerBound: z.number().finite(),
    upperBound: z.number().finite(),
  }).refine((value) => value.lowerBound <= value.upperBound, "Guardrail bounds must be ordered."),
  z.strictObject({
    gateId: Id,
    populationDigest: Digest,
    evidenceDigest: Digest,
    independentUnitCount: z.number().int().min(0).max(1_000_000),
    boundMethodRevision: Id,
    alpha: z.number().finite().gt(0).max(0.05),
    status: z.literal("unresolved"),
    reasonCode: z.enum(["SOURCE_INCOMPLETE", "METHOD_UNSUPPORTED", "SOURCE_NOT_INDEPENDENT", "CENSORED_FOLLOWUP"]),
  }),
]);

/** Frozen registered thresholds plus authenticated analysis summaries for service and harm gates. */
export const EvaluationRegisteredGuardrailInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  claimSlotId: Id,
  manifestDigest: Digest,
  registrationDigest: Digest,
  familyClaimCount: z.number().int().min(1).max(100_000),
  requirements: z.array(RegisteredGuardrailRequirementV1).min(1).max(256),
  findings: z.array(RegisteredGuardrailFindingV1).max(256),
}).superRefine((value, ctx) => {
  const ids = value.requirements.map((item) => item.gateId);
  if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) {
    ctx.addIssue({ code: "custom", path: ["requirements"], message: "Guardrail requirements must be unique and sorted by gate ID." });
  }
  const findingIds = value.findings.map((item) => item.gateId);
  if (new Set(findingIds).size !== findingIds.length || findingIds.some((id, index) => index > 0 && findingIds[index - 1]! >= id)) {
    ctx.addIssue({ code: "custom", path: ["findings"], message: "Guardrail findings must be unique and sorted by gate ID." });
  }
  for (const [index, requirement] of value.requirements.entries()) {
    if (requirement.alpha > 0.05 / value.familyClaimCount) {
      ctx.addIssue({ code: "custom", path: ["requirements", index, "alpha"], message: "Guardrail alpha must respect the registered claim-family allocation." });
    }
  }
  if (value.findings.some((finding) => !ids.includes(finding.gateId))) {
    ctx.addIssue({ code: "custom", path: ["findings"], message: "A guardrail finding must refer to a registered gate." });
  }
});

const EvaluationRegisteredGuardrailDecisionV1 = z.enum(["PASS", "FAIL", "INCONCLUSIVE"]);
export const EvaluationRegisteredGuardrailResultBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  claimSlotId: Id,
  manifestDigest: Digest,
  registrationDigest: Digest,
  inputDigest: Digest,
  familyClaimCount: z.number().int().min(1).max(100_000),
  findings: z.array(z.strictObject({
    gateId: Id,
    evidenceDigest: Digest.nullable(),
    independentUnitCount: z.number().int().min(0).max(1_000_000),
    lowerBound: z.number().finite().nullable(),
    upperBound: z.number().finite().nullable(),
    decision: EvaluationRegisteredGuardrailDecisionV1,
    reasonCode: z.enum(["LOW_SUPPORT", "EVIDENCE_UNRESOLVED", "BOUNDARY_NOT_ESTABLISHED"]).nullable(),
  })).min(1).max(256),
  decision: EvaluationRegisteredGuardrailDecisionV1,
});
export const EvaluationRegisteredGuardrailResultV1 = z.strictObject({
  ...EvaluationRegisteredGuardrailResultBodyV1.shape,
  digest: Digest,
});

export const EvaluationPairedBootstrapArmObservationV1 = z.strictObject({
  armId: Id,
  qualityLower: Probability,
  qualityUpper: Probability,
  gradeStatus: z.enum(["scored", "unresolved"]),
  servingCostLowerMicros: Micros,
  servingCostUpperMicros: Micros,
}).superRefine((value, ctx) => {
  if (Number(value.qualityLower) > Number(value.qualityUpper)) {
    ctx.addIssue({ code: "custom", path: ["qualityUpper"], message: "Quality bounds must be ordered." });
  }
  if (value.gradeStatus === "scored" && value.qualityLower !== value.qualityUpper) {
    ctx.addIssue({ code: "custom", path: ["qualityLower"], message: "Scored grades require exact quality values." });
  }
  if (value.gradeStatus === "unresolved" && (value.qualityLower !== 0 || value.qualityUpper !== 1)) {
    ctx.addIssue({ code: "custom", path: ["qualityLower"], message: "Unresolved grades retain the full adverse sensitivity range." });
  }
  try {
    if (BigInt(value.servingCostLowerMicros) > BigInt(value.servingCostUpperMicros)) {
      ctx.addIssue({ code: "custom", path: ["servingCostUpperMicros"], message: "Serving cost bounds must be ordered." });
    }
  } catch {
    ctx.addIssue({ code: "custom", path: ["servingCostUpperMicros"], message: "Serving cost bounds must be canonical integers." });
  }
});

export const EvaluationPairedBootstrapUnitV1 = z.strictObject({
  unitId: z.uuid(),
  taskKey: Digest,
  replicateOrdinal: z.number().int().min(1).max(1_000_000),
  psuId: Id,
  stratumId: Id,
  samplingWeight: Weight,
  arms: z.array(EvaluationPairedBootstrapArmObservationV1).length(2)
    .refine((items) => items[0]!.armId !== items[1]!.armId, "Each paired assignment has exactly two distinct arms."),
});

export const EvaluationPairedBootstrapStratumV1 = z.strictObject({
  stratumId: Id,
  targetShare: z.number().finite().gt(0).max(1),
  framePsuCount: z.number().int().min(2).max(1_000_000),
  minimumIndependentPsuCount: z.number().int().min(2).max(100_000),
});

export const EvaluationPairedBootstrapGateEvidenceV1 = z.strictObject({
  registration: EvaluationRegisteredGuardrailInputV1,
  result: EvaluationRegisteredGuardrailResultV1,
});

export const EvaluationPairedBootstrapInputBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  claimSlotId: Id,
  assignmentDigest: Digest,
  trialGridDigest: Digest,
  gradesDigest: Digest,
  costsDigest: Digest,
  manifestDigest: Digest,
  samplingDesign: z.enum(["uniform_psu_with_replacement_like", "unequal_probability", "fixed_synthetic_frame", "other"]),
  gradeSamplingDesign: z.enum(["full_frame_census", "two_phase_audit", "other"]),
  maximumSamplingFraction: z.number().finite().gt(0).max(0.05),
  candidateArmId: Id,
  controlArmId: Id,
  familyClaimCount: z.number().int().min(1).max(100_000),
  alphaClaim: z.number().finite().gt(0).max(0.05),
  drawCount: z.number().int().min(20_000).max(1_000_000),
  qualityThreshold: z.number().finite().min(-1).max(1),
  savingsThreshold: z.number().finite().min(-1).max(1).nullable(),
  serviceAndHarmEvidence: EvaluationPairedBootstrapGateEvidenceV1,
  powerAndCoverageEvidence: EvaluationPairedBootstrapGateEvidenceV1,
  independentGradeEvidence: EvaluationPairedBootstrapGateEvidenceV1,
  strata: z.array(EvaluationPairedBootstrapStratumV1).min(1).max(256),
  units: z.array(EvaluationPairedBootstrapUnitV1).min(2).max(100_000),
  registeredPools: z.array(EvaluationSharedCostPoolRegistrationV1).max(10_000),
  sharedPoolAllocations: z.array(EvaluationSharedCostAllocationResultV1).max(10_000).optional(),
});

export const EvaluationPairedBootstrapInputV1 = EvaluationPairedBootstrapInputBodyV1.superRefine((value, ctx) => {
  if (value.candidateArmId === value.controlArmId) ctx.addIssue({ code: "custom", path: ["controlArmId"], message: "Paired claim arms must be distinct." });
  if (value.alphaClaim > 0.05 / value.familyClaimCount) ctx.addIssue({ code: "custom", path: ["alphaClaim"], message: "Claim alpha must respect the registered familywise allocation." });
  if (value.drawCount < Math.max(20_000, Math.ceil(100 / value.alphaClaim))) {
    ctx.addIssue({ code: "custom", path: ["drawCount"], message: "Draw count must meet the preregistered minimum for the allocated alpha." });
  }
  if (value.strata.reduce((sum, item) => sum + item.targetShare, 0) < 0.999999999
    || value.strata.reduce((sum, item) => sum + item.targetShare, 0) > 1.000000001) {
    ctx.addIssue({ code: "custom", path: ["strata"], message: "Target stratum shares must sum to one." });
  }
  const strata = new Set<string>();
  for (const [index, item] of value.strata.entries()) {
    if (strata.has(item.stratumId)) ctx.addIssue({ code: "custom", path: ["strata", index, "stratumId"], message: "Stratum IDs must be unique." });
    strata.add(item.stratumId);
  }
  if (value.units.some((unit) => !strata.has(unit.stratumId))) {
    ctx.addIssue({ code: "custom", path: ["units"], message: "Every assigned unit must belong to a declared stratum." });
  }
  if (value.sharedPoolAllocations === undefined && value.registeredPools.length > 0) {
    ctx.addIssue({ code: "custom", path: ["registeredPools"], message: "Registered pools require corresponding allocation evidence." });
  }
  for (const key of ["serviceAndHarmEvidence", "powerAndCoverageEvidence", "independentGradeEvidence"] as const) {
    const guardrail = value[key];
    if (guardrail.registration.studyId !== value.studyId || guardrail.registration.claimSlotId !== value.claimSlotId
      || guardrail.registration.manifestDigest !== value.manifestDigest
      || guardrail.registration.familyClaimCount !== value.familyClaimCount
      || guardrail.result.studyId !== value.studyId || guardrail.result.claimSlotId !== value.claimSlotId
      || guardrail.result.manifestDigest !== value.manifestDigest
      || guardrail.result.familyClaimCount !== value.familyClaimCount
      || guardrail.result.registrationDigest !== guardrail.registration.registrationDigest) {
      ctx.addIssue({ code: "custom", path: [key], message: "Qualification gate evidence must bind the exact study, claim, manifest and family." });
    }
  }
});

const BoundPair = z.strictObject({ lower: z.number().finite(), upper: z.number().finite() })
  .refine((value) => value.lower <= value.upper, "Statistical bounds must be ordered.");
const BootstrapSummary = z.strictObject({
  validDraws: z.number().int().min(0).max(2_000_000),
  failedDraws: z.number().int().min(0).max(2_000_000),
  deltaQuality: BoundPair.nullable(),
  savings: BoundPair.nullable(),
});

export const EvaluationPairedBootstrapResultBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  method: z.literal("stratified_paired_psu_bootstrap_v1"),
  rngRevision: z.literal("hmac_sha256_rejection_v1"),
  quantileMethod: z.literal("inverse_empirical_cdf_v1"),
  studyId: z.uuid(),
  claimSlotId: Id,
  assignmentDigest: Digest,
  trialGridDigest: Digest,
  gradesDigest: Digest,
  costsDigest: Digest,
  manifestDigest: Digest,
  samplingDesign: z.enum(["uniform_psu_with_replacement_like", "unequal_probability", "fixed_synthetic_frame", "other"]),
  gradeSamplingDesign: z.enum(["full_frame_census", "two_phase_audit", "other"]),
  maximumSamplingFraction: z.number().finite().gt(0).max(0.05),
  inputDigest: Digest,
  sharedPoolEvidenceDigest: Digest,
  sharedPoolCount: z.number().int().min(0).max(10_000),
  seedCommitment: Digest,
  candidateArmId: Id,
  controlArmId: Id,
  alphaClaim: z.number().finite().gt(0).max(0.05),
  familyClaimCount: z.number().int().min(1).max(100_000),
  drawCount: z.number().int().min(20_000).max(1_000_000),
  qualityThreshold: z.number().finite().min(-1).max(1),
  savingsThreshold: z.number().finite().min(-1).max(1).nullable(),
  primary: BootstrapSummary,
  doubled: BootstrapSummary,
  pointEstimate: z.strictObject({ deltaQuality: z.number().finite().nullable(), savings: z.number().finite().nullable() }),
  support: z.array(z.strictObject({ stratumId: Id, framePsuCount: z.number().int().min(2).max(1_000_000), independentPsuCount: z.number().int().min(0).max(100_000), samplingFraction: z.number().finite().min(0).max(1), minimumRequired: z.number().int().min(2).max(100_000) })).max(256),
  serviceAndHarmGate: z.enum(["pass", "fail", "unresolved"]),
  serviceAndHarmEvidenceDigest: Digest,
  powerAndCoverageGate: z.enum(["pass", "fail", "unresolved"]),
  powerAndCoverageEvidenceDigest: Digest,
  independentGradeGate: z.enum(["pass", "fail", "unresolved"]),
  independentGradeEvidenceDigest: Digest,
  primaryDecision: z.enum(["PASS", "FAIL", "INCONCLUSIVE"]),
  doubledDecision: z.enum(["PASS", "FAIL", "INCONCLUSIVE"]),
  decision: z.enum(["PASS", "FAIL", "INCONCLUSIVE"]),
  decisionStability: z.enum(["stable", "unstable"]),
  reasonCodes: z.array(z.enum(["SAMPLING_DESIGN_UNSUPPORTED", "GRADE_DESIGN_UNSUPPORTED", "FINITE_POPULATION_FRACTION_TOO_LARGE", "INSUFFICIENT_PSU_SUPPORT", "ESTIMATOR_UNDEFINED", "FAILED_DRAWS", "ZERO_COST_DENOMINATOR", "SERVICE_OR_HARM_GATE_FAILED", "SERVICE_OR_HARM_GATE_UNRESOLVED", "POWER_OR_COVERAGE_FAILED", "POWER_OR_COVERAGE_UNRESOLVED", "INDEPENDENT_GRADES_FAILED", "INDEPENDENT_GRADES_UNRESOLVED", "BOUNDARY_NOT_ESTABLISHED", "DECISION_CHANGED_AT_DOUBLED_DRAWS", "COMPUTE_BUDGET_EXCEEDED"])).max(16),
});
export const EvaluationPairedBootstrapResultV1 = z.strictObject({
  ...EvaluationPairedBootstrapResultBodyV1.shape,
  digest: Digest,
});

export type EvaluationPairedBootstrapInput = z.infer<typeof EvaluationPairedBootstrapInputV1>;
export type EvaluationPairedBootstrapResult = z.infer<typeof EvaluationPairedBootstrapResultV1>;
export type ZeroEventSentinelPsuInput = z.infer<typeof ZeroEventSentinelPsuInputV1>;
export type ZeroEventSentinelPsuResult = z.infer<typeof ZeroEventSentinelPsuResultV1>;
export type NonzeroEventSentinelPsuInput = z.infer<typeof NonzeroEventSentinelPsuInputV1>;
export type NonzeroEventSentinelPsuResult = z.infer<typeof NonzeroEventSentinelPsuResultV1>;
export type EvaluationRegisteredGuardrailInput = z.infer<typeof EvaluationRegisteredGuardrailInputV1>;
export type EvaluationRegisteredGuardrailResult = z.infer<typeof EvaluationRegisteredGuardrailResultV1>;
