import type { Pool } from "pg";
import {
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  LocalOperationDefinitionV1,
  PlanCandidateV1,
  EXECUTION_MAX_OUTPUT_BYTES_V1,
} from "@noitra/contracts/v1";
import { canonicalJson, digestJson } from "@noitra/admission";
import { executeLocalOperationV1, sealExecutionNodeArtifactV1 } from "@noitra/execution";
import { deriveExecutionNodeArtifactIdsV1 } from "./execution-node-artifact-identity.js";
import type { ExecutionNodeQueueQueryV1 } from "./execution-node-queue.js";
import { persistExecutionNodeArtifactV1, readExecutionNodeArtifactIdentityV1, readExecutionNodePredecessorArtifactsV1,
  selectExecutionNodeDirectPredecessorsV1 } from "./execution-node-artifact-persistence.js";
import { readExecutionNodePredecessorOutputBytesV1, stageAndVerifyExecutionNodeArtifactObjectsV1 } from "./storage-broker.js";
import { readExecutionNodeLocalOperationSourceV1 } from "./execution-node-local-operation-source.js";
import { validateExecutionOutputBytesAgainstSchemaV2 } from "./execution-output-schema.js";

/** Execute one qualified local operation and persist its schema-validated node artifact. */
export async function persistExecutionNodeLocalOperationV1(input: {
  pool: Pool;
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  signal: AbortSignal;
}): Promise<void> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || claim.data.executionKind !== "local"
    || nodeInputs.data.executionKind !== "local" || input.workerId !== nodeInputs.data.leaseOwner
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.workspaceId !== nodeInputs.data.workspaceId || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration || claim.data.nodeId !== nodeInputs.data.nodeId
    || claim.data.leaseFence !== nodeInputs.data.leaseFence || Date.parse(nodeInputs.data.leaseUntilUtc) <= Date.now()) {
    throw new Error("EXECUTION_LOCAL_OPERATION_SCOPE_INVALID");
  }
  const throwIfAborted = () => {
    if (!input.signal.aborted) return;
    const reasonName = (input.signal.reason as { name?: unknown } | null)?.name;
    throw new Error(reasonName === "TimeoutError"
      ? "EXECUTION_LOCAL_OPERATION_WALL_LIMIT_EXCEEDED" : "EXECUTION_LOCAL_OPERATION_ABORTED");
  };
  throwIfAborted();
  const plan = PlanCandidateV1.safeParse((nodeInputs.data.routeDecisionInput as { plan?: unknown } | null)?.plan);
  const node = plan.success ? plan.data.body.nodes.find((item) => item.id === claim.data.nodeId) : undefined;
  if (!plan.success || digestJson(plan.data.body) !== plan.data.digest || plan.data.digest !== nodeInputs.data.routeBinding.planDigest
    || !node || node.kind !== "assemble" || node.outputs.length !== 1 || !node.localOperation
    || canonicalJson(node) !== canonicalJson(nodeInputs.data.planNode)) {
    throw new Error("EXECUTION_LOCAL_OPERATION_PLAN_INVALID");
  }

  const source = await readExecutionNodeLocalOperationSourceV1({ pool: input.pool,
    workerId: input.workerId, claim: input.claim, nodeInputs: input.nodeInputs });
  throwIfAborted();
  const operation = LocalOperationDefinitionV1.safeParse(source.operation);
  if (!operation.success || canonicalJson(operation.data) !== canonicalJson(node.localOperation)
    || source.outputs.length !== 1 || source.outputs[0]!.port !== node.outputs[0]!.port
    || source.outputs[0]!.schemaRef !== node.outputs[0]!.schemaRef) {
    throw new Error("EXECUTION_LOCAL_OPERATION_SOURCE_MISMATCH");
  }

  const predecessorLineage = await readExecutionNodePredecessorArtifactsV1({ query: input.query,
    workerId: input.workerId, claim: input.claim, nodeInputs: input.nodeInputs });
  throwIfAborted();
  const predecessorArtifacts = selectExecutionNodeDirectPredecessorsV1({ plan: plan.data,
    nodeId: claim.data.nodeId, lineage: predecessorLineage });
  const predecessorOutputBytes = new Map<string, Uint8Array>();
  for (const edge of node.inputs.filter((item) => item.kind === "edge")) {
    throwIfAborted();
    const artifact = predecessorArtifacts.find((item) => item.body.nodeId === edge.producerId);
    if (!artifact) throw new Error("EXECUTION_LOCAL_PREDECESSOR_ARTIFACT_MISSING");
    const bytes = await readExecutionNodePredecessorOutputBytesV1({ pool: input.pool, artifact,
      plan: plan.data, consumerNodeId: claim.data.nodeId, port: edge.port });
    throwIfAborted();
    predecessorOutputBytes.set(`${edge.producerId}\u0000${edge.port}`, bytes);
  }
  throwIfAborted();
  const result = executeLocalOperationV1({ operation: source.operation, plan: plan.data,
    nodeId: claim.data.nodeId, predecessorArtifacts, inputBytesByEdge: predecessorOutputBytes,
    maxOutputBytes: Math.min(node.limits.maxMaterializedBytes, EXECUTION_MAX_OUTPUT_BYTES_V1) });
  throwIfAborted();
  if (!result.ok) throw new Error(`EXECUTION_LOCAL_OPERATION_${result.reason}`);
  const schema = source.outputs[0]!;
  const identity = await readExecutionNodeArtifactIdentityV1({ query: input.query,
    workerId: input.workerId, claim: input.claim });
  const ids = deriveExecutionNodeArtifactIdsV1({ executionJobId: identity.executionJobId,
    nodeId: identity.nodeId, outputPorts: [schema.port] });
  const validation = validateExecutionOutputBytesAgainstSchemaV2({ schemaDigest: schema.schemaDigest,
    schemaBody: schema.schemaBody, bytes: result.bytes });
  if (validation.status !== "valid" || validation.declaredMediaType !== result.mediaType || !validation.schemaValidation) {
    throw new Error("EXECUTION_LOCAL_OUTPUT_SCHEMA_VALIDATION_FAILED");
  }

  const artifact = sealExecutionNodeArtifactV1({
    scope: {
      artifactId: ids.artifactId, workspaceId: claim.data.workspaceId, runId: claim.data.runId,
      laneId: claim.data.laneId, routeBindingId: claim.data.routeBindingId,
      stageGeneration: claim.data.stageGeneration, executionJobId: claim.data.executionJobId,
      nodeId: claim.data.nodeId, createdAtUtc: identity.createdAtUtc,
    },
    plan: plan.data, predecessorArtifacts,
    outputs: [{ port: schema.port, schemaRef: schema.schemaRef, objectRef: ids.outputObjectRefs.get(schema.port)!,
      declaredMediaType: validation.declaredMediaType,
      schemaValidation: validation.schemaValidation, bytes: result.bytes }],
  });
  if (!artifact) throw new Error("EXECUTION_LOCAL_ARTIFACT_SEAL_FAILED");
  throwIfAborted();
  // Persist the manifest intent first, so every Storage object written below
  // already has a durable, lease-fenced reference for recovery.
  await persistExecutionNodeArtifactV1({ query: input.query, workerId: input.workerId,
    claim: input.claim, nodeInputs: input.nodeInputs, artifact, predecessorArtifacts });
  throwIfAborted();
  await stageAndVerifyExecutionNodeArtifactObjectsV1({ pool: input.pool, artifact, plan: plan.data,
    predecessorArtifacts, outputs: [{ port: schema.port, bytes: result.bytes }], signal: input.signal });
  throwIfAborted();
}
