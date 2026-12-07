import type { Pool } from "pg";
import { digestJson } from "@noitra/admission";
import { TariffChargeRulesV1, TariffRevisionV1, ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { RouteCostEnvelopeV2 } from "@noitra/contracts/v2";
import { verifyRouteCostEnvelopeV2, verifyExecutionRequestProofV1 } from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), attemptId: z.uuid(), routeBindingId: z.uuid(),
  routeBindingDigest: Digest, nodeId: z.string().min(1).max(128), deploymentRevisionId: z.uuid(),
  costEnvelopeDigest: Digest, tariffRevision: z.unknown(), chargeRules: z.unknown(), capturedAtUtc: z.iso.datetime(),
});

/** Read only the immutable tariff records pinned by a finished attempt's route envelope. */
export async function readExecutionTariffSourceV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
  requestProof: unknown;
  costEnvelope: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const envelope = RouteCostEnvelopeV2.safeParse(input.costEnvelope);
  const verifiedEnvelope = verifyRouteCostEnvelopeV2(input.costEnvelope);
  const proof = verifyExecutionRequestProofV1(input.requestProof);
  if (!claim.success || !envelope.success || !verifiedEnvelope || !proof
    || claim.data.executionKind !== "model" || !z.uuid().safeParse(input.workerId).success
    || !z.uuid().safeParse(input.attemptId).success || envelope.data.digest !== verifiedEnvelope.digest
    || proof.attemptId !== input.attemptId || proof.workspaceId !== claim.data.workspaceId
    || proof.runId !== claim.data.runId || proof.laneId !== claim.data.laneId
    || proof.nodeId !== claim.data.nodeId || proof.routeBindingDigest !== envelope.data.routeBindingDigest
    || envelope.data.nodeId !== claim.data.nodeId || envelope.data.deploymentRevisionId !== proof.deploymentRevisionId) {
    throw new Error("EXECUTION_TARIFF_SOURCE_REQUEST_INVALID");
  }

  const result = await input.pool.query<{ source?: unknown }>(
    "select private.read_execution_tariff_source_v2($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text) as source",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence,
      input.attemptId, envelope.data.digest],
  );
  const parsed = SourceV1.safeParse(result.rows[0]?.source);
  if (!parsed.success) throw new Error("EXECUTION_TARIFF_SOURCE_RESPONSE_INVALID");
  const source = parsed.data;
  const tariff = TariffRevisionV1.safeParse(source.tariffRevision);
  const rules = TariffChargeRulesV1.safeParse(source.chargeRules);
  if (!tariff.success || !rules.success
    || source.workerId !== input.workerId || source.workspaceId !== claim.data.workspaceId
    || source.executionJobId !== claim.data.executionJobId || source.leaseFence !== claim.data.leaseFence
    || source.attemptId !== input.attemptId || source.routeBindingId !== claim.data.routeBindingId
    || source.routeBindingDigest !== envelope.data.routeBindingDigest || source.nodeId !== claim.data.nodeId
    || source.deploymentRevisionId !== envelope.data.deploymentRevisionId
    || source.costEnvelopeDigest !== envelope.data.digest
    || tariff.data.id !== envelope.data.tariffRevisionId
    || tariff.data.deploymentRevisionId !== envelope.data.deploymentRevisionId
    || tariff.data.digest !== envelope.data.tariffDigest
    || tariff.data.billingRouteDigest !== envelope.data.billingRouteDigest
    || tariff.data.chargeRulesDigest !== envelope.data.chargeRulesDigest
    || rules.data.tariffId !== envelope.data.tariffRevisionId
    || rules.data.digest !== envelope.data.chargeRulesDigest
    || digestJson(withoutDigest(tariff.data)) !== tariff.data.digest
    || digestJson(withoutDigest(rules.data)) !== rules.data.digest) {
    throw new Error("EXECUTION_TARIFF_SOURCE_SCOPE_MISMATCH");
  }
  return { schemaVersion: 1 as const, tariff: tariff.data, chargeRules: rules.data,
    costEnvelope: envelope.data, capturedAtUtc: source.capturedAtUtc };
}

function withoutDigest<T extends { digest: string }>(value: T): Omit<T, "digest"> {
  const { digest: _digest, ...body } = value;
  return body;
}
