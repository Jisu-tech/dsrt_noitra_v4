import { digestJson } from "@noitra/admission";
import {
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  EvaluationGatePolicyRevisionV1,
  EvaluationGateRequirementV1,
  EvaluationPredicateConfigV1,
} from "@noitra/contracts/v1";
import {
  assessEvaluationGateReceiptsV1,
} from "./gate-receipts.js";
import { verifyEvaluationGatePolicyV1 } from "./gate-policy.js";
import {
  recordBoundedCountCheckAgainstCandidateBytesV1,
  recordCoverageSetCheckAgainstCandidateBytesV1,
  recordExactEqualityCheckAgainstCandidateBytesV1,
  recordSourceSpanLinkageCheckAgainstCandidateBytesV1,
} from "./deterministic-checks.js";
import { z } from "zod";

const BatchRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  policy: EvaluationGatePolicyRevisionV1,
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  subjectManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  intakeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  rubricDigest: z.string().regex(/^[0-9a-f]{64}$/),
  scopeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  gates: z.array(EvaluationGateRequirementV1).min(1).max(256),
  predicateConfigs: z.array(z.strictObject({ gateId: z.string().min(1).max(128), config: EvaluationPredicateConfigV1 })).max(256),
  verifierIds: z.array(z.strictObject({ gateId: z.string().min(1).max(128), verifierId: z.string().min(1).max(128) })).max(256),
});

export type DeterministicGateOutcomeV1 =
  | { gateId: string; status: "recorded"; receiptDigest: string; verdict: "pass" | "fail" | "insufficient_evidence" }
  | { gateId: string; status: "unavailable"; reason: string }
  | { gateId: string; status: "not_applicable" };

export type DeterministicGateBatchResultV1 =
  | { status: "invalid"; reason: "INPUT_INVALID" | "POLICY_INVALID" | "POLICY_BINDING_INVALID" | "GATE_SET_INVALID" }
  | { status: "evaluated"; assessmentInput: z.infer<typeof EvaluationGateAssessmentInputV1>;
      assessment: z.infer<typeof EvaluationGateAssessmentResultV1>; outcomes: DeterministicGateOutcomeV1[] };

/**
 * Evaluate one immutable, registered policy against exact target bytes supplied by
 * a trusted reader. This module verifies digests and predicate semantics; it does
 * not authenticate the callbacks or grant release authority.
 */
export async function evaluateDeterministicGateBatchV1(inputValue: unknown, ports: {
  readAuthorizedTargetBytes: (gate: z.infer<typeof EvaluationGateRequirementV1>) => Promise<Uint8Array | null>;
  readAuthorizedEvidenceFragments?: (gate: z.infer<typeof EvaluationGateRequirementV1>) => Promise<unknown[] | null>;
}): Promise<DeterministicGateBatchResultV1> {
  if (typeof ports?.readAuthorizedTargetBytes !== "function") return { status: "invalid", reason: "INPUT_INVALID" };
  const parsed = BatchRequestV1.safeParse(inputValue);
  if (!parsed.success) return { status: "invalid", reason: "INPUT_INVALID" };
  const input = parsed.data;
  const policy = verifyEvaluationGatePolicyV1(input.policy);
  if (!policy) return { status: "invalid", reason: "POLICY_INVALID" };
  if (input.rubricDigest !== policy.rubricDigest) return { status: "invalid", reason: "POLICY_BINDING_INVALID" };

  const definitions = new Map(policy.definitions.map((definition) => [definition.gateId, definition]));
  const configs = new Map(input.predicateConfigs.map((item) => [item.gateId, item.config]));
  const verifierIds = new Map(input.verifierIds.map((item) => [item.gateId, item.verifierId]));
  if (definitions.size !== policy.definitions.length || configs.size !== input.predicateConfigs.length
    || verifierIds.size !== input.verifierIds.length || input.gates.length !== policy.definitions.length
    || input.predicateConfigs.some((item) => !definitions.has(item.gateId))
    || input.verifierIds.some((item) => !definitions.has(item.gateId))
    || input.gates.some((gate, index) => index > 0 && input.gates[index - 1]!.gateId >= gate.gateId)) {
    return { status: "invalid", reason: "GATE_SET_INVALID" };
  }

  for (const gate of input.gates) {
    const definition = definitions.get(gate.gateId);
    if (!definition || definition.gateRevision !== gate.gateRevision
      || definition.requiredSourceScopeDigest !== input.scopeDigest
      || digestJson(definition.obligationIds) !== digestJson(gate.obligationIds)
      || definition.independencePolicyRevision !== gate.independencePolicyRevision
      || (definition.classification === "mandatory" || definition.classification === "conditional") !== gate.mandatory) {
      return { status: "invalid", reason: "GATE_SET_INVALID" };
    }
  }

  const outcomes: DeterministicGateOutcomeV1[] = [];
  const receiptValues: unknown[] = [];
  for (const gate of input.gates) {
    const definition = definitions.get(gate.gateId)!;
    if (gate.applicability === "proven_not_applicable") {
      outcomes.push({ gateId: gate.gateId, status: "not_applicable" });
      continue;
    }
    if (gate.applicability !== "applicable") {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "GATE_APPLICABILITY_UNRESOLVED" });
      continue;
    }
    const config = configs.get(gate.gateId);
    const verifierId = verifierIds.get(gate.gateId);
    if (!config || config.kind !== definition.acceptancePredicate.kind
      || config.predicateRevision !== definition.acceptancePredicate.revision
      || digestJson(config) !== definition.acceptancePredicate.configDigest) {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "PREDICATE_CONFIG_UNAVAILABLE" });
      continue;
    }
    if (!verifierId || !definition.eligibleVerifierIds.includes(verifierId)) {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "VERIFIER_NOT_ELIGIBLE" });
      continue;
    }
    if (definition.classification === "conditional") {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "ACTIVATION_EVIDENCE_UNAVAILABLE" });
      continue;
    }
    if (config.kind !== "exact_equality" && config.kind !== "bounded_count" && config.kind !== "coverage_set"
      && config.kind !== "source_span_linkage") {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "PREDICATE_UNSUPPORTED" });
      continue;
    }

    let targetBytes: Uint8Array | null;
    try {
      targetBytes = await ports.readAuthorizedTargetBytes(gate);
    } catch {
      // An artifact-store or authorization failure is missing evidence for this gate.
      // Keep evaluating independent gates and let the assessment remain incomplete.
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "TARGET_BYTES_UNAVAILABLE" });
      continue;
    }
    if (!(targetBytes instanceof Uint8Array)) {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "TARGET_BYTES_UNAVAILABLE" });
      continue;
    }
    let authorizedFragments: unknown[] | null = null;
    if (config.kind === "source_span_linkage") {
      if (typeof ports.readAuthorizedEvidenceFragments !== "function") {
        outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "SOURCE_EVIDENCE_READER_UNAVAILABLE" });
        continue;
      }
      try { authorizedFragments = await ports.readAuthorizedEvidenceFragments(gate); }
      catch { authorizedFragments = null; }
      if (!authorizedFragments) {
        outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: "SOURCE_EVIDENCE_UNAVAILABLE" });
        continue;
      }
    }
    const checkInput = {
      schemaVersion: 1 as const,
      gate,
      definition,
      predicateConfig: config,
      candidateBytes: targetBytes,
      runId: input.runId,
      laneId: input.laneId,
      stageGeneration: input.stageGeneration,
      subjectManifestDigest: input.subjectManifestDigest,
      intakeDigest: input.intakeDigest,
      rubricDigest: input.rubricDigest,
      scopeDigest: input.scopeDigest,
      verifierId,
      verifierRevision: gate.verifierRevision,
      activation: null,
    };
    const checked = config.kind === "source_span_linkage"
      ? recordSourceSpanLinkageCheckAgainstCandidateBytesV1({ ...checkInput, authorizedFragments })
      : config.kind === "bounded_count"
      ? recordBoundedCountCheckAgainstCandidateBytesV1(checkInput)
      : config.kind === "coverage_set"
        ? recordCoverageSetCheckAgainstCandidateBytesV1(checkInput)
        : recordExactEqualityCheckAgainstCandidateBytesV1(checkInput);
    if (checked.status !== "recorded") {
      outcomes.push({ gateId: gate.gateId, status: "unavailable", reason: checked.reason });
      continue;
    }
    receiptValues.push(checked.receipt);
    outcomes.push({ gateId: gate.gateId, status: "recorded", receiptDigest: checked.receipt.digest,
      verdict: checked.receipt.body.verdict });
  }

  const assessmentInput = EvaluationGateAssessmentInputV1.safeParse({
    schemaVersion: 1,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    candidateManifestDigest: input.candidateManifestDigest,
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    evaluationPolicyRevision: policy.evaluationPolicyRevision,
    gates: input.gates,
    receipts: receiptValues,
  });
  if (!assessmentInput.success) return { status: "invalid", reason: "GATE_SET_INVALID" };
  const assessment = EvaluationGateAssessmentResultV1.safeParse(assessEvaluationGateReceiptsV1(assessmentInput.data));
  if (!assessment.success) return { status: "invalid", reason: "GATE_SET_INVALID" };
  return { status: "evaluated", assessmentInput: assessmentInput.data, assessment: assessment.data, outcomes };
}
