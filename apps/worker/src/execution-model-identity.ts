import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1 } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
  routeBindingId: z.uuid(), routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  runId: z.uuid(), laneId: z.uuid(), stageGeneration: z.number().int().min(1), nodeId: z.string().min(1),
  leaseFence: z.string(), deploymentRevisionId: z.uuid(), providerId: z.uuid(), modelIdentityId: z.uuid(),
  requestedModelId: z.string().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
});

/** Resolve requested model identity from the pinned deployment under the live execution lease. */
export async function readExecutionModelIdentitySourceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || claim.data.executionKind !== "model"
    || nodeInputs.data.executionKind !== "model" || input.workerId !== nodeInputs.data.leaseOwner
    || claim.data.workspaceId !== nodeInputs.data.workspaceId
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.routeDecisionId !== nodeInputs.data.routeDecisionId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration
    || claim.data.nodeId !== nodeInputs.data.nodeId || claim.data.leaseFence !== nodeInputs.data.leaseFence) {
    throw new Error("EXECUTION_MODEL_IDENTITY_SCOPE_INVALID");
  }
  const result = await input.pool.query<{ source: unknown }>(
    "select private.read_execution_model_identity_source($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const source = SourceV1.safeParse(result.rows[0]?.source);
  const node = nodeInputs.data.routeBinding.nodes.find((item) => item.nodeId === claim.data.nodeId);
  if (!source.success || !node || node.executionKind !== "model"
    || !node.deploymentRevisionId || source.data.workerId !== input.workerId
    || source.data.workspaceId !== claim.data.workspaceId
    || source.data.executionJobId !== claim.data.executionJobId
    || source.data.routeBindingId !== claim.data.routeBindingId
    || source.data.routeBindingDigest !== nodeInputs.data.routeBindingDigest
    || source.data.runId !== claim.data.runId || source.data.laneId !== claim.data.laneId
    || source.data.stageGeneration !== claim.data.stageGeneration || source.data.nodeId !== claim.data.nodeId
    || source.data.leaseFence !== claim.data.leaseFence
    || source.data.deploymentRevisionId !== node.deploymentRevisionId) {
    throw new Error("EXECUTION_MODEL_IDENTITY_SOURCE_MISMATCH");
  }
  return source.data;
}
