import { digestJson } from "@noitra/admission";
import type { EvaluationGateAssessmentInput, EvaluationGateAssessmentResult } from "@noitra/contracts/v1";
import { evaluateDeterministicGateBatchV1 } from "@noitra/evaluation";
import type { DeterministicGateOutcomeV1 } from "@noitra/evaluation";
import type { EvaluationCandidateReadResultV1 } from "./evaluation-candidate-read.js";
import type { EvaluationVerifierJobV1 } from "./evaluation-job.js";
import { readVerifierAuthorizedSourceFragmentsV1 } from "./evaluation-source-fragments.js";
import { verifierDatabaseQueryV1 } from "./database.js";
import type { EvaluationVerifierSourceQueryV1 } from "./evaluation-source-authority.js";

type Candidate = Extract<EvaluationCandidateReadResultV1, { ok: true }>;

export type EvaluationDeterministicRunResultV1 =
  | { status: "unavailable"; reason: "JOB_SUBJECT_MISMATCH" | "POLICY_BINDING_INVALID" | "BATCH_INVALID" }
  | { status: "evaluated"; assessmentInput: EvaluationGateAssessmentInput;
      assessment: EvaluationGateAssessmentResult; outcomes: DeterministicGateOutcomeV1[];
      policyDigest: string; candidateBytesDigest: string;
      interpretation: "registered_policy_deterministic_candidate_byte_check" };

/** Evaluate only exact candidate bytes against the source-bound registered policy and gate set. */
export async function evaluateAuthorizedCandidateDeterministicallyV1(input: {
  job: EvaluationVerifierJobV1;
  candidate: Candidate;
  query?: EvaluationVerifierSourceQueryV1;
}): Promise<EvaluationDeterministicRunResultV1> {
  const { job, candidate } = input;
  const source = candidate.source;
  if (source.workspaceId !== job.workspaceId || source.attemptId !== job.attemptId
    || source.evaluationId !== job.evaluationId
    || source.candidateManifest.digest !== job.candidateManifestDigest
    || candidate.candidateBytesDigest !== source.candidateManifest.body.contentSha256
    || candidate.candidateBytes.byteLength !== source.candidateManifest.body.byteLength) {
    return { status: "unavailable", reason: "JOB_SUBJECT_MISMATCH" };
  }

  const definitions = new Map(candidate.policy.definitions.map((definition) => [definition.gateId, definition]));
  const configs = new Map(candidate.predicateConfigs.map((item) => [item.gateId, item.config]));
  const evaluationProfile = source.planCandidate.body.evaluationProfile;
  if (definitions.size !== candidate.policy.definitions.length || configs.size !== candidate.predicateConfigs.length
    || source.evaluationInput.rubricDigest !== candidate.policy.rubricDigest
    || source.evaluationInput.evaluationPolicyRevision !== candidate.policy.evaluationPolicyRevision
    || !evaluationProfile || evaluationProfile.evaluationPolicyRevision !== candidate.policy.evaluationPolicyRevision
    || evaluationProfile.rubricDigest !== candidate.policy.rubricDigest
    || evaluationProfile.policyDigest !== candidate.policyDigest) {
    return { status: "unavailable", reason: "POLICY_BINDING_INVALID" };
  }
  const verifierIds: Array<{ gateId: string; verifierId: string }> = [];
  for (const gate of source.evaluationInput.gates) {
    const definition = definitions.get(gate.gateId);
    if (!definition || definition.gateRevision !== gate.gateRevision
      || digestJson(definition.obligationIds) !== digestJson(gate.obligationIds)
      || definition.requiredSourceScopeDigest !== source.evaluationInput.scopeDigest
      || definition.independencePolicyRevision !== gate.independencePolicyRevision
      || (definition.classification === "mandatory" || definition.classification === "conditional") !== gate.mandatory) {
      return { status: "unavailable", reason: "POLICY_BINDING_INVALID" };
    }
    const config = configs.get(gate.gateId);
    const pin = evaluationProfile.gates.find((item) => item.gateId === gate.gateId);
    if (!config || config.kind !== definition.acceptancePredicate.kind
      || config.predicateRevision !== definition.acceptancePredicate.revision
      || digestJson(config) !== definition.acceptancePredicate.configDigest
      || !pin || pin.verifierRevision !== gate.verifierRevision
      || !definition.eligibleVerifierIds.includes(pin.verifierId)
      || !candidate.verifierBindings.some((binding) => binding.verifierId === pin.verifierId
        && binding.verifierRevision === pin.verifierRevision)) {
      return { status: "unavailable", reason: "POLICY_BINDING_INVALID" };
    }
    const supportedLocalPredicate = definition.acceptancePredicate.kind === "exact_equality"
      || definition.acceptancePredicate.kind === "coverage_set"
      || definition.acceptancePredicate.kind === "bounded_count"
      || definition.acceptancePredicate.kind === "source_span_linkage";
    if (supportedLocalPredicate) verifierIds.push({ gateId: gate.gateId, verifierId: pin.verifierId });
  }

  const batch = await evaluateDeterministicGateBatchV1({
    schemaVersion: 1,
    policy: candidate.policy,
    runId: source.evaluationInput.runId,
    laneId: source.evaluationInput.laneId,
    stageGeneration: source.evaluationInput.stageGeneration,
    candidateManifestDigest: source.evaluationInput.candidateManifestDigest,
    subjectManifestDigest: source.evaluationInput.subjectManifestDigest,
    intakeDigest: source.evaluationInput.intakeDigest,
    rubricDigest: source.evaluationInput.rubricDigest,
    scopeDigest: source.evaluationInput.scopeDigest,
    gates: source.evaluationInput.gates,
    predicateConfigs: candidate.predicateConfigs,
    verifierIds,
  }, {
    readAuthorizedTargetBytes: async (gate) => gate.targetArtifactDigest === candidate.candidateBytesDigest
      ? candidate.candidateBytes : null,
    readAuthorizedEvidenceFragments: async (gate) => readVerifierAuthorizedSourceFragmentsV1({
      query: input.query ?? verifierDatabaseQueryV1,
      candidate,
      gate,
    }),
  });
  if (batch.status !== "evaluated") return { status: "unavailable", reason: "BATCH_INVALID" };
  return { status: "evaluated", assessmentInput: batch.assessmentInput, assessment: batch.assessment,
    outcomes: batch.outcomes, policyDigest: candidate.policyDigest,
    candidateBytesDigest: candidate.candidateBytesDigest,
    interpretation: "registered_policy_deterministic_candidate_byte_check" };
}
