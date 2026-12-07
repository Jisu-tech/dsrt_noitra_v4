import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  LocalOperationDefinitionV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { LOCAL_OPERATION_IMPLEMENTATION_DIGESTS_V1 } from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const LocalProofV1 = z.strictObject({
  schemaVersion: z.literal(1), routeRevision: z.string().min(1).max(128),
  adapterRevision: z.string().min(1).max(128), recipeRevision: z.string().min(1).max(128),
  taskStratumDigest: Digest, implementationDigest: Digest, conformanceStudyDigest: Digest,
  evaluatorRevision: z.string().min(1).max(128), evaluatedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(), revocationEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  digest: Digest,
});
const OutputSourceV1 = z.strictObject({
  port: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  schemaRef: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  schemaRevision: z.string().min(1).max(128), schemaDigest: Digest,
  schemaBody: z.record(z.string(), z.unknown()), canonicalBody: z.string().min(1).max(32768),
});
const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
  routeBindingId: z.uuid(), routeBindingDigest: Digest, runId: z.uuid(), laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647), nodeId: z.string().min(1).max(128),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), planDigest: Digest,
  routeOptionId: z.string().min(1).max(128), localControlEpoch: z.string().regex(/^[1-9][0-9]{0,15}$/),
  qualificationDigest: Digest, qualification: LocalProofV1.omit({ digest: true }),
  recipeStepRef: z.string().min(1).max(192), recipeStepDigest: Digest,
  recipeStepBody: z.record(z.string(), z.unknown()), recipeStepCanonicalBody: z.string().min(1).max(16384),
  operation: LocalOperationDefinitionV1, outputs: z.array(OutputSourceV1).min(1).max(16),
});

/** Resolve the operation and approved schemas only through the current local-node SQL lease. */
export async function readExecutionNodeLocalOperationSourceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || claim.data.executionKind !== "local"
    || nodeInputs.data.executionKind !== "local" || input.workerId !== nodeInputs.data.leaseOwner
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.workspaceId !== nodeInputs.data.workspaceId || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration || claim.data.nodeId !== nodeInputs.data.nodeId
    || claim.data.leaseFence !== nodeInputs.data.leaseFence || Date.parse(nodeInputs.data.leaseUntilUtc) <= Date.now()) {
    throw new Error("EXECUTION_LOCAL_OPERATION_SOURCE_SCOPE_INVALID");
  }
  const plan = PlanCandidateV1.safeParse((nodeInputs.data.routeDecisionInput as { plan?: unknown } | null)?.plan);
  const node = plan.success ? plan.data.body.nodes.find((item) => item.id === claim.data.nodeId) : undefined;
  const bindingNode = nodeInputs.data.routeBinding.nodes.find((item) => item.nodeId === claim.data.nodeId);
  const decisionInput = z.object({ taskStratumDigest: Digest, policy: z.object({ currentRevocationEpoch:
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).passthrough(), routes: z.array(z.unknown()) }).passthrough()
    .safeParse(nodeInputs.data.routeDecisionInput);
  const routeOption = decisionInput.success && bindingNode
    ? decisionInput.data.routes.map((item) => z.record(z.string(), z.unknown()).safeParse(item))
      .find((item) => item.success && item.data.optionId === bindingNode.routeOptionId)?.data : undefined;
  const localProof = routeOption ? LocalProofV1.safeParse(routeOption.localProof) : null;
  if (!plan.success || !node || !bindingNode || !decisionInput.success || !routeOption || !localProof?.success
    || digestJson(plan.data.body) !== plan.data.digest || plan.data.digest !== nodeInputs.data.routeBinding.planDigest
    || node.kind !== "assemble" || node.outputs.length !== 1
    || bindingNode.executionKind !== "local" || bindingNode.localControlEpoch === undefined
    || bindingNode.localAdapterProofRef !== localProof.data.digest
    || bindingNode.routeRevision !== localProof.data.routeRevision || bindingNode.adapterRevision !== localProof.data.adapterRevision
    || localProof.data.recipeRevision !== plan.data.body.recipeRevision
    || localProof.data.taskStratumDigest !== decisionInput.data.taskStratumDigest
    || localProof.data.revocationEpoch !== decisionInput.data.policy.currentRevocationEpoch
    || !node.localOperation || localProof.data.implementationDigest
      !== LOCAL_OPERATION_IMPLEMENTATION_DIGESTS_V1[node.localOperation.id]) {
    throw new Error("EXECUTION_LOCAL_OPERATION_ROUTE_PROOF_INVALID");
  }
  const proofBody = { ...localProof.data } as Record<string, unknown>;
  delete proofBody.digest;
  if (digestJson(proofBody) !== localProof.data.digest || Date.parse(localProof.data.validUntilUtc) <= Date.now()) {
    throw new Error("EXECUTION_LOCAL_OPERATION_ROUTE_PROOF_INVALID");
  }

  const result = await input.pool.query<{ source?: unknown }>(
    "select private.read_execution_node_local_operation_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const source = SourceV1.safeParse(result.rows[0]?.source);
  if (!source.success) throw new Error("EXECUTION_LOCAL_OPERATION_SOURCE_INVALID");
  const value = source.data;
  const stepCanonical = canonicalJson(value.recipeStepBody);
  const stepDigest = createHash("sha256").update(value.recipeStepCanonicalBody, "utf8").digest("hex");
  const outputSchemasValid = value.outputs.every((output) => canonicalJson(output.schemaBody) === output.canonicalBody
    && createHash("sha256").update(output.canonicalBody, "utf8").digest("hex") === output.schemaDigest);
  if (value.workerId !== input.workerId || value.workspaceId !== claim.data.workspaceId
    || value.executionJobId !== claim.data.executionJobId || value.routeBindingId !== claim.data.routeBindingId
    || value.routeBindingDigest !== nodeInputs.data.routeBindingDigest || value.runId !== claim.data.runId
    || value.laneId !== claim.data.laneId || value.stageGeneration !== claim.data.stageGeneration
    || value.nodeId !== claim.data.nodeId || value.leaseFence !== claim.data.leaseFence || value.planDigest !== plan.data.digest
    || value.routeOptionId !== bindingNode.routeOptionId || value.localControlEpoch !== String(bindingNode.localControlEpoch)
    || value.qualificationDigest !== localProof.data.digest
    || canonicalJson(value.qualification) !== canonicalJson(proofBody)
    || value.recipeStepRef !== node.recipeStepRef || stepCanonical !== value.recipeStepCanonicalBody
    || stepDigest !== value.recipeStepDigest || value.recipeStepBody.localOperation === undefined
    || canonicalJson(value.recipeStepBody.localOperation) !== canonicalJson(node.localOperation)
    || canonicalJson(value.operation) !== canonicalJson(node.localOperation)
    || value.outputs.length !== node.outputs.length || !outputSchemasValid
    || value.outputs.some((output) => !node.outputs.some((item) => item.port === output.port && item.schemaRef === output.schemaRef))) {
    throw new Error("EXECUTION_LOCAL_OPERATION_SOURCE_BINDING_INVALID");
  }
  return value;
}
