import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ExecutionNodeArtifactV1,
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  ExecutionCandidateArtifactV1,
  ExecutionRequestProofV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { selectExecutionNodeDirectPredecessorArtifactsV1, verifyExecutionNodeArtifactLineageV1,
  verifyExecutionNodeArtifactManifestV1, verifyExecutionRequestProofV1 } from "@noitra/execution";
import { z } from "zod";
import type { ExecutionNodeQueueQueryV1 } from "./execution-node-queue.js";

const PersistReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), artifactId: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/),
  persisted: z.literal(true), replayed: z.boolean(),
});
const PredecessorReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), executionJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  artifacts: z.array(ExecutionNodeArtifactV1).max(15),
});
const ArtifactIdentityReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), executionJobId: z.uuid(), nodeId: z.string().min(1).max(128),
  createdAtUtc: z.iso.datetime(),
});

/** Read immutable artifact identity only while the supplied node lease is current. */
export async function readExecutionNodeArtifactIdentityV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) {
    throw new Error("EXECUTION_NODE_ARTIFACT_IDENTITY_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.read_execution_node_artifact_identity_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as identity",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const identity = ArtifactIdentityReceiptV1.safeParse(result.rows[0]?.identity);
  if (!identity.success || identity.data.executionJobId !== claim.data.executionJobId
    || identity.data.nodeId !== claim.data.nodeId) {
    throw new Error("EXECUTION_NODE_ARTIFACT_IDENTITY_RECEIPT_INVALID");
  }
  return identity.data;
}

/** Record the exact node manifest under its current SQL lease fence before staging output bytes. */
export async function persistExecutionNodeArtifactV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  artifact: unknown;
  predecessorArtifacts: unknown[];
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const artifact = ExecutionNodeArtifactV1.safeParse(input.artifact);
  if (!claim.success || !nodeInputs.success || !artifact.success || !Array.isArray(input.predecessorArtifacts)
    || !z.uuid().safeParse(input.workerId).success
    || !["local", "model"].includes(nodeInputs.data.executionKind)
    || input.workerId !== nodeInputs.data.leaseOwner || Date.parse(nodeInputs.data.leaseUntilUtc) <= Date.now()
    || nodeInputs.data.executionJobId !== claim.data.executionJobId
    || nodeInputs.data.leaseFence !== claim.data.leaseFence
    || nodeInputs.data.routeBindingId !== claim.data.routeBindingId
    || nodeInputs.data.nodeId !== claim.data.nodeId || nodeInputs.data.executionKind !== claim.data.executionKind) {
    throw new Error("EXECUTION_NODE_ARTIFACT_PERSIST_REQUEST_INVALID");
  }
  const decisionInput = z.object({ plan: PlanCandidateV1 }).passthrough().safeParse(nodeInputs.data.routeDecisionInput);
  if (!decisionInput.success || !verifyExecutionNodeArtifactManifestV1({
    artifact: artifact.data, plan: decisionInput.data.plan,
    predecessorArtifacts: input.predecessorArtifacts,
  })) throw new Error("EXECUTION_NODE_ARTIFACT_LINEAGE_INVALID");

  const body = artifact.data.body;
  if (body.workspaceId !== claim.data.workspaceId || body.runId !== claim.data.runId
    || body.laneId !== claim.data.laneId || body.routeBindingId !== claim.data.routeBindingId
    || body.stageGeneration !== claim.data.stageGeneration || body.executionJobId !== claim.data.executionJobId
    || body.nodeId !== claim.data.nodeId || body.planDigest !== decisionInput.data.plan.digest
    || digestJson(body) !== artifact.data.digest) throw new Error("EXECUTION_NODE_ARTIFACT_SCOPE_MISMATCH");

  const result = await input.query(
    "select private.persist_execution_node_artifact_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb,$6::bytea) as artifact",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence,
      artifact.data, Buffer.from(canonicalJson(body), "utf8")],
  );
  const receipt = PersistReceiptV1.safeParse(result.rows[0]?.artifact);
  if (!receipt.success || receipt.data.artifactId !== body.artifactId
    || receipt.data.digest !== artifact.data.digest) throw new Error("EXECUTION_NODE_ARTIFACT_PERSIST_RECEIPT_INVALID");
  return receipt.data;
}

/** Read exact predecessor manifests via the current-lease RPC before loading their Storage bytes. */
export async function readExecutionNodePredecessorArtifactsV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  signal?: AbortSignal;
}) {
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("EXECUTION_NODE_PREDECESSOR_READ_ABORTED");
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || !z.uuid().safeParse(input.workerId).success
    || input.workerId !== nodeInputs.data.leaseOwner || Date.parse(nodeInputs.data.leaseUntilUtc) <= Date.now()
    || nodeInputs.data.executionJobId !== claim.data.executionJobId
    || nodeInputs.data.leaseFence !== claim.data.leaseFence
    || nodeInputs.data.nodeId !== claim.data.nodeId || nodeInputs.data.executionKind !== claim.data.executionKind) {
    throw new Error("EXECUTION_NODE_PREDECESSOR_READ_REQUEST_INVALID");
  }
  const decisionInput = z.object({ plan: PlanCandidateV1 }).passthrough().safeParse(nodeInputs.data.routeDecisionInput);
  if (!decisionInput.success || digestJson(decisionInput.data.plan.body) !== decisionInput.data.plan.digest) {
    throw new Error("EXECUTION_NODE_PLAN_INVALID");
  }
  const node = decisionInput.data.plan.body.nodes.find((candidate) => candidate.id === claim.data.nodeId);
  if (!node) throw new Error("EXECUTION_NODE_PLAN_NODE_MISSING");
  const result = await input.query(
    "select private.read_execution_node_predecessor_artifacts_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as artifacts",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("EXECUTION_NODE_PREDECESSOR_READ_ABORTED");
  const receipt = PredecessorReceiptV1.safeParse(result.rows[0]?.artifacts);
  if (!receipt.success || receipt.data.executionJobId !== claim.data.executionJobId
    || receipt.data.leaseFence !== claim.data.leaseFence) throw new Error("EXECUTION_NODE_PREDECESSOR_RECEIPT_INVALID");
  const expectedEdges = node.inputs.filter((port) => port.kind === "edge")
    .map((port) => `${port.producerId}\u0000${port.port}`).sort();
  const actualEdges = receipt.data.artifacts.flatMap((artifact) => artifact.body.outputs
    .map((output) => `${artifact.body.nodeId}\u0000${output.port}`)).filter((key) => expectedEdges.includes(key)).sort();
  if (JSON.stringify(expectedEdges) !== JSON.stringify(actualEdges)
    || receipt.data.artifacts.some((artifact) => digestJson(artifact.body) !== artifact.digest
      || artifact.body.workspaceId !== claim.data.workspaceId || artifact.body.runId !== claim.data.runId
      || artifact.body.laneId !== claim.data.laneId
      || artifact.body.planDigest !== decisionInput.data.plan.digest)) {
    throw new Error("EXECUTION_NODE_PREDECESSOR_LINEAGE_INVALID");
  }
  const lineage = verifyExecutionNodeArtifactLineageV1({ plan: decisionInput.data.plan,
    nodeId: claim.data.nodeId, artifacts: receipt.data.artifacts });
  if (!lineage) throw new Error("EXECUTION_NODE_PREDECESSOR_LINEAGE_INVALID");
  return lineage;
}

/** Resolve only immediate parents after the complete returned ancestry has verified. */
export function selectExecutionNodeDirectPredecessorsV1(input: {
  plan: unknown;
  nodeId: string;
  lineage: unknown[];
}) {
  const predecessors = selectExecutionNodeDirectPredecessorArtifactsV1({
    plan: input.plan, nodeId: input.nodeId, artifacts: input.lineage,
  });
  if (!predecessors) throw new Error("EXECUTION_NODE_PREDECESSOR_LINEAGE_INVALID");
  return predecessors;
}

/** Read the latest schema-validated model candidate under the exact active node lease. */
export async function readExecutionNodeCandidateV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  signal?: AbortSignal;
}) {
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("EXECUTION_NODE_CANDIDATE_READ_ABORTED");
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || claim.data.executionKind !== "model"
    || nodeInputs.data.executionKind !== "model" || !z.uuid().safeParse(input.workerId).success
    || input.workerId !== nodeInputs.data.leaseOwner || Date.parse(nodeInputs.data.leaseUntilUtc) <= Date.now()
    || nodeInputs.data.executionJobId !== claim.data.executionJobId
    || nodeInputs.data.leaseFence !== claim.data.leaseFence
    || nodeInputs.data.nodeId !== claim.data.nodeId) throw new Error("EXECUTION_NODE_CANDIDATE_READ_REQUEST_INVALID");
  const result = await input.query(
    "select private.read_execution_node_candidate_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as candidate",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("EXECUTION_NODE_CANDIDATE_READ_ABORTED");
  const receipt = z.strictObject({ schemaVersion: z.literal(1), executionJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), attemptId: z.uuid(),
    requestProof: ExecutionRequestProofV1, candidateManifest: ExecutionCandidateArtifactV1 })
    .safeParse(result.rows[0]?.candidate);
  if (!receipt.success || receipt.data.executionJobId !== claim.data.executionJobId
    || receipt.data.leaseFence !== claim.data.leaseFence
    || receipt.data.attemptId !== receipt.data.requestProof.attemptId
    || receipt.data.attemptId !== receipt.data.candidateManifest.body.attemptId
    || receipt.data.candidateManifest.body.requestProofDigest !== receipt.data.requestProof.digest
    || receipt.data.requestProof.workspaceId !== claim.data.workspaceId
    || receipt.data.requestProof.runId !== claim.data.runId
    || receipt.data.requestProof.laneId !== claim.data.laneId
    || receipt.data.requestProof.nodeId !== claim.data.nodeId
    || receipt.data.requestProof.bindingGeneration !== claim.data.stageGeneration
    || !verifyExecutionRequestProofV1(receipt.data.requestProof)
    || receipt.data.candidateManifest.digest !== digestJson(receipt.data.candidateManifest.body)) {
    throw new Error("EXECUTION_NODE_CANDIDATE_READ_RECEIPT_INVALID");
  }
  return receipt.data;
}
