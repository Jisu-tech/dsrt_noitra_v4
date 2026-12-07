import { digestJson } from "@noitra/admission";
import {
  EvaluationCandidateHandoffResultV1,
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  EvaluationGatePolicyRevisionV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { assessEvaluationGateReceiptsV1 } from "./gate-receipts.js";
import { verifyEvaluationGatePolicyV1 } from "./gate-policy.js";
import { z } from "zod";

const CoordinatesV1 = z.strictObject({
  runId: z.uuid(),
  laneId: z.uuid(),
  attemptId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
});

export type EvaluationBootstrapSeedResultV1 =
  | {
      status: "ready";
      input: z.infer<typeof EvaluationGateAssessmentInputV1>;
      result: z.infer<typeof EvaluationGateAssessmentResultV1>;
    }
  | {
      status: "unavailable";
      reason:
        | "INPUT_INVALID"
        | "PLAN_INVALID"
        | "CANDIDATE_NOT_SETTLED"
        | "POLICY_INVALID"
        | "PROFILE_UNAVAILABLE"
        | "PROFILE_POLICY_MISMATCH"
        | "PROFILE_GATE_MISMATCH"
        | "PROFILE_VERIFIER_UNAVAILABLE"
        | "GATE_SCOPE_MISMATCH"
        | "GATE_KIND_UNSUPPORTED"
        | "ASSESSMENT_INVALID";
    };

/**
 * Build the immutable empty-receipt assessment used only to bootstrap a verifier
 * job. The caller must load these projections from the current authorized plan,
 * settled attempt, and registered evaluator policy; this pure function does not
 * authenticate its inputs or read candidate bytes. This is not a quality verdict:
 * the result must be incomplete until the separate verifier evaluates and signs
 * receipts for the exact candidate bytes.
 */
export function createEvaluationAssessmentBootstrapV1(input: {
  coordinates: unknown;
  planCandidate: unknown;
  candidateHandoff: unknown;
  policy: unknown;
}): EvaluationBootstrapSeedResultV1 {
  const coordinates = CoordinatesV1.safeParse(input.coordinates);
  if (!coordinates.success) return { status: "unavailable", reason: "INPUT_INVALID" };

  const planResult = PlanCandidateV1.safeParse(input.planCandidate);
  if (!planResult.success || digestJson(planResult.data.body) !== planResult.data.digest) {
    return { status: "unavailable", reason: "PLAN_INVALID" };
  }
  const candidateResult = EvaluationCandidateHandoffResultV1.safeParse(input.candidateHandoff);
  if (!candidateResult.success || candidateResult.data.status !== "ready_for_evaluation") {
    return { status: "unavailable", reason: "CANDIDATE_NOT_SETTLED" };
  }
  const candidate = candidateResult.data;
  const { digest: candidateHandoffDigest, ...candidateHandoffBody } = candidate;
  if (
    digestJson(candidateHandoffBody) !== candidateHandoffDigest ||
    candidate.runId !== coordinates.data.runId ||
    candidate.laneId !== coordinates.data.laneId ||
    candidate.attemptId !== coordinates.data.attemptId ||
    (candidate.settlement !== "settled" && candidate.settlement !== "adjusted") ||
    candidate.finish !== "complete" ||
    (candidate.declaredMediaType !== "text/plain" && candidate.declaredMediaType !== "application/json")
    || (candidate.declaredMediaType === "application/json" && candidate.schemaValidation === null)
  ) {
    return { status: "unavailable", reason: "CANDIDATE_NOT_SETTLED" };
  }

  const policyValue = EvaluationGatePolicyRevisionV1.safeParse(input.policy);
  const policy = policyValue.success ? verifyEvaluationGatePolicyV1(policyValue.data) : null;
  if (!policy) return { status: "unavailable", reason: "POLICY_INVALID" };
  if (candidate.declaredMediaType === "application/json"
    && !policy.definitions.some((definition) => definition.classification === "mandatory"
      && definition.acceptancePredicate.kind === "source_span_linkage")) {
    return { status: "unavailable", reason: "GATE_KIND_UNSUPPORTED" };
  }

  const plan = planResult.data;
  const profile = plan.body.evaluationProfile;
  if (!profile) return { status: "unavailable", reason: "PROFILE_UNAVAILABLE" };
  if (
    profile.evaluationPolicyRevision !== policy.evaluationPolicyRevision ||
    profile.rubricDigest !== policy.rubricDigest ||
    profile.policyDigest !== policy.digest
  ) {
    return { status: "unavailable", reason: "PROFILE_POLICY_MISMATCH" };
  }

  const pins = new Map(profile.gates.map((gate) => [gate.gateId, gate]));
  const definitions = new Map(policy.definitions.map((definition) => [definition.gateId, definition]));
  if (
    pins.size !== profile.gates.length ||
    definitions.size !== policy.definitions.length ||
    pins.size !== definitions.size ||
    [...pins.keys()].some((gateId) => !definitions.has(gateId))
  ) {
    return { status: "unavailable", reason: "PROFILE_GATE_MISMATCH" };
  }

  if (policy.definitions.some((definition) => definition.requiredSourceScopeDigest !== plan.body.scopeDigest)) {
    return { status: "unavailable", reason: "GATE_SCOPE_MISMATCH" };
  }
  if (policy.definitions.some((definition) => {
    const pin = pins.get(definition.gateId);
    return !pin || !definition.eligibleVerifierIds.includes(pin.verifierId);
  })) {
    return { status: "unavailable", reason: "PROFILE_VERIFIER_UNAVAILABLE" };
  }
  if (policy.definitions.some((definition) => definition.targetKind !== "artifact"
    || definition.classification === "conditional"
    || (definition.acceptancePredicate.kind !== "exact_equality"
      && definition.acceptancePredicate.kind !== "bounded_count"
      && definition.acceptancePredicate.kind !== "source_span_linkage"))) {
    return { status: "unavailable", reason: "GATE_KIND_UNSUPPORTED" };
  }

  const gates = policy.definitions.map((definition) => {
    const pin = pins.get(definition.gateId)!;
    return {
      gateId: definition.gateId,
      gateRevision: definition.gateRevision,
      obligationIds: definition.obligationIds,
      targetArtifactDigest: candidate.contentSha256,
      verifierRevision: pin.verifierRevision,
      independencePolicyRevision: definition.independencePolicyRevision,
      mandatory: definition.classification === "mandatory",
      applicability: "applicable" as const,
      applicabilityEvidenceDigest: null,
    };
  });

  const assessmentInput = EvaluationGateAssessmentInputV1.safeParse({
    schemaVersion: 1,
    runId: candidate.runId,
    laneId: candidate.laneId,
    stageGeneration: coordinates.data.stageGeneration,
    candidateManifestDigest: candidate.candidateManifestDigest,
    subjectManifestDigest: candidateHandoffDigest,
    intakeDigest: plan.body.intakeDigest,
    rubricDigest: policy.rubricDigest,
    scopeDigest: plan.body.scopeDigest,
    evaluationPolicyRevision: policy.evaluationPolicyRevision,
    gates,
    receipts: [],
  });
  if (!assessmentInput.success) return { status: "unavailable", reason: "ASSESSMENT_INVALID" };

  const assessmentResult = EvaluationGateAssessmentResultV1.safeParse(
    assessEvaluationGateReceiptsV1(assessmentInput.data),
  );
  if (!assessmentResult.success || assessmentResult.data.overall !== "incomplete") {
    return { status: "unavailable", reason: "ASSESSMENT_INVALID" };
  }
  return { status: "ready", input: assessmentInput.data, result: assessmentResult.data };
}
