import {
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  ExecutionRequestProofV1,
  ManagedPoolGrantCurrentSourceV1,
  RouteQuoteAuthoritySourceV1,
} from "@noitra/contracts/v1";
import { canonicalJson, sealRouteAdmissionPinsFromAuthoritySourceV1 } from "@noitra/admission";
import { verifyRouteBindingV1 } from "@noitra/planning";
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
  mode: z.enum(["work", "war_noitra"]),
  routeAdmissionPins: z.unknown(),
  routeAuthoritySource: z.unknown(),
  requestProofBody: z.unknown(),
  currentManagedGrantSource: ManagedPoolGrantCurrentSourceV1,
});

export type ExecutionManagedGrantAuthorityQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ authority?: unknown }> }>;

export type ExecutionManagedGrantAuthorityResultV1 =
  | { ok: false; reason: "REQUEST_INVALID" | "LEASE_INPUT_MISMATCH" | "AUTHORITY_UNAVAILABLE" | "AUTHORITY_INVALID" }
  | {
    ok: true;
    checkedAtUtc: string;
    attemptId: string;
    currentSource: z.infer<typeof ManagedPoolGrantCurrentSourceV1>;
  };

/**
 * Bind a fresh grant revision to the exact quote pin, node operation, prepared
 * proof, and active worker lease. This is preflight evidence only: it neither
 * verifies task data classes nor authorizes or consumes a provider-send permit.
 */
export async function readExecutionManagedGrantAuthorityV1(input: {
  query: ExecutionManagedGrantAuthorityQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  attemptId: string;
}): Promise<ExecutionManagedGrantAuthorityResultV1> {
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
    || boundNode.executionKind !== "model" || boundNode.credentialSourceKind !== "managed_pool_grant"
    || !boundNode.dataClassificationDigest || !boundNode.requiredDataClasses
    || boundNode.requiredDataClasses.some((classId) => !boundNode.allowedDataClasses.includes(classId))
    || !boundNode.grantRef || !boundNode.operation || !boundNode.deploymentRevisionId
    || input.workerId !== current.leaseOwner
    || job.executionJobId !== current.executionJobId || job.workspaceId !== current.workspaceId
    || job.routeBindingId !== current.routeBindingId || job.runId !== current.runId
    || job.laneId !== current.laneId || job.stageGeneration !== current.stageGeneration
    || job.nodeId !== current.nodeId || job.leaseFence !== current.leaseFence
    || Date.parse(job.leaseUntilUtc) <= Date.now() || Date.parse(current.leaseUntilUtc) <= Date.now()) {
    return { ok: false, reason: "LEASE_INPUT_MISMATCH" };
  }

  const result = await input.query(
    "select private.read_execution_managed_grant_authority_source($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as authority",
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
    || value.currentManagedGrantSource.capturedAtUtc !== value.checkedAtUtc
    || Date.parse(value.leaseUntilUtc) <= Date.now()) {
    return { ok: false, reason: "LEASE_INPUT_MISMATCH" };
  }

  const quoteAuthority = RouteQuoteAuthoritySourceV1.safeParse(value.routeAuthoritySource);
  const sealed = quoteAuthority.success ? sealRouteAdmissionPinsFromAuthoritySourceV1(quoteAuthority.data) : null;
  const proof = ExecutionRequestProofV1.safeParse(value.requestProofBody);
  const source = value.currentManagedGrantSource;
  const quoteGrant = quoteAuthority.success
    ? quoteAuthority.data.grantSources.find((item) => item.grant.grantId === boundNode.grantRef)
    : undefined;
  const pinnedGrant = sealed?.pins.managedPoolGrantPins.find((item) => item.grantId === boundNode.grantRef);
  const capturedMs = Date.parse(value.checkedAtUtc);
  const fromMs = Date.parse(source.grant.validFromUtc);
  const untilMs = Date.parse(source.grant.validUntilUtc);
  const deadlineMs = Date.parse(boundNode.deadlineUtc);
  if (!quoteAuthority.success || !sealed || !proof.success || !quoteGrant || !pinnedGrant
    || quoteAuthority.data.workspaceId !== job.workspaceId
    || quoteAuthority.data.routePins.mode !== value.mode
    || value.mode !== binding.mode
    || canonicalJson(quoteAuthority.data.routePins) !== canonicalJson(value.routeAdmissionPins)
    || canonicalJson(quoteGrant.grant) !== canonicalJson(pinnedGrant)
    || canonicalJson(source.grant) !== canonicalJson(pinnedGrant)
    || source.workspaceId !== job.workspaceId
    || source.latestEpoch !== source.grant.grantEpoch
    || source.latestState !== "active" || source.latestEventAction !== "issued"
    || source.grant.mode !== value.mode
    || source.grant.deploymentRevisionId !== boundNode.deploymentRevisionId
    || !source.grant.allowedOperations.includes(boundNode.operation)
    || proof.data.operation !== boundNode.operation
    || proof.data.attemptId !== input.attemptId || proof.data.attemptOrdinal !== value.attemptOrdinal
    || proof.data.credentialSourceKind !== "managed_pool_grant"
    || proof.data.dataPolicyDigest !== boundNode.dataPolicyDigest
    || proof.data.dataClassificationDigest !== boundNode.dataClassificationDigest
    || canonicalJson(proof.data.requiredDataClasses) !== canonicalJson(boundNode.requiredDataClasses)
    || proof.data.requiredDataClasses.some((classId) => !boundNode.allowedDataClasses.includes(classId))
    || proof.data.requiredDataClasses.some((classId) => !source.grant.allowedDataClasses.includes(classId))
    || proof.data.credentialEpoch !== boundNode.credentialEpoch
    || proof.data.routeBindingDigest !== binding.digest
    || ![capturedMs, fromMs, untilMs, deadlineMs].every(Number.isFinite)
    || capturedMs < fromMs || capturedMs >= untilMs || deadlineMs >= untilMs) {
    return { ok: false, reason: "AUTHORITY_INVALID" };
  }

  return { ok: true, checkedAtUtc: value.checkedAtUtc, attemptId: input.attemptId, currentSource: source };
}
