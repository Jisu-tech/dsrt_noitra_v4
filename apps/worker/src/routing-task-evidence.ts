import { digestJson } from "@noitra/admission";
import { validateAssessmentV1 } from "@noitra/assessment";
import { validateContextPackV1, validateContextScopeV1 } from "@noitra/context";
import {
  PlanCandidateV1,
  SealedIntakeV1,
  RoutingJobClaimV1,
} from "@noitra/contracts/v1";
import type { AssessmentV1, ContextPackV1, ContextScopeV1, SealedIntakeV1 as SealedIntake } from "@noitra/contracts/v1";
import { deriveRouteTaskStratumV1 } from "@noitra/planning";
import type { RouteTaskStratumV1 } from "@noitra/planning";
import type { FutureInputPromptByteBound } from "@noitra/contracts/v2";
import { renderExecutionTextPromptBoundOnlyV1 } from "@noitra/execution";
import type { Pool } from "pg";
import { z } from "zod";
import type { VerifiedRoutingContextV1 } from "./routing-input.js";
import { readRoutingPlanOutputSchemasV1 } from "./routing-plan-output-schemas.js";
import { readRoutingNodeFragmentsV1 } from "./routing-fragments.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const ReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(), runId: z.uuid(), laneId: z.uuid(), routingJobId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647), fence: z.string(),
  mode: z.enum(["work", "war_soul", "war_noitra"]), lane: z.enum(["soul", "noitra"]),
  intake: z.strictObject({ digest: Digest, body: z.unknown() }),
  assessment: z.strictObject({ attemptId: z.uuid(), digest: Digest, body: z.unknown() }),
  scope: z.strictObject({ scopeId: z.uuid(), digest: Digest, body: z.unknown(), membershipEpoch: z.string() }),
  contextPack: z.strictObject({ packId: z.uuid(), digest: Digest,
    disposition: z.enum(["ready", "partial", "needs_segmented_plan"]), body: z.unknown() }),
});

export type VerifiedRoutingTaskEvidenceV1 = {
  workspaceId: string;
  runId: string;
  laneId: string;
  routingJobId: string;
  stageGeneration: number;
  fence: string;
  mode: z.infer<typeof ReadV1>["mode"];
  lane: z.infer<typeof ReadV1>["lane"];
  intake: SealedIntake;
  assessment: AssessmentV1;
  scope: ContextScopeV1;
  contextPack: ContextPackV1;
  taskStrata: Array<{ candidateId: string; planDigest: string; value: RouteTaskStratumV1 }>;
  outputSchemaSnapshots: Array<{
    candidateId: string;
    planDigest: string;
    snapshot: Awaited<ReturnType<typeof readRoutingPlanOutputSchemasV1>>;
  }>;
  futureInputPromptBounds: Array<{ candidateId: string; planDigest: string; nodeId: string; bound: FutureInputPromptByteBound }>;
};

/** Read exact task evidence through a live route lease; context bytes still use the access-checked fragment port. */
export async function readRoutingTaskEvidenceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  routing: VerifiedRoutingContextV1;
  signal: AbortSignal;
}): Promise<VerifiedRoutingTaskEvidenceV1> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) throw new Error("ROUTING_TASK_EVIDENCE_IDENTITY_INVALID");
  const result = await input.pool.query<{ evidence: unknown }>(
    "select private.read_routing_task_evidence($1::uuid,$2::uuid,$3::uuid,$4::bigint) as evidence",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence],
  );
  const parsed = ReadV1.safeParse(result.rows[0]?.evidence);
  if (!parsed.success) throw new Error("ROUTING_TASK_EVIDENCE_READ_INVALID");
  const value = parsed.data;
  const stageGeneration = Number(claim.data.stageGeneration);
  if (value.workspaceId !== claim.data.workspaceId || value.runId !== claim.data.runId
    || value.laneId !== claim.data.laneId || value.routingJobId !== claim.data.routingJobId
    || value.stageGeneration !== claim.data.stageGeneration || value.fence !== claim.data.leaseFence
    || value.workspaceId !== input.routing.quoteAuthority.workspaceId
    || value.mode !== input.routing.run.kind || value.lane !== input.routing.lane.kind
    || !Number.isSafeInteger(stageGeneration)) throw new Error("ROUTING_TASK_EVIDENCE_SCOPE_MISMATCH");

  const intake = SealedIntakeV1.safeParse({ schemaVersion: 1, digest: value.intake.digest, body: value.intake.body });
  const assessment = validateAssessmentV1({ schemaVersion: 1, digest: value.assessment.digest, body: value.assessment.body });
  const scope = validateContextScopeV1({ schemaVersion: 1, digest: value.scope.digest, body: value.scope.body });
  const contextPack = validateContextPackV1({ schemaVersion: 1, digest: value.contextPack.digest, body: value.contextPack.body });
  if (!intake.success || digestJson(intake.data.body) !== intake.data.digest
    || !assessment.ok || !scope.ok || !contextPack.ok) throw new Error("ROUTING_TASK_EVIDENCE_INTEGRITY_FAILED");

  const refs = input.routing.inputRefs;
  if (intake.data.digest !== refs.intakeDigest || assessment.assessment.digest !== refs.assessmentDigest
    || scope.scope.digest !== refs.scopeDigest || value.scope.scopeId !== refs.scopeId
    || scope.scope.body.workspaceId !== value.workspaceId || scope.scope.body.runId !== value.runId
    || scope.scope.body.laneId !== value.laneId || scope.scope.body.stageGeneration !== stageGeneration
    || scope.scope.body.mode !== value.mode || scope.scope.body.lane !== value.lane
    || String(scope.scope.body.membershipEpoch) !== value.scope.membershipEpoch
    || contextPack.pack.digest !== refs.packDigest || value.contextPack.packId !== refs.packId
    || assessment.assessment.body.intakeDigest !== intake.data.digest
    || scope.scope.body.intakeDigest !== intake.data.digest
    || scope.scope.body.assessmentDigest !== assessment.assessment.digest
    || contextPack.pack.body.intakeDigest !== intake.data.digest
    || contextPack.pack.body.assessmentDigest !== assessment.assessment.digest
    || contextPack.pack.body.scopeDigest !== scope.scope.digest
    || contextPack.pack.body.policyRevision !== scope.scope.body.policyRevision
    || contextPack.pack.body.lane !== value.lane
    || contextPack.pack.body.disposition !== value.contextPack.disposition) {
    throw new Error("ROUTING_TASK_EVIDENCE_LINEAGE_MISMATCH");
  }

  const taskStrata = input.routing.candidates.map((candidate) => {
    const derived = deriveRouteTaskStratumV1({
      plan: { schemaVersion: 1, digest: candidate.digest, body: candidate.body,
        resourceUpperBound: candidate.resourceUpperBound },
      assessmentBody: assessment.assessment.body,
      intake: intake.data,
      contextPack: contextPack.pack,
    });
    if (!derived.ok) throw new Error("ROUTING_TASK_STRATUM_UNAVAILABLE");
    return { candidateId: candidate.candidateId, planDigest: candidate.digest, value: derived.value };
  });
  const outputSchemaSnapshots: VerifiedRoutingTaskEvidenceV1["outputSchemaSnapshots"] = [];
  for (const candidate of input.routing.candidates) {
    const plan = PlanCandidateV1.safeParse({ schemaVersion: 1, digest: candidate.digest,
      body: candidate.body, resourceUpperBound: candidate.resourceUpperBound });
    if (!plan.success) throw new Error("ROUTING_OUTPUT_SCHEMA_PLAN_INVALID");
    if (!plan.data.body.nodes.some((node) => node.inputs.some((item) => item.kind === "edge"))) continue;
    const snapshot = await readRoutingPlanOutputSchemasV1({
      pool: input.pool,
      workerId: input.workerId,
      claim: claim.data,
      candidateId: candidate.candidateId,
      plan: plan.data,
    });
    outputSchemaSnapshots.push({ candidateId: candidate.candidateId, planDigest: candidate.digest, snapshot });
  }

  const baseEvidence = {
    workspaceId: value.workspaceId, runId: value.runId, laneId: value.laneId,
    routingJobId: value.routingJobId, stageGeneration, fence: value.fence,
    mode: value.mode, lane: value.lane, intake: intake.data,
    assessment: assessment.assessment, scope: scope.scope, contextPack: contextPack.pack,
    taskStrata, outputSchemaSnapshots,
    futureInputPromptBounds: [] as VerifiedRoutingTaskEvidenceV1["futureInputPromptBounds"],
  };
  const futureInputPromptBounds: VerifiedRoutingTaskEvidenceV1["futureInputPromptBounds"] = [];
  for (const candidate of input.routing.candidates) {
    const plan = PlanCandidateV1.safeParse({ schemaVersion: 1, digest: candidate.digest,
      body: candidate.body, resourceUpperBound: candidate.resourceUpperBound });
    if (!plan.success) throw new Error("ROUTING_OUTPUT_SCHEMA_PLAN_INVALID");
    const dependentModelNodes = plan.data.body.nodes.filter((node) => node.kind === "generate"
      && node.inputs.some((item) => item.kind === "edge"));
    if (dependentModelNodes.length === 0) continue;
    const snapshot = outputSchemaSnapshots.find((item) => item.candidateId === candidate.candidateId
      && item.planDigest === candidate.digest)?.snapshot;
    if (!snapshot) throw new Error("ROUTING_OUTPUT_SCHEMA_SNAPSHOT_UNAVAILABLE");
    for (const node of dependentModelNodes) {
      if (input.signal.aborted) throw new Error("ROUTING_FUTURE_INPUT_BOUND_ABORTED");
      const fragments = await readRoutingNodeFragmentsV1({ pool: input.pool, workerId: input.workerId,
        evidence: baseEvidence, plan: plan.data, nodeId: node.id, signal: input.signal });
      const edgeKeys = new Set(node.inputs.filter((item) => item.kind === "edge")
        .map((item) => `${item.producerId}\0${item.port}`));
      const outputBounds = snapshot.outputs.filter((item) => edgeKeys.has(`${item.producerNodeId}\0${item.port}`))
        .map(({ producerNodeId, port, schemaRef, schemaRevisionId, schemaRevision, schemaDigest, maxMaterializedBytes }) => ({
          producerNodeId, port, schemaRef, schemaRevisionId, schemaRevision, schemaDigest, maxMaterializedBytes,
        }));
      const bounded = renderExecutionTextPromptBoundOnlyV1({
        candidateId: candidate.candidateId,
        schemaSnapshotDigest: snapshot.digest,
        promptInput: { schemaVersion: 1, intake: intake.data, assessment: assessment.assessment,
          scope: scope.scope, contextPack: contextPack.pack, plan: plan.data, nodeId: node.id,
          verifiedFragments: fragments },
        outputBounds,
      });
      if (!bounded.ok) throw new Error(`ROUTING_FUTURE_INPUT_BYTE_BOUND_${bounded.reason}`);
      futureInputPromptBounds.push({ candidateId: candidate.candidateId, planDigest: candidate.digest,
        nodeId: node.id, bound: bounded.bound });
    }
  }
  return { ...baseEvidence, futureInputPromptBounds };
}
