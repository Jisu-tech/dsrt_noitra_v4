import {
  ByokRouteAuthoritySourceV1,
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  ExecutionRequestProofV1,
  RouteQuoteAuthoritySourceV1,
} from "@noitra/contracts/v1";
import { canonicalJson, sealRouteAdmissionPinsFromAuthoritySourceV1 } from "@noitra/admission";
import { verifyRouteBindingV1 } from "@noitra/planning";
import { verifyByokExecutionAuthorizationV1 } from "@noitra/registry";
import { z } from "zod";

const AuthorityReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  checkedAtUtc: z.iso.datetime(),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  executionJobId: z.uuid(),
  routeBindingId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: z.string().min(1).max(128),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  leaseUntilUtc: z.iso.datetime(),
  attemptId: z.uuid(),
  attemptOrdinal: z.number().int().min(1).max(5),
  routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  routeAdmissionPins: z.unknown(),
  routeAuthoritySource: z.unknown(),
  requestProofBody: z.unknown(),
  currentByokSource: ByokRouteAuthoritySourceV1,
});

export type ExecutionByokAuthorityQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ authority?: unknown }> }>;

export type ExecutionByokAuthorityResultV1 =
  | { ok: false; reason: "REQUEST_INVALID" | "LEASE_INPUT_MISMATCH" | "AUTHORITY_UNAVAILABLE" | "AUTHORITY_INVALID" }
  | {
    ok: true;
    checkedAtUtc: string;
    attemptId: string;
    authorizationRef: string;
    credentialHandleId: string;
    credentialEpoch: string;
    currentSource: z.infer<typeof ByokRouteAuthoritySourceV1>;
  };

/**
 * Recheck quote-pinned BYOK authority against one prepared attempt under its
 * current lease fence. This result is preflight evidence; it is not a send permit.
 */
export async function readExecutionByokAuthorityV1(input: {
  query: ExecutionByokAuthorityQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  attemptId: string;
}): Promise<ExecutionByokAuthorityResultV1> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || !z.uuid().safeParse(input.workerId).success
    || !z.uuid().safeParse(input.attemptId).success || claim.data.executionKind !== "model"
    || nodeInputs.data.executionKind !== "model") return { ok: false, reason: "REQUEST_INVALID" };

  const job = claim.data;
  const current = nodeInputs.data;
  const binding = verifyRouteBindingV1(current.routeBinding);
  const boundNode = binding?.nodes.find((node) => node.nodeId === job.nodeId);
  if (!binding || binding.digest !== current.routeBindingDigest || !boundNode
    || boundNode.executionKind !== "model" || boundNode.credentialSourceKind !== "byok_entitlement"
    || boundNode.dataPolicyDigest !== current.routeBinding.dataPolicyDigest
    || !boundNode.dataClassificationDigest || !boundNode.requiredDataClasses
    || boundNode.requiredDataClasses.some((classId) => !boundNode.allowedDataClasses.includes(classId))
    || !boundNode.grantRef || input.workerId !== current.leaseOwner
    || job.executionJobId !== current.executionJobId || job.workspaceId !== current.workspaceId
    || job.routeBindingId !== current.routeBindingId || job.runId !== current.runId
    || job.laneId !== current.laneId || job.stageGeneration !== current.stageGeneration
    || job.nodeId !== current.nodeId || job.leaseFence !== current.leaseFence
    || Date.parse(job.leaseUntilUtc) <= Date.now() || Date.parse(current.leaseUntilUtc) <= Date.now()) {
    return { ok: false, reason: "LEASE_INPUT_MISMATCH" };
  }

  const result = await input.query(
    "select private.read_execution_byok_authority_source($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as authority",
    [input.workerId, job.workspaceId, job.executionJobId, job.leaseFence, input.attemptId],
  );
  const read = AuthorityReadV1.safeParse(result.rows[0]?.authority);
  if (!read.success) return { ok: false, reason: "AUTHORITY_UNAVAILABLE" };
  const value = read.data;
  if (value.workerId !== input.workerId || value.workspaceId !== job.workspaceId
    || value.executionJobId !== job.executionJobId || value.routeBindingId !== job.routeBindingId
    || value.runId !== job.runId || value.laneId !== job.laneId
    || value.stageGeneration !== job.stageGeneration || value.nodeId !== job.nodeId
    || value.leaseFence !== job.leaseFence || value.attemptId !== input.attemptId
    || value.attemptOrdinal !== job.attempt || value.routeBindingDigest !== binding.digest
    || Date.parse(value.leaseUntilUtc) <= Date.now()) {
    return { ok: false, reason: "LEASE_INPUT_MISMATCH" };
  }

  const quoteAuthority = RouteQuoteAuthoritySourceV1.safeParse(value.routeAuthoritySource);
  const sealed = quoteAuthority.success ? sealRouteAdmissionPinsFromAuthoritySourceV1(quoteAuthority.data) : null;
  if (!quoteAuthority.success || !sealed || quoteAuthority.data.workspaceId !== job.workspaceId
    || quoteAuthority.data.routePins.mode !== value.mode
    || canonicalJson(quoteAuthority.data.routePins) !== canonicalJson(value.routeAdmissionPins)) {
    return { ok: false, reason: "AUTHORITY_INVALID" };
  }
  const proof = ExecutionRequestProofV1.safeParse(value.requestProofBody);
  if (!proof.success || proof.data.attemptId !== input.attemptId || proof.data.attemptOrdinal !== value.attemptOrdinal) {
    return { ok: false, reason: "AUTHORITY_INVALID" };
  }
  if (proof.data.dataPolicyDigest !== boundNode.dataPolicyDigest
    || proof.data.dataClassificationDigest !== boundNode.dataClassificationDigest
    || JSON.stringify(proof.data.requiredDataClasses) !== JSON.stringify(boundNode.requiredDataClasses)
    || value.currentByokSource.routeBinding.dataPolicyDigest !== proof.data.dataPolicyDigest) {
    return { ok: false, reason: "AUTHORITY_INVALID" };
  }

  const authorization = verifyByokExecutionAuthorizationV1({
    admissionPins: sealed.pins,
    quoteAuthoritySource: quoteAuthority.data,
    currentSource: value.currentByokSource,
    requestProof: proof.data,
    context: {
      workspaceId: job.workspaceId,
      ownerId: quoteAuthority.data.ownerId,
      runId: job.runId,
      laneId: job.laneId,
      attemptId: input.attemptId,
      nodeId: job.nodeId,
      bindingGeneration: job.stageGeneration,
      adapterRevision: proof.data.adapterRevision,
      mode: value.mode,
      operation: value.currentByokSource.operation,
      authorizationRef: boundNode.grantRef,
      routeBindingDigest: binding.digest,
      checkedAtUtc: value.checkedAtUtc,
    },
  });
  if (!authorization.ok) return { ok: false, reason: "AUTHORITY_INVALID" };
  return {
    ok: true,
    checkedAtUtc: value.checkedAtUtc,
    attemptId: input.attemptId,
    authorizationRef: authorization.authorizationRef,
    credentialHandleId: authorization.credentialHandleId,
    credentialEpoch: authorization.credentialEpoch,
    currentSource: value.currentByokSource,
  };
}
