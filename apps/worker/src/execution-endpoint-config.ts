import type { Pool } from "pg";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, ExecutionProviderEndpointSourceV1 } from "@noitra/contracts/v1";
import { buildVerifiedProviderEndpointConfigV1 } from "@noitra/execution";
import { z } from "zod";

/** Read and verify the quote-pinned endpoint while the model-node lease is current. */
export async function readExecutionProviderEndpointConfigV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || !z.uuid().safeParse(input.workerId).success
    || claim.data.executionKind !== "model" || nodeInputs.data.executionKind !== "model"
    || claim.data.workspaceId !== nodeInputs.data.workspaceId
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration
    || claim.data.nodeId !== nodeInputs.data.nodeId || claim.data.leaseFence !== nodeInputs.data.leaseFence
    || input.workerId !== nodeInputs.data.leaseOwner) {
    throw new Error("EXECUTION_ENDPOINT_SOURCE_SCOPE_INVALID");
  }

  const node = nodeInputs.data.routeBinding.nodes.find((item) => item.nodeId === claim.data.nodeId);
  if (!node || node.executionKind !== "model" || !node.deploymentRevisionId) {
    throw new Error("EXECUTION_ENDPOINT_NODE_BINDING_INVALID");
  }

  const result = await input.pool.query<{ source: unknown }>(
    "select private.read_execution_provider_endpoint_source($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const source = ExecutionProviderEndpointSourceV1.safeParse(result.rows[0]?.source);
  if (!source.success || source.data.workerId !== input.workerId
    || source.data.workspaceId !== claim.data.workspaceId
    || source.data.executionJobId !== claim.data.executionJobId
    || source.data.routeBindingId !== claim.data.routeBindingId
    || source.data.routeBindingDigest !== nodeInputs.data.routeBindingDigest
    || source.data.runId !== claim.data.runId || source.data.laneId !== claim.data.laneId
    || source.data.stageGeneration !== claim.data.stageGeneration || source.data.nodeId !== claim.data.nodeId
    || source.data.leaseFence !== claim.data.leaseFence
    || source.data.deploymentRevisionId !== node.deploymentRevisionId) {
    throw new Error("EXECUTION_ENDPOINT_SOURCE_MISMATCH");
  }

  const endpoint = buildVerifiedProviderEndpointConfigV1({
    registryConfig: source.data.registryConfig,
    expectedProviderId: source.data.registryConfig.providerId,
    expectedConfigKey: source.data.registryConfig.configKey,
    expectedConfigDigest: source.data.registryConfig.configDigest,
  });
  if (!endpoint.ok) throw new Error(`EXECUTION_ENDPOINT_CONFIG_REJECTED_${endpoint.reason}`);

  return {
    source: source.data,
    endpointConfig: endpoint.endpointConfig,
  };
}
