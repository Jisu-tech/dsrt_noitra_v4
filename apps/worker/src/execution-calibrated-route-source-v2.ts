import { digestJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1 } from "@noitra/contracts/v1";
import { FutureInputTokenFitEvidenceV1, RouteCostEnvelopeV2, RouteTokenFitEvidenceV2 } from "@noitra/contracts/v2";
import {
  CalibratedRouteSearchDecisionV2,
  CalibratedRouteSearchInputV2,
  verifyCalibratedRouteSearchDecisionV2,
} from "@noitra/planning";
import type { Pool } from "pg";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
  routeBindingId: z.uuid(), routeDecisionId: z.uuid(), routeBindingDigest: Digest,
  runId: z.uuid(), laneId: z.uuid(), stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: z.string().min(1).max(128), leaseFence: z.string(),
  selection: z.strictObject({
    searchInput: z.unknown(), searchInputDigest: Digest,
    decision: z.unknown(), decisionDigest: Digest,
    binding: z.unknown(), bindingDigest: Digest,
    tokenFitEvidenceDigests: z.array(Digest).max(1024), costEnvelopeDigests: z.array(Digest).max(1024),
  }),
});

/** Read the route-time V2 request/fit tuple while the model-node lease is current. */
export async function readExecutionCalibratedRouteSourceV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || !z.uuid().safeParse(input.workerId).success
    || claim.data.executionKind !== "model" || nodeInputs.data.executionKind !== "model"
    || input.workerId !== nodeInputs.data.leaseOwner
    || claim.data.workspaceId !== nodeInputs.data.workspaceId
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.routeDecisionId !== nodeInputs.data.routeDecisionId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration
    || claim.data.nodeId !== nodeInputs.data.nodeId || claim.data.leaseFence !== nodeInputs.data.leaseFence) {
    throw new Error("EXECUTION_CALIBRATED_ROUTE_SCOPE_INVALID");
  }

  const result = await input.pool.query<{ source: unknown }>(
    "select private.read_execution_calibrated_route_source_v2($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const source = SourceV1.safeParse(result.rows[0]?.source);
  if (!source.success) throw new Error("EXECUTION_CALIBRATED_ROUTE_SOURCE_INVALID");
  const value = source.data;
  const allocation = nodeInputs.data.routeBinding;
  if (value.workerId !== input.workerId || value.workspaceId !== claim.data.workspaceId
    || value.executionJobId !== claim.data.executionJobId || value.routeBindingId !== claim.data.routeBindingId
    || value.routeDecisionId !== claim.data.routeDecisionId || value.routeBindingDigest !== nodeInputs.data.routeBindingDigest
    || value.runId !== claim.data.runId || value.laneId !== claim.data.laneId
    || value.stageGeneration !== claim.data.stageGeneration || value.nodeId !== claim.data.nodeId
    || value.leaseFence !== claim.data.leaseFence || allocation.digest !== value.routeBindingDigest) {
    throw new Error("EXECUTION_CALIBRATED_ROUTE_SOURCE_SCOPE_MISMATCH");
  }

  const searchInput = CalibratedRouteSearchInputV2.safeParse(value.selection.searchInput);
  const decision = CalibratedRouteSearchDecisionV2.safeParse(value.selection.decision);
  const bindingValue = value.selection.binding && typeof value.selection.binding === "object"
    && !Array.isArray(value.selection.binding) ? value.selection.binding as Record<string, unknown> : null;
  const { digest: bindingDigest, ...bindingBody } = bindingValue ?? {};
  if (!searchInput.success || !decision.success
    || digestJson(searchInput.data) !== value.selection.searchInputDigest
    || decision.data.inputDigest !== value.selection.searchInputDigest
    || decision.data.digest !== value.selection.decisionDigest
    || bindingValue === null || bindingDigest !== value.selection.bindingDigest
    || digestJson(bindingBody) !== value.selection.bindingDigest
    || decision.data.digest !== bindingValue.calibratedRouteDecisionDigest
    || !Array.isArray(value.selection.tokenFitEvidenceDigests)
    || digestJson([...value.selection.tokenFitEvidenceDigests].sort()) !== digestJson(decision.data.tokenFitEvidenceDigests)
    || digestJson([...value.selection.costEnvelopeDigests].sort()) !== digestJson(decision.data.costEnvelopeDigests)) {
    throw new Error("EXECUTION_CALIBRATED_ROUTE_EVIDENCE_INVALID");
  }
  const verified = verifyCalibratedRouteSearchDecisionV2({ ...decision.data, ok: true }, searchInput.data);
  if (!verified || verified.digest !== decision.data.digest
    || digestJson(bindingBody.allocationBinding) !== digestJson(allocation)) {
    throw new Error("EXECUTION_CALIBRATED_ROUTE_DECISION_INVALID");
  }

  const assignment = decision.data.routeDecision.assignments.find((item) => item.nodeId === claim.data.nodeId);
  const route = assignment && searchInput.data.routeInput.routes.find((item) => item.optionId === assignment.optionId);
  const requestBinding = assignment && searchInput.data.requestBindings.find((item) => item.optionId === assignment.optionId);
  if (!requestBinding) throw new Error("EXECUTION_ROUTE_REQUEST_BINDING_UNAVAILABLE");
  const exactBinding = "requestPayloadDigest" in requestBinding;
  const futureBound = exactBinding ? undefined : searchInput.data.routeInput.futureInputBounds
    ?.find((item) => item.nodeId === requestBinding.nodeId)?.bound;
  const fitEvidence = searchInput.data.tokenFitEvidence.find((item) => exactBinding
    ? "requestPayloadDigest" in item && item.nodeId === requestBinding.nodeId
      && item.routeRevision === requestBinding.routeRevision && item.adapterRevision === requestBinding.adapterRevision
      && item.deploymentRevisionId === requestBinding.deploymentRevisionId
      && item.requestPayloadDigest === requestBinding.requestPayloadDigest
    : "futureInputBoundDigest" in item && item.futureInputBoundDigest === requestBinding.futureInputBoundDigest);
  const costEnvelope = assignment && searchInput.data.costEnvelopes.find((item) => item.optionId === assignment.optionId);
  const boundNode = allocation.nodes.find((item) => item.nodeId === claim.data.nodeId);
  const checkedExactFit = fitEvidence && RouteTokenFitEvidenceV2.safeParse(fitEvidence);
  const checkedFutureFit = fitEvidence && FutureInputTokenFitEvidenceV1.safeParse(fitEvidence);
  const checkedCost = costEnvelope && RouteCostEnvelopeV2.safeParse(costEnvelope);
  const fitValid = exactBinding
    ? checkedExactFit?.success === true
      && requestBinding.requestPayloadDigest === checkedExactFit.data.requestPayloadDigest
      && requestBinding.profileDigest === checkedExactFit.data.profileDigest
      && requestBinding.tokenizerRevision === checkedExactFit.data.tokenizerRevision
      && checkedCost?.success === true && checkedCost.data.tokenFitEvidenceDigest === checkedExactFit.data.digest
    : checkedFutureFit?.success === true && futureBound !== undefined
      && requestBinding.futureInputBoundDigest === futureBound.digest
      && checkedFutureFit.data.futureInputBoundDigest === futureBound.digest
      && checkedFutureFit.data.profileDigest === requestBinding.profileDigest
      && checkedFutureFit.data.tokenizerRevision === requestBinding.tokenizerRevision
      && checkedFutureFit.data.routeRevision === requestBinding.routeRevision
      && checkedFutureFit.data.adapterRevision === requestBinding.adapterRevision
      && checkedFutureFit.data.deploymentRevisionId === requestBinding.deploymentRevisionId
      && checkedCost?.success === true && checkedCost.data.tokenFitEvidenceDigest === checkedFutureFit.data.digest;
  const checkedFit = checkedExactFit?.success ? checkedExactFit.data
    : checkedFutureFit?.success ? checkedFutureFit.data : null;
  if (!assignment || !route || !fitValid || !checkedFit || !checkedCost?.success || !boundNode
    || route.executionKind !== "model" || route.nodeId !== claim.data.nodeId
    || requestBinding.nodeId !== claim.data.nodeId || requestBinding.routeBindingDigest !== allocation.digest
    || checkedCost.data.routeBindingDigest !== allocation.digest
    || checkedCost.data.optionId !== assignment.optionId
    || boundNode.executionKind !== "model" || boundNode.routeRevision !== requestBinding.routeRevision
    || boundNode.adapterRevision !== requestBinding.adapterRevision
    || boundNode.deploymentRevisionId !== requestBinding.deploymentRevisionId) {
    throw new Error("EXECUTION_CALIBRATED_ROUTE_NODE_TUPLE_MISMATCH");
  }
  return { searchInput: searchInput.data, decision: decision.data, assignment, route,
    requestBinding, fitEvidence: checkedFit, costEnvelope: checkedCost.data };
}
