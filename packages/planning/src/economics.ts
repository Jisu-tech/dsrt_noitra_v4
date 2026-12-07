import { digestJson } from "@noitra/admission";
import { PlanCandidateV1, PlanNodeKindV1, type PlanCandidateV1 as PlanCandidate } from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const MicrosUsd = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const UtilityPpm = z.number().int().min(-1_000_000).max(1_000_000);
const NonNegative = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Every component is a conservative incremental upper bound in USD micros.
 * Null means unknown and excludes the action; it is never interpreted as zero.
 */
export const IncrementalCostV1 = z.strictObject({
  inferenceMicrosUsd: MicrosUsd.nullable(),
  verificationMicrosUsd: MicrosUsd.nullable(),
  toolsMicrosUsd: MicrosUsd.nullable(),
  retrievalMicrosUsd: MicrosUsd.nullable(),
  repairMicrosUsd: MicrosUsd.nullable(),
  storageEgressMicrosUsd: MicrosUsd.nullable(),
  evaluationMicrosUsd: MicrosUsd.nullable(),
  platformAllocationMicrosUsd: MicrosUsd.nullable(),
});

const UtilityEvidenceBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  actionRevision: Id,
  routeRevision: Id,
  planDigest: Digest,
  planNodeId: Id,
  taskStratumDigest: Digest,
  policyRevision: Id,
  evaluatorRevision: Id,
  recipeRevision: Id,
  verifierRevision: Id,
  studyDigest: Digest,
  sampleCount: z.number().int().min(1).max(100_000_000),
  confidencePpm: z.number().int().min(1).max(999_999),
  lowerBoundUtilityGainPpm: UtilityPpm,
  upperBoundUtilityGainPpm: UtilityPpm,
  evaluatedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  revocationEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).refine((value) => value.lowerBoundUtilityGainPpm <= value.upperBoundUtilityGainPpm
  && Date.parse(value.evaluatedAtUtc) < Date.parse(value.validUntilUtc), "Invalid utility evidence interval.");

export const CalibratedUtilityEvidenceV1 = z.strictObject({
  ...UtilityEvidenceBodyV1.shape,
  digest: Digest,
}).refine((value) => value.lowerBoundUtilityGainPpm <= value.upperBoundUtilityGainPpm
  && Date.parse(value.evaluatedAtUtc) < Date.parse(value.validUntilUtc), "Invalid utility evidence interval.");

export type CalibratedUtilityEvidence = z.infer<typeof CalibratedUtilityEvidenceV1>;

export function sealCalibratedUtilityEvidenceV1(value: unknown): CalibratedUtilityEvidence | null {
  const parsed = UtilityEvidenceBodyV1.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

const ContinuationActionV1 = z.strictObject({
  actionId: Id,
  actionRevision: Id,
  routeRevision: Id,
  planNodeId: Id,
  kind: PlanNodeKindV1,
  routePublished: z.boolean(),
  routeNotRevoked: z.boolean(),
  permissionAllowed: z.boolean(),
  privacyAllowed: z.boolean(),
  riskGatesSatisfied: z.boolean(),
  mandatoryVerifierAvailable: z.boolean(),
  nodeAttemptNumber: z.number().int().min(1).max(100),
  dispatchAttempts: z.number().int().min(0).max(100),
  reservedOutputTokens: z.number().int().min(0).max(2_147_483_647),
  reservedMaterializedBytes: z.number().int().min(0).max(2_147_483_647),
  p95LatencyMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  costUpperBound: IncrementalCostV1,
  utilityEvidence: CalibratedUtilityEvidenceV1,
});

const ContinuationPolicyV1 = z.strictObject({
  revision: Id,
  minimumSampleCount: z.number().int().min(1).max(100_000_000),
  minimumConfidencePpm: z.number().int().min(1).max(999_999),
  maxActionsPerRun: z.number().int().min(1).max(100),
  maxDispatchAttempts: z.number().int().min(0).max(100),
});

export const ContinuationDecisionInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  plan: PlanCandidateV1,
  policy: ContinuationPolicyV1,
  policyRevision: Id,
  taskStratumDigest: Digest,
  evaluatedAtUtc: z.iso.datetime(),
  currentRevocationEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  runTerminal: z.boolean(),
  clarificationRequired: z.boolean(),
  permissionAndRiskGatesPass: z.boolean(),
  mandatoryChecksPass: z.boolean(),
  remainingWallMs: NonNegative,
  actionsTaken: z.number().int().min(0).max(100),
  dispatchAttemptsUsed: z.number().int().min(0).max(100),
  tenantCapMicrosUsd: MicrosUsd,
  requestedCapMicrosUsd: MicrosUsd,
  policyCapMicrosUsd: MicrosUsd,
  modeCapMicrosUsd: MicrosUsd,
  payerAvailableMicrosUsd: MicrosUsd,
  settledMicrosUsd: MicrosUsd,
  heldMicrosUsd: MicrosUsd,
  actions: z.array(ContinuationActionV1).max(64).refine((items) => new Set(items.map((item) => item.actionId)).size === items.length),
});

export type ContinuationDecisionInput = z.infer<typeof ContinuationDecisionInputV1>;
export const ContinuationRejectionCodeV1 = z.enum([
  "ACTION_LIMIT_REACHED", "DISPATCH_LIMIT_REACHED", "ACTION_NOT_IN_PLAN", "HANDLER_UNAVAILABLE", "NODE_RESOURCE_LIMIT",
  "COST_UNKNOWN", "EXPOSURE_LIMIT", "LATENCY_LIMIT",
  "ROUTE_UNAVAILABLE", "PERMISSION_DENIED", "PRIVACY_DENIED", "RISK_GATE_FAILED", "VERIFIER_UNAVAILABLE",
  "CALIBRATION_STALE", "CALIBRATION_REVOKED", "CALIBRATION_MISMATCH", "INSUFFICIENT_SAMPLE",
  "CONFIDENCE_UNQUALIFIED", "NO_POSITIVE_GAIN",
]);
export const ContinuationDecisionReasonV1 = z.enum([
  "PLAN_INTEGRITY_FAILED", "POLICY_REVISION_MISMATCH", "RUN_TERMINAL", "CLARIFICATION_REQUIRED", "PERMISSION_OR_RISK_GATE_FAILED",
  "MANDATORY_CHECKS_PENDING", "DEADLINE_EXPIRED", "ACTION_LIMIT_REACHED", "DISPATCH_LIMIT_REACHED",
  "NO_POSITIVE_SUPPORTED_GAIN", "NO_FEASIBLE_CONTINUATION", "POSITIVE_CALIBRATED_GAIN_PER_DOLLAR",
]);
export type ContinuationRejectionCode = z.infer<typeof ContinuationRejectionCodeV1>;

export type ContinuationDecision = {
  schemaVersion: 1;
  planDigest: string;
  inputDigest: string;
  policyRevision: string;
  taskStratumDigest: string;
  evaluatedAtUtc: string;
  status: "selected" | "stop" | "blocked" | "clarify";
  reasonCode: z.infer<typeof ContinuationDecisionReasonV1>;
  selectedActionId?: string | undefined;
  selectedActionRevision?: string | undefined;
  selectedRouteRevision?: string | undefined;
  selectedPlanNodeId?: string | undefined;
  incrementalCostUpperBoundMicrosUsd?: string | undefined;
  lowerBoundUtilityGainPpm?: number | undefined;
  rejectedActions: Array<{ actionId: string; codes: ContinuationRejectionCode[] }>;
  digest: string;
};

type Candidate = z.infer<typeof ContinuationActionV1>;

/** Keep the economic selector aligned with the worker's actually registered node handlers. */
function hasServingHandler(node: PlanCandidate["body"]["nodes"][number]): boolean {
  if (node.kind === "generate") return true;
  if (node.kind !== "assemble" || node.localOperation === undefined) return false;
  return node.localOperation.id === "json.object_merge.v1" || node.localOperation.id === "text.concat.v1";
}

function compareRatio(left: { gain: number; cost: bigint }, right: { gain: number; cost: bigint }): number {
  if (left.cost === 0n || right.cost === 0n) {
    if (left.cost === 0n && right.cost === 0n) return 0;
    return left.cost === 0n ? 1 : -1;
  }
  const a = BigInt(left.gain) * right.cost;
  const b = BigInt(right.gain) * left.cost;
  return a > b ? 1 : a < b ? -1 : 0;
}

function totalCost(action: Candidate): bigint | null {
  const values = Object.values(action.costUpperBound);
  if (values.some((value) => value === null)) return null;
  return values.reduce((sum, value) => sum + BigInt(value!), 0n);
}

function maxCap(input: ContinuationDecisionInput): bigint {
  return [input.tenantCapMicrosUsd, input.requestedCapMicrosUsd, input.policyCapMicrosUsd,
    input.modeCapMicrosUsd, input.payerAvailableMicrosUsd].map(BigInt).reduce((min, value) => value < min ? value : min);
}

function validPlan(candidate: PlanCandidate): boolean {
  if (digestJson(candidate.body) !== candidate.digest) return false;
  let bytes = 0n;
  let tokens = 0n;
  let dispatches = 0n;
  let wallMs = 0n;
  for (const node of candidate.body.nodes) {
    const attempts = BigInt(node.limits.maxAttempts);
    bytes += BigInt(node.limits.maxMaterializedBytes) * attempts;
    tokens += BigInt(node.limits.maxOutputTokens) * attempts;
    dispatches += BigInt(node.limits.maxDispatches) * attempts;
    wallMs += BigInt(node.limits.maxWallMs) * attempts;
  }
  const max = 2_147_483_647n;
  return bytes <= max && tokens <= max && dispatches <= max && wallMs <= max
    && BigInt(candidate.resourceUpperBound.maxMaterializedBytes) === bytes
    && BigInt(candidate.resourceUpperBound.maxOutputTokens) === tokens
    && BigInt(candidate.resourceUpperBound.maxDispatchAttempts) === dispatches
    && BigInt(candidate.resourceUpperBound.maxWallMs) === wallMs;
}

function digestDecision(value: Omit<ContinuationDecision, "digest">): ContinuationDecision {
  return { ...value, digest: digestJson(value) };
}

/**
 * Select one optional continuation using calibrated lower-bound utility per fully loaded,
 * conservatively reserved dollar. Caller must load policy, caps, route state and sealed utility
 * evidence from authorized services; this pure function validates their pins and applies policy.
 */
export function chooseContinuationV1(inputValue: unknown): ContinuationDecision | null {
  const parsed = ContinuationDecisionInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const input = parsed.data;
  const base = {
    schemaVersion: 1 as const,
    planDigest: input.plan.digest,
    inputDigest: digestJson(input),
    policyRevision: input.policy.revision,
    taskStratumDigest: input.taskStratumDigest,
    evaluatedAtUtc: input.evaluatedAtUtc,
    rejectedActions: [] as Array<{ actionId: string; codes: ContinuationRejectionCode[] }>,
  };
  const finish = (status: ContinuationDecision["status"], reasonCode: z.infer<typeof ContinuationDecisionReasonV1>, chosen?: Candidate, cost?: bigint): ContinuationDecision => {
    if (chosen && cost !== undefined) return digestDecision({ ...base, status, reasonCode,
      selectedActionId: chosen.actionId, selectedActionRevision: chosen.actionRevision,
      selectedRouteRevision: chosen.routeRevision, selectedPlanNodeId: chosen.planNodeId,
      incrementalCostUpperBoundMicrosUsd: cost.toString(),
      lowerBoundUtilityGainPpm: chosen.utilityEvidence.lowerBoundUtilityGainPpm });
    return digestDecision({ ...base, status, reasonCode });
  };
  if (!validPlan(input.plan)) return finish("blocked", "PLAN_INTEGRITY_FAILED");
  if (input.plan.body.policyRevision !== input.policyRevision) return finish("blocked", "POLICY_REVISION_MISMATCH");
  if (input.policy.revision !== input.policyRevision) return finish("blocked", "POLICY_REVISION_MISMATCH");
  if (input.runTerminal) return finish("stop", "RUN_TERMINAL");
  if (input.clarificationRequired) return finish("clarify", "CLARIFICATION_REQUIRED");
  if (!input.permissionAndRiskGatesPass) return finish("blocked", "PERMISSION_OR_RISK_GATE_FAILED");
  if (!input.mandatoryChecksPass) return finish("blocked", "MANDATORY_CHECKS_PENDING");
  if (input.remainingWallMs < 1) return finish("stop", "DEADLINE_EXPIRED");
  if (input.actionsTaken >= input.policy.maxActionsPerRun) return finish("stop", "ACTION_LIMIT_REACHED");

  const rejected: Array<{ actionId: string; codes: ContinuationRejectionCode[] }> = [];
  const feasible: Array<{ action: Candidate; cost: bigint; gain: number }> = [];
  const cap = maxCap(input);
  const currentExposure = BigInt(input.settledMicrosUsd) + BigInt(input.heldMicrosUsd);
  for (const action of input.actions) {
    const codes: ContinuationRejectionCode[] = [];
    const node = input.plan.body.nodes.find((candidate) => candidate.id === action.planNodeId);
    if (!node || node.kind !== action.kind || action.utilityEvidence.planDigest !== input.plan.digest
      || action.utilityEvidence.planNodeId !== action.planNodeId) codes.push("ACTION_NOT_IN_PLAN");
    else if (!hasServingHandler(node)) codes.push("HANDLER_UNAVAILABLE");
    else if (action.nodeAttemptNumber > node.limits.maxAttempts || action.dispatchAttempts > node.limits.maxDispatches
      || action.p95LatencyMs > node.limits.maxWallMs || action.reservedOutputTokens > node.limits.maxOutputTokens
      || action.reservedMaterializedBytes > node.limits.maxMaterializedBytes) codes.push("NODE_RESOURCE_LIMIT");
    const cost = totalCost(action);
    if (cost === null) codes.push("COST_UNKNOWN");
    else if (currentExposure + cost > cap) codes.push("EXPOSURE_LIMIT");
    if (action.p95LatencyMs > input.remainingWallMs) codes.push("LATENCY_LIMIT");
    if (!action.routePublished || !action.routeNotRevoked) codes.push("ROUTE_UNAVAILABLE");
    if (!action.permissionAllowed) codes.push("PERMISSION_DENIED");
    if (!action.privacyAllowed) codes.push("PRIVACY_DENIED");
    if (!action.riskGatesSatisfied) codes.push("RISK_GATE_FAILED");
    if (!action.mandatoryVerifierAvailable) codes.push("VERIFIER_UNAVAILABLE");
    const evidence = action.utilityEvidence;
    const { digest, ...evidenceBody } = evidence;
    if (digestJson(evidenceBody) !== digest || evidence.taskStratumDigest !== input.taskStratumDigest
      || evidence.actionRevision !== action.actionRevision || evidence.routeRevision !== action.routeRevision
      || evidence.planDigest !== input.plan.digest || evidence.planNodeId !== action.planNodeId
      || evidence.recipeRevision !== input.plan.body.recipeRevision || evidence.policyRevision !== input.policyRevision) codes.push("CALIBRATION_MISMATCH");
    else if (Date.parse(input.evaluatedAtUtc) < Date.parse(evidence.evaluatedAtUtc)
      || Date.parse(input.evaluatedAtUtc) >= Date.parse(evidence.validUntilUtc)) codes.push("CALIBRATION_STALE");
    else if (evidence.revocationEpoch !== input.currentRevocationEpoch) codes.push("CALIBRATION_REVOKED");
    else if (evidence.sampleCount < input.policy.minimumSampleCount) codes.push("INSUFFICIENT_SAMPLE");
    else if (evidence.confidencePpm < input.policy.minimumConfidencePpm) codes.push("CONFIDENCE_UNQUALIFIED");
    else if (evidence.lowerBoundUtilityGainPpm <= 0) codes.push("NO_POSITIVE_GAIN");
    if (input.dispatchAttemptsUsed + action.dispatchAttempts > input.policy.maxDispatchAttempts) codes.push("DISPATCH_LIMIT_REACHED");
    if (codes.length) rejected.push({ actionId: action.actionId, codes: [...new Set(codes)].sort() });
    else feasible.push({ action, cost: cost!, gain: evidence.lowerBoundUtilityGainPpm });
  }
  base.rejectedActions.push(...rejected.sort((a, b) => a.actionId < b.actionId ? -1 : a.actionId > b.actionId ? 1 : 0));
  feasible.sort((a, b) => {
    const ratio = compareRatio(a, b);
    if (ratio) return -ratio;
    return a.action.p95LatencyMs - b.action.p95LatencyMs
      || (a.action.routeRevision < b.action.routeRevision ? -1 : a.action.routeRevision > b.action.routeRevision ? 1 : 0)
      || (a.action.actionRevision < b.action.actionRevision ? -1 : a.action.actionRevision > b.action.actionRevision ? 1 : 0)
      || (a.action.actionId < b.action.actionId ? -1 : a.action.actionId > b.action.actionId ? 1 : 0);
  });
  const selected = feasible[0];
  if (!selected) {
    return finish("stop", rejected.some((item) => item.codes.includes("NO_POSITIVE_GAIN"))
      ? "NO_POSITIVE_SUPPORTED_GAIN" : "NO_FEASIBLE_CONTINUATION");
  }
  return finish("selected", "POSITIVE_CALIBRATED_GAIN_PER_DOLLAR", selected.action, selected.cost);
}

export function validateContinuationDecisionV1(value: unknown, inputValue: unknown): ContinuationDecision | null {
  const parsed = z.strictObject({
    schemaVersion: z.literal(1), planDigest: Digest, inputDigest: Digest, policyRevision: Id, taskStratumDigest: Digest, evaluatedAtUtc: z.iso.datetime(),
    status: z.enum(["selected", "stop", "blocked", "clarify"]), reasonCode: ContinuationDecisionReasonV1,
    selectedActionId: Id.optional(), selectedActionRevision: Id.optional(), selectedRouteRevision: Id.optional(), selectedPlanNodeId: Id.optional(),
    incrementalCostUpperBoundMicrosUsd: MicrosUsd.optional(), lowerBoundUtilityGainPpm: UtilityPpm.optional(),
    rejectedActions: z.array(z.strictObject({ actionId: Id, codes: z.array(ContinuationRejectionCodeV1).max(16) })).max(64),
    digest: Digest,
  }).superRefine((decision, context) => {
    const selectedFields = [decision.selectedActionId, decision.selectedActionRevision, decision.selectedRouteRevision, decision.selectedPlanNodeId,
      decision.incrementalCostUpperBoundMicrosUsd, decision.lowerBoundUtilityGainPpm];
    if (decision.status === "selected" && selectedFields.some((item) => item === undefined)) {
      context.addIssue({ code: "custom", message: "Selected decisions need complete action pins and bounds." });
    }
    if (decision.status === "selected" && (decision.lowerBoundUtilityGainPpm! <= 0
      || decision.incrementalCostUpperBoundMicrosUsd === undefined)) {
      context.addIssue({ code: "custom", message: "Selected actions need positive calibrated gain and a bounded total cost." });
    }
    if (decision.status !== "selected" && selectedFields.some((item) => item !== undefined)) {
      context.addIssue({ code: "custom", message: "Non-selected decisions cannot carry selected action fields." });
    }
    if (new Set(decision.rejectedActions.map((item) => item.actionId)).size !== decision.rejectedActions.length
      || decision.rejectedActions.some((item) => item.codes.length === 0
        || new Set(item.codes).size !== item.codes.length
        || item.codes.some((code, index) => index > 0 && item.codes[index - 1]! >= code))) {
      context.addIssue({ code: "custom", message: "Rejected action reasons must be unique and sorted." });
    }
  }).safeParse(value);
  if (!parsed.success) return null;
  const inputResult = ContinuationDecisionInputV1.safeParse(inputValue);
  if (!inputResult.success || digestJson(inputResult.data) !== parsed.data.inputDigest
    || inputResult.data.plan.digest !== parsed.data.planDigest) return null;
  const expected = chooseContinuationV1(inputResult.data);
  if (!expected || expected.digest !== parsed.data.digest) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}
