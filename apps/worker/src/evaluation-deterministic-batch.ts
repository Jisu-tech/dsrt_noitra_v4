import { EvaluationGateRequirementV1 } from "@noitra/contracts/v1";
import type { EvaluationPredicateConfig } from "@noitra/contracts/v1";
import { evaluateDeterministicGateBatchV1 } from "@noitra/evaluation";
import { readRegisteredEvaluationGatePolicyV1 } from "./evaluation-gate-policy-authority.js";
import type { EvaluationGatePolicyAuthorityQueryV1 } from "./evaluation-gate-policy-authority.js";
import { readRegisteredEvaluationPredicateConfigsV1 } from "./evaluation-predicate-config-authority.js";
import type { EvaluationPredicateConfigAuthorityQueryV1 } from "./evaluation-predicate-config-authority.js";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import { digestJson } from "@noitra/admission";
import { readExecutionNodeCandidateV1 } from "./execution-node-artifact-persistence.js";
import type { ExecutionNodeQueueQueryV1 } from "./execution-node-queue.js";
import { readExecutionCandidateObjectV1 } from "./storage-broker.js";
import { readExecutionTaskEvidenceV1 } from "./execution-task-evidence.js";
import { readRoutingNodeCitationFragmentsV1 } from "./routing-fragments.js";
import type { Pool } from "pg";
import { z } from "zod";

const RequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  evaluationPolicyRevision: z.string().min(1).max(128),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  subjectManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  intakeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  rubricDigest: z.string().regex(/^[0-9a-f]{64}$/),
  scopeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  gates: z.array(EvaluationGateRequirementV1).min(1).max(256),
  verifierIds: z.array(z.strictObject({ gateId: z.string().min(1).max(128), verifierId: z.string().min(1).max(128) })).max(256),
});

/** Bind verifier subject metadata to the digest-checked plan pinned to the active route. */
export function evaluationSubjectMatchesPinnedPlanV1(
  planValue: unknown,
  intakeDigest: string,
  scopeDigest: string,
): planValue is z.infer<typeof PlanCandidateV1> {
  const plan = PlanCandidateV1.safeParse(planValue);
  return plan.success
    && digestJson(plan.data.body) === plan.data.digest
    && plan.data.body.intakeDigest === intakeDigest
    && plan.data.body.scopeDigest === scopeDigest;
}

/** Mandatory evaluation gates must be the plan's checks for this exact candidate node. */
export function evaluationGatesMatchPinnedPlanV1(
  planValue: unknown,
  candidateNodeId: string,
  gateValues: unknown,
): boolean {
  const plan = PlanCandidateV1.safeParse(planValue);
  const gates = z.array(EvaluationGateRequirementV1).max(256).safeParse(gateValues);
  if (!plan.success || !gates.success || digestJson(plan.data.body) !== plan.data.digest) return false;
  const candidateNode = plan.data.body.nodes.find((node) => node.id === candidateNodeId);
  if (!candidateNode || candidateNode.kind !== "generate") return false;

  const checks = plan.data.body.mandatoryChecks.filter((check) => check.targetIds.includes(candidateNodeId));
  const expectedGateIds: string[] = [];
  for (const check of checks) {
    const verifier = plan.data.body.nodes.find((node) => node.id === check.nodeId);
    if (!verifier || verifier.kind !== "verify" || !verifier.required
      || !verifier.requiredGateIds.includes(check.gateId) || !verifier.dependsOn.includes(candidateNodeId)
      || check.targetIds.length !== 1 || check.targetIds[0] !== candidateNodeId) return false;
    expectedGateIds.push(check.gateId);
  }
  expectedGateIds.sort();
  const actualGateIds = gates.data.filter((gate) => gate.mandatory).map((gate) => gate.gateId).sort();
  return expectedGateIds.length > 0
    && new Set(expectedGateIds).size === expectedGateIds.length
    && JSON.stringify(expectedGateIds) === JSON.stringify(actualGateIds);
}

/**
 * Resolve the exact registered policy from the worker-only SQL authority, then
 * evaluate it against bytes supplied by a caller-owned authorized artifact reader.
 * This produces receipts and an assessment only; signing and persistence remain
 * separate authority steps.
 */
export async function evaluateRegisteredDeterministicGateBatchV1(input: {
  query: EvaluationGatePolicyAuthorityQueryV1 & EvaluationPredicateConfigAuthorityQueryV1;
  request: unknown;
  readAuthorizedTargetBytes: (gate: z.infer<typeof EvaluationGateRequirementV1>) => Promise<Uint8Array | null>;
  readAuthorizedEvidenceFragments?: (gate: z.infer<typeof EvaluationGateRequirementV1>) => Promise<unknown[] | null>;
}) {
  const request = RequestV1.safeParse(input.request);
  if (!request.success) return { status: "unavailable" as const, reason: "INPUT_INVALID" as const };

  const policy = await readRegisteredEvaluationGatePolicyV1({
    query: input.query,
    evaluationPolicyRevision: request.data.evaluationPolicyRevision,
    rubricDigest: request.data.rubricDigest,
  });
  if (!policy.ok) return { status: "unavailable" as const, reason: policy.reason };

  const definitionsWithRegisteredConfigs = policy.policy.definitions.filter((definition) => {
    const kind = definition.acceptancePredicate.kind;
    return kind === "exact_equality" || kind === "coverage_set"
      || kind === "calculation_interval" || kind === "bounded_count" || kind === "source_span_linkage";
  });
  const configDigests = [...new Set(definitionsWithRegisteredConfigs
    .map((definition) => definition.acceptancePredicate.configDigest))].sort();
  const configSet = await readRegisteredEvaluationPredicateConfigsV1({ query: input.query, configDigests });
  if (!configSet.ok) return { status: "unavailable" as const, reason: configSet.reason };

  const predicateConfigs: Array<{ gateId: string; config: EvaluationPredicateConfig }> = [];
  for (const definition of definitionsWithRegisteredConfigs) {
    const predicate = definition.acceptancePredicate;
    const config = configSet.configs.get(predicate.configDigest);
    if (!config || config.kind !== predicate.kind || config.predicateRevision !== predicate.revision) {
      return { status: "unavailable" as const, reason: "PREDICATE_CONFIG_INVALID" as const };
    }
    predicateConfigs.push({ gateId: definition.gateId, config });
  }

  const result = await evaluateDeterministicGateBatchV1({
    ...request.data,
    policy: policy.policy,
    predicateConfigs,
  }, { readAuthorizedTargetBytes: input.readAuthorizedTargetBytes,
    ...(input.readAuthorizedEvidenceFragments ? { readAuthorizedEvidenceFragments: input.readAuthorizedEvidenceFragments } : {}) });
  if (result.status === "invalid") return { status: "unavailable" as const, reason: result.reason };
  return { status: "evaluated" as const, policyCheckedAtUtc: policy.checkedAtUtc,
    predicateConfigsCheckedAtUtc: configSet.checkedAtUtc,
    assessmentInput: result.assessmentInput, assessment: result.assessment, outcomes: result.outcomes };
}

/** Evaluate against the latest candidate read under the exact active execution lease,
 * then re-download and verify its private Storage bytes against the SQL proof/manifest.
 */
export async function evaluateLeasedExecutionCandidateDeterministicGateBatchV1(input: {
  pool: Pool;
  query: EvaluationGatePolicyAuthorityQueryV1 & EvaluationPredicateConfigAuthorityQueryV1 & ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  request: unknown;
  signal?: AbortSignal;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const request = RequestV1.safeParse(input.request);
  if (!claim.success || claim.data.executionKind !== "model" || !request.success
    || request.data.runId !== claim.data.runId || request.data.laneId !== claim.data.laneId
    || request.data.stageGeneration !== claim.data.stageGeneration) {
    return { status: "unavailable" as const, reason: "INPUT_INVALID" as const };
  }

  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const planValue = nodeInputs.success && nodeInputs.data.routeDecisionInput
    && typeof nodeInputs.data.routeDecisionInput === "object" && !Array.isArray(nodeInputs.data.routeDecisionInput)
    ? (nodeInputs.data.routeDecisionInput as Record<string, unknown>).plan : null;
  const plan = PlanCandidateV1.safeParse(planValue);
  if (!nodeInputs.success || !plan.success
    || nodeInputs.data.executionKind !== "model"
    || nodeInputs.data.leaseOwner !== input.workerId
    || nodeInputs.data.executionJobId !== claim.data.executionJobId
    || nodeInputs.data.workspaceId !== claim.data.workspaceId
    || nodeInputs.data.routeBindingId !== claim.data.routeBindingId
    || nodeInputs.data.routeDecisionId !== claim.data.routeDecisionId
    || nodeInputs.data.runId !== claim.data.runId || nodeInputs.data.laneId !== claim.data.laneId
    || nodeInputs.data.stageGeneration !== claim.data.stageGeneration
    || nodeInputs.data.nodeId !== claim.data.nodeId || nodeInputs.data.leaseFence !== claim.data.leaseFence
    || nodeInputs.data.routeBinding.planDigest !== plan.data.digest
    || digestJson(plan.data.body) !== plan.data.digest
    || !evaluationSubjectMatchesPinnedPlanV1(plan.data, request.data.intakeDigest, request.data.scopeDigest)
    || !evaluationGatesMatchPinnedPlanV1(plan.data, claim.data.nodeId, request.data.gates)) {
    return { status: "unavailable" as const, reason: "CANDIDATE_SCOPE_MISMATCH" as const };
  }

  const candidate = await readExecutionNodeCandidateV1({ query: input.query, workerId: input.workerId,
    claim: claim.data, nodeInputs: nodeInputs.data });
  if (candidate.candidateManifest.digest !== request.data.candidateManifestDigest
    || candidate.candidateManifest.body.workspaceId !== claim.data.workspaceId
    || candidate.candidateManifest.body.runId !== request.data.runId
    || candidate.candidateManifest.body.laneId !== request.data.laneId
    || candidate.candidateManifest.body.bindingGeneration !== request.data.stageGeneration) {
    return { status: "unavailable" as const, reason: "CANDIDATE_SCOPE_MISMATCH" as const };
  }
  const bytes = await readExecutionCandidateObjectV1({ pool: input.pool, requestProof: candidate.requestProof,
    manifest: candidate.candidateManifest });
  let sourceFragments: Promise<unknown[] | null> | null = null;
  return evaluateRegisteredDeterministicGateBatchV1({
    query: input.query,
    request: request.data,
    readAuthorizedTargetBytes: async (gate) => {
      // Candidate-backed deterministic predicates evaluate the exact bytes returned by
      // this lease-fenced reader. Unsupported target kinds remain incomplete in the evaluator.
      return gate.targetArtifactDigest === candidate.candidateManifest.body.contentSha256 ? bytes : null;
    },
    readAuthorizedEvidenceFragments: async () => {
      if (!sourceFragments) sourceFragments = (async () => {
        if (input.signal?.aborted) return null;
        const evidence = await readExecutionTaskEvidenceV1({ pool: input.pool, workerId: input.workerId,
          claim: claim.data, nodeInputs: nodeInputs.data });
        const fragments = await readRoutingNodeCitationFragmentsV1({ pool: input.pool, workerId: input.workerId,
          evidence, plan: plan.data, nodeId: claim.data.nodeId,
          signal: input.signal ?? new AbortController().signal });
        if (input.signal?.aborted) return null;
        return fragments;
      })();
      return sourceFragments;
    },
  });
}
