import type { Pool } from "pg";
import {
  ExecutionLiveAuthorizationProjectionV1,
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  ExecutionRequestProofV1,
  OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1,
  XAI_RESPONSES_ADAPTER_REVISION_V1,
  COHERE_CHAT_V2_ADAPTER_REVISION_V1,
  MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
} from "@noitra/contracts/v1";
import { canonicalJson } from "@noitra/admission";
import { verifyRouteBindingV1 } from "@noitra/planning";
import { issueExecutionSendPermitV1 } from "./execution-send-permit.js";
import { readExecutionByokAuthorityV1 } from "./execution-byok-authority.js";
import { readExecutionManagedGrantAuthorityV1 } from "./execution-managed-grant-authority.js";
import { readExecutionProviderEndpointConfigV1 } from "./execution-endpoint-config.js";
import { z } from "zod";

/**
 * Read current credential and endpoint sources, then issue the database permit as
 * the final authorization step. No caller-built booleans or permit enter this
 * boundary; the final send-permit consumer rechecks authority before network I/O.
 */
export async function readExecutionLiveAuthorizationProjectionV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  attemptId: string;
  requestProof: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const requestProof = ExecutionRequestProofV1.safeParse(input.requestProof);
  if (!claim.success || !nodeInputs.success || !requestProof.success
    || claim.data.executionKind !== "model" || nodeInputs.data.executionKind !== "model"
    || input.workerId !== nodeInputs.data.leaseOwner || input.attemptId !== requestProof.data.attemptId) {
    throw new Error("EXECUTION_LIVE_AUTHORIZATION_REQUEST_INVALID");
  }

  const job = claim.data;
  const current = nodeInputs.data;
  const proof = requestProof.data;
  const sourceQuery = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ authority?: unknown }> };
  };
  const binding = verifyRouteBindingV1(current.routeBinding);
  const boundNode = binding?.nodes.find((item) => item.nodeId === job.nodeId);
  if (!binding || binding.digest !== current.routeBindingDigest || !boundNode || boundNode.executionKind !== "model"
    || !boundNode.grantRef || job.workspaceId !== current.workspaceId || job.executionJobId !== current.executionJobId
    || job.runId !== current.runId || job.laneId !== current.laneId || job.nodeId !== current.nodeId
    || job.stageGeneration !== current.stageGeneration || job.leaseFence !== current.leaseFence
    || proof.workspaceId !== job.workspaceId || proof.runId !== job.runId || proof.laneId !== job.laneId
    || proof.nodeId !== job.nodeId || proof.bindingGeneration !== job.stageGeneration
    || proof.routeBindingDigest !== binding.digest || proof.credentialSourceKind !== boundNode.credentialSourceKind
    || proof.credentialEpoch !== boundNode.credentialEpoch
    || proof.attemptOrdinal !== job.attempt) {
    throw new Error("EXECUTION_LIVE_AUTHORIZATION_SCOPE_MISMATCH");
  }

  // Both source readers recheck the active run/lane/gate, lease fence, exact
  // attempt, invalidation state, quote-pinned authority and current grant revision.
  // Permit issuance separately checked the held allocation and send policy.
  let authorityCheckedAtUtc: string;
  if (proof.credentialSourceKind === "byok_entitlement") {
    const source = await readExecutionByokAuthorityV1({
      query: sourceQuery,
      workerId: input.workerId,
      claim: job,
      nodeInputs: current,
      attemptId: input.attemptId,
    });
    if (!source.ok || source.authorizationRef !== boundNode.grantRef
      || source.credentialEpoch !== proof.credentialEpoch) {
      throw new Error("EXECUTION_LIVE_BYOK_AUTHORITY_UNAVAILABLE");
    }
    authorityCheckedAtUtc = source.checkedAtUtc;
  } else {
    const source = await readExecutionManagedGrantAuthorityV1({
      query: sourceQuery,
      workerId: input.workerId,
      claim: job,
      nodeInputs: current,
      attemptId: input.attemptId,
    });
    if (!source.ok || source.currentSource.grant.grantId !== boundNode.grantRef
      || source.currentSource.grant.grantEpoch !== proof.credentialEpoch
      || source.currentSource.grant.deploymentRevisionId !== proof.deploymentRevisionId
      || !source.currentSource.grant.allowedOperations.includes(proof.operation)
      || proof.requiredDataClasses.some((classId) => !source.currentSource.grant.allowedDataClasses.includes(classId))) {
      throw new Error("EXECUTION_LIVE_MANAGED_GRANT_AUTHORITY_UNAVAILABLE");
    }
    authorityCheckedAtUtc = source.checkedAtUtc;
  }

  const endpoint = await readExecutionProviderEndpointConfigV1({
    pool: input.pool,
    workerId: input.workerId,
    claim: job,
    nodeInputs: current,
  });
  if (endpoint.source.registryConfig.configDigest !== proof.endpointConfigDigest
    || endpoint.source.registryConfig.providerId !== proof.providerId
    || endpoint.source.deploymentRevisionId !== proof.deploymentRevisionId
    || (proof.adapterRevision === OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "openai_chat_completions_sse_v1")
    || (proof.adapterRevision === FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "fireworks_chat_completions_sse_v1")
    || (proof.adapterRevision === ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "anthropic_messages_sse_v1")
    || (proof.adapterRevision === XAI_RESPONSES_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "xai_responses_sse_v1")
    || (proof.adapterRevision === COHERE_CHAT_V2_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "cohere_chat_v2_sse_v1")
    || (proof.adapterRevision === MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "mistral_chat_completions_sse_v1")
    || (proof.adapterRevision === OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && endpoint.endpointConfig.apiSurface !== "openrouter_chat_completions_sse_v1")
    || (proof.adapterRevision !== OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && proof.adapterRevision !== FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && proof.adapterRevision !== ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1
      && proof.adapterRevision !== XAI_RESPONSES_ADAPTER_REVISION_V1
      && proof.adapterRevision !== COHERE_CHAT_V2_ADAPTER_REVISION_V1
      && proof.adapterRevision !== MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
      && proof.adapterRevision !== OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1)) {
    throw new Error("EXECUTION_LIVE_ENDPOINT_AUTHORITY_MISMATCH");
  }

  const permitQuery = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ receipt?: unknown }> };
  };
  const issued = await issueExecutionSendPermitV1({
    query: permitQuery,
    request: {
      workerId: input.workerId,
      workspaceId: job.workspaceId,
      executionJobId: job.executionJobId,
      leaseFence: job.leaseFence,
      attemptId: input.attemptId,
      requestProofDigest: proof.digest,
    },
  });
  if (issued.outcome !== "issued") throw new Error("EXECUTION_SEND_PERMIT_DENIED");
  const sendPermit = issued.permit;
  if (Date.parse(authorityCheckedAtUtc) > Date.parse(sendPermit.issuedAtUtc)
    || Date.parse(sendPermit.issuedAtUtc) >= Date.parse(sendPermit.expiresAtUtc)
    || Date.parse(sendPermit.expiresAtUtc) > Date.parse(proof.deadlineUtc)) {
    throw new Error("EXECUTION_LIVE_AUTHORIZATION_EXPIRED");
  }

  const projection = ExecutionLiveAuthorizationProjectionV1.safeParse({
    workerId: input.workerId,
    claimFence: job.leaseFence,
    checkedAtUtc: sendPermit.issuedAtUtc,
    runActive: true,
    laneActive: true,
    cancellationRequested: false,
    leaseCurrent: true,
    attemptCurrent: true,
    allocationHeld: true,
    policyAllows: true,
    dataPolicyDigest: proof.dataPolicyDigest,
    dataClassificationDigest: proof.dataClassificationDigest,
    requiredDataClasses: proof.requiredDataClasses,
    allowedDataClasses: boundNode.allowedDataClasses,
    routeCurrent: true,
    endpointAllowed: true,
    adapterRevision: proof.adapterRevision,
    providerId: proof.providerId,
    modelIdentityId: proof.modelIdentityId,
    endpointConfigDigest: endpoint.source.registryConfig.configDigest,
    deploymentRevisionId: endpoint.source.deploymentRevisionId,
    operation: proof.operation,
    credentialSourceKind: proof.credentialSourceKind,
    grantCurrent: true,
    credentialEpoch: proof.credentialEpoch,
  });
  if (!projection.success
    || canonicalJson(projection.data.requiredDataClasses) !== canonicalJson(boundNode.requiredDataClasses)) {
    throw new Error("EXECUTION_LIVE_AUTHORIZATION_PROJECTION_INVALID");
  }
  return {
    permit: sendPermit,
    projection: projection.data,
    endpointConfig: endpoint.endpointConfig,
    registryConfig: endpoint.source.registryConfig,
    endpointSource: endpoint.source,
  };
}
