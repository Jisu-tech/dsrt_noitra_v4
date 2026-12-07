import { digestJson } from "@noitra/admission";
import { ExecutionCandidateArtifactV1, EvaluationGateAssessmentInputV1, EvaluationGateAssessmentResultV1,
  ExecutionRequestProofV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import type { EvaluationPredicateConfig } from "@noitra/contracts/v1";
import { verifyEvaluationGateAssessmentV1 } from "@noitra/evaluation";
import { z } from "zod";
import { verifierDatabaseQueryV1 } from "./database.js";

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  attemptId: z.uuid(),
  requestProof: ExecutionRequestProofV1,
  candidateManifest: ExecutionCandidateArtifactV1,
  routeBindingId: z.uuid(),
  routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  routeDecisionId: z.uuid(),
  routeDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  planCandidate: PlanCandidateV1,
  evaluationId: z.uuid(),
  evaluationInput: EvaluationGateAssessmentInputV1,
  evaluationResult: EvaluationGateAssessmentResultV1,
  evaluationInputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  evaluationResultDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type EvaluationVerifierSourceQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ source?: unknown; policy?: unknown; configs?: unknown; bindings?: unknown; value?: unknown }> }>;
type EvaluationReaders = Pick<typeof import("@noitra/evaluation"),
  "readRegisteredEvaluationGatePolicyV1" | "readRegisteredEvaluationPredicateConfigsV1">;
type EvaluationGatePolicyReadResult = Awaited<ReturnType<EvaluationReaders["readRegisteredEvaluationGatePolicyV1"]>>;
type EvaluationPredicateConfigsReadResult = Awaited<ReturnType<EvaluationReaders["readRegisteredEvaluationPredicateConfigsV1"]>>;
type AuthorizedPolicy = Extract<EvaluationGatePolicyReadResult, { ok: true }>["policy"];

export type EvaluationVerifierSourceResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "SOURCE_UNAVAILABLE" | "SOURCE_INVALID" | "ASSESSMENT_INVALID" | "POLICY_UNAVAILABLE" | "POLICY_INVALID" | "CONFIGS_UNAVAILABLE" | "CONFIGS_INVALID" | "VERIFIER_BINDINGS_UNAVAILABLE" }
  | { ok: true; source: z.infer<typeof SourceV1>; policyDigest: string; configDigests: string[];
      policy: AuthorizedPolicy;
      predicateConfigs: Array<{ gateId: string; config: EvaluationPredicateConfig }>;
      verifierBindings: Array<{ verifierId: string; verifierRevision: string }>;
      policyCheckedAtUtc: string; configsCheckedAtUtc: string;
      interpretation: "source_policy_candidate_manifest_and_verifier_revision_binding_only" };

const VerifierBindingsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  bindings: z.array(z.strictObject({ verifierId: z.string().min(1).max(128),
    verifierRevision: z.string().min(1).max(128) })).max(4096),
});

/**
 * Load the exact settled candidate/evaluation/plan projection through the
 * verifier-only database identity and independently bind it to immutable gate
 * policy/configuration. This does not verify candidate bytes or authorize
 * signing/publication; those require the separate authenticated job workflow.
 */
export async function readAuthorizedEvaluationSourceV1(input: {
  query: EvaluationVerifierSourceQueryV1;
  readers?: EvaluationReaders;
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
}): Promise<EvaluationVerifierSourceResultV1> {
  const ids = z.object({ workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid() })
    .safeParse(input);
  if (!ids.success) return { ok: false, reason: "INPUT_INVALID" };

  let raw: unknown;
  try {
    const result = await input.query(
      "select private.read_evaluation_deliverable_sources_v1($1::uuid,$2::uuid,$3::uuid) as source",
      [ids.data.workspaceId, ids.data.attemptId, ids.data.evaluationId],
    );
    raw = result.rows[0]?.source;
  } catch {
    return { ok: false, reason: "SOURCE_UNAVAILABLE" };
  }
  const parsed = SourceV1.safeParse(raw);
  if (!parsed.success || parsed.data.workspaceId !== ids.data.workspaceId
    || parsed.data.attemptId !== ids.data.attemptId || parsed.data.evaluationId !== ids.data.evaluationId
    || digestJson(Object.fromEntries(Object.entries(parsed.data.requestProof).filter(([key]) => key !== "digest")))
      !== parsed.data.requestProof.digest
    || parsed.data.requestProof.workspaceId !== parsed.data.workspaceId
    || parsed.data.requestProof.attemptId !== parsed.data.attemptId
    || parsed.data.requestProof.routeBindingDigest !== parsed.data.routeBindingDigest
    || parsed.data.requestProof.runId !== parsed.data.evaluationInput.runId
    || parsed.data.requestProof.laneId !== parsed.data.evaluationInput.laneId
    || parsed.data.requestProof.bindingGeneration !== parsed.data.evaluationInput.stageGeneration
    || parsed.data.candidateManifest.digest !== digestJson(parsed.data.candidateManifest.body)
    || parsed.data.candidateManifest.body.workspaceId !== parsed.data.workspaceId
    || parsed.data.candidateManifest.body.attemptId !== parsed.data.attemptId
    || parsed.data.candidateManifest.body.runId !== parsed.data.requestProof.runId
    || parsed.data.candidateManifest.body.laneId !== parsed.data.requestProof.laneId
    || parsed.data.candidateManifest.body.bindingGeneration !== parsed.data.requestProof.bindingGeneration
    || parsed.data.candidateManifest.body.requestProofDigest !== parsed.data.requestProof.digest
    || parsed.data.candidateManifest.body.nodeId !== parsed.data.requestProof.nodeId
    || !parsed.data.planCandidate.body.nodes.some((node) => node.id === parsed.data.candidateManifest.body.nodeId
      && node.kind === "generate")
    || parsed.data.candidateManifest.digest !== parsed.data.evaluationInput.candidateManifestDigest
    || digestJson(parsed.data.planCandidate.body) !== parsed.data.planCandidate.digest
    || digestJson(parsed.data.evaluationInput) !== parsed.data.evaluationInputDigest
    || digestJson(parsed.data.evaluationResult) !== parsed.data.evaluationResultDigest
    || parsed.data.planCandidate.body.intakeDigest !== parsed.data.evaluationInput.intakeDigest
    || parsed.data.planCandidate.body.scopeDigest !== parsed.data.evaluationInput.scopeDigest) {
    return { ok: false, reason: "SOURCE_INVALID" };
  }
  if (!verifyEvaluationGateAssessmentV1(parsed.data.evaluationInput, parsed.data.evaluationResult)) {
    return { ok: false, reason: "ASSESSMENT_INVALID" };
  }

  const readers = input.readers ?? await import("@noitra/evaluation");
  let policyRead: EvaluationGatePolicyReadResult;
  try {
    policyRead = await readers.readRegisteredEvaluationGatePolicyV1({ query: input.query,
      evaluationPolicyRevision: parsed.data.evaluationInput.evaluationPolicyRevision,
      rubricDigest: parsed.data.evaluationInput.rubricDigest });
  } catch {
    return { ok: false, reason: "POLICY_UNAVAILABLE" };
  }
  if (!policyRead.ok) return { ok: false, reason: policyRead.reason === "POLICY_INVALID" ? "POLICY_INVALID" : "POLICY_UNAVAILABLE" };
  const policy = policyRead.policy;
  const definitions = new Map(policy.definitions.map((definition) => [definition.gateId, definition]));
  const gates = parsed.data.evaluationInput.gates;
  const evaluationProfile = parsed.data.planCandidate.body.evaluationProfile;
  if (gates.length !== policy.definitions.length || definitions.size !== policy.definitions.length
    || !evaluationProfile
    || evaluationProfile.evaluationPolicyRevision !== policy.evaluationPolicyRevision
    || evaluationProfile.rubricDigest !== policy.rubricDigest
    || evaluationProfile.policyDigest !== policy.digest
    || evaluationProfile.gates.length !== gates.length
    || gates.some((gate) => {
      const definition = definitions.get(gate.gateId);
      const pin = evaluationProfile.gates.find((item) => item.gateId === gate.gateId);
      return !definition || definition.gateRevision !== gate.gateRevision
        || digestJson(definition.obligationIds) !== digestJson(gate.obligationIds)
        || definition.requiredSourceScopeDigest !== parsed.data.evaluationInput.scopeDigest
        || definition.independencePolicyRevision !== gate.independencePolicyRevision
        || (definition.classification === "mandatory" || definition.classification === "conditional") !== gate.mandatory
        || !pin || pin.verifierRevision !== gate.verifierRevision
        || !definition.eligibleVerifierIds.includes(pin.verifierId)
        || gate.applicability !== "applicable";
    }) || !mandatoryGatesMatchPlan(gates.filter((gate) => gate.mandatory).map((gate) => gate.gateId), parsed.data.planCandidate)) {
    return { ok: false, reason: "POLICY_INVALID" };
  }

  const configDigests = [...new Set(policy.definitions
    .filter((definition) => ["exact_equality", "coverage_set", "calculation_interval", "bounded_count", "source_span_linkage"]
      .includes(definition.acceptancePredicate.kind))
    .map((definition) => definition.acceptancePredicate.configDigest))].sort();
  let configsRead: EvaluationPredicateConfigsReadResult;
  try {
    configsRead = await readers.readRegisteredEvaluationPredicateConfigsV1({ query: input.query, configDigests });
  } catch {
    return { ok: false, reason: "CONFIGS_UNAVAILABLE" };
  }
  if (!configsRead.ok) return { ok: false, reason: configsRead.reason === "CONFIG_SET_INVALID" ? "CONFIGS_INVALID" : "CONFIGS_UNAVAILABLE" };
  if (policy.definitions.some((definition) => {
    const config = configsRead.configs.get(definition.acceptancePredicate.configDigest);
    return !config || config.kind !== definition.acceptancePredicate.kind
      || config.predicateRevision !== definition.acceptancePredicate.revision;
  })) return { ok: false, reason: "CONFIGS_INVALID" };

  const predicateConfigs = policy.definitions
    .filter((definition) => ["exact_equality", "coverage_set", "calculation_interval", "bounded_count", "source_span_linkage"]
      .includes(definition.acceptancePredicate.kind))
    .map((definition) => ({ gateId: definition.gateId,
      config: configsRead.configs.get(definition.acceptancePredicate.configDigest)! }));

  const requestedBindings = gates.flatMap((gate) => definitions.get(gate.gateId)!.eligibleVerifierIds
    .map((verifierId) => ({ verifierId, verifierRevision: gate.verifierRevision })))
    .sort((left, right) => left.verifierId < right.verifierId ? -1 : left.verifierId > right.verifierId ? 1
      : left.verifierRevision < right.verifierRevision ? -1 : left.verifierRevision > right.verifierRevision ? 1 : 0);
  const uniqueBindings = requestedBindings.filter((binding, index) => index === 0
    || binding.verifierId !== requestedBindings[index - 1]!.verifierId
    || binding.verifierRevision !== requestedBindings[index - 1]!.verifierRevision);
  if (uniqueBindings.length > 4096) return { ok: false, reason: "POLICY_INVALID" };
  let rawBindings: unknown;
  try {
    const bindingsResult = await input.query(
      "select private.read_evaluation_verifier_revision_bindings_v1($1::jsonb) as bindings",
      [JSON.stringify(uniqueBindings)],
    );
    rawBindings = bindingsResult.rows[0]?.bindings;
  } catch {
    return { ok: false, reason: "VERIFIER_BINDINGS_UNAVAILABLE" };
  }
  const bindings = VerifierBindingsV1.safeParse(rawBindings);
  if (!bindings.success) return { ok: false, reason: "POLICY_INVALID" };
  const requestedKeySet = new Set(uniqueBindings.map((item) => `${item.verifierId}\n${item.verifierRevision}`));
  const bindingKeySet = new Set(bindings.data.bindings.map((item) => `${item.verifierId}\n${item.verifierRevision}`));
  if (bindingKeySet.size !== bindings.data.bindings.length
    || bindings.data.bindings.some((item) => !requestedKeySet.has(`${item.verifierId}\n${item.verifierRevision}`))
    || evaluationProfile.gates.some((pin) => !bindingKeySet.has(`${pin.verifierId}\n${pin.verifierRevision}`))
    || gates.some((gate) => !definitions.get(gate.gateId)!.eligibleVerifierIds.some((verifierId) =>
      bindingKeySet.has(`${verifierId}\n${gate.verifierRevision}`)))) {
    return { ok: false, reason: "POLICY_INVALID" };
  }

  return { ok: true, source: parsed.data, policyDigest: policy.digest, configDigests, policy,
    predicateConfigs,
    verifierBindings: bindings.data.bindings,
    policyCheckedAtUtc: policyRead.checkedAtUtc, configsCheckedAtUtc: configsRead.checkedAtUtc,
    interpretation: "source_policy_candidate_manifest_and_verifier_revision_binding_only" };
}

/** Production entry uses only the dedicated verifier pool; tests may exercise the lower-level boundary with an injected query. */
export async function loadAuthorizedEvaluationSourceV1(input: {
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
}): Promise<EvaluationVerifierSourceResultV1> {
  return readAuthorizedEvaluationSourceV1({ ...input, query: verifierDatabaseQueryV1 });
}

function mandatoryGatesMatchPlan(gateIds: string[], plan: z.infer<typeof PlanCandidateV1>): boolean {
  if (gateIds.length === 0 || new Set(gateIds).size !== gateIds.length) return false;
  return gateIds.every((gateId) => {
    const checks = plan.body.mandatoryChecks.filter((check) => check.gateId === gateId);
    if (checks.length !== 1 || checks[0]!.targetIds.length !== 1) return false;
    const verifier = plan.body.nodes.find((node) => node.id === checks[0]!.nodeId);
    const targetId = checks[0]!.targetIds[0]!;
    return verifier?.kind === "verify" && verifier.required && verifier.requiredGateIds.includes(gateId)
      && verifier.dependsOn.includes(targetId)
      && plan.body.nodes.some((node) => node.id === targetId && node.kind === "generate");
  });
}
