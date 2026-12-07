import { digestJson } from "@noitra/admission";
import { ExecutionProviderObservationMetadataV1 } from "@noitra/contracts/v1";
import {
  verifyExecutionRequestProofV1,
  verifyProviderMeteredUsageReceiptV1,
  verifyRouteCostEnvelopeV2,
  verifyWorkByokBaselineCostEnvelopeV1,
  verifyExecutionProviderObservationMetadataV1,
} from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const TickAmount = z.string().regex(/^(0|[1-9][0-9]{0,31})$/);
const MicrosAmount = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);

const ExactProviderCostReceiptBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.literal("exact_provider_reported_cost_within_reservation"),
  assurance: z.literal("provider_reported_usd_ticks_checked_against_pinned_usd_micros_reservation"),
  providerId: z.uuid(),
  attemptId: z.uuid(),
  requestProofDigest: Digest,
  routeBindingDigest: Digest,
  costEnvelopeDigest: Digest,
  costObservationDigest: Digest,
  costObservationSequence: z.number().int().min(1).max(2_147_483_647),
  measuredAtUtc: z.iso.datetime(),
  providerCostUsdTicks: TickAmount,
  reservationUpperUsdMicros: MicrosAmount,
  reservationUpperUsdTicks: TickAmount,
});

export const ExactProviderCostReceiptV1 = z.strictObject({
  ...ExactProviderCostReceiptBodyV1.shape,
  digest: Digest,
}).superRefine((receipt, context) => {
  const { digest, ...body } = receipt;
  if (digestJson(body) !== digest
    || BigInt(receipt.reservationUpperUsdTicks) !== BigInt(receipt.reservationUpperUsdMicros) * 10_000n
    || BigInt(receipt.providerCostUsdTicks) > BigInt(receipt.reservationUpperUsdTicks)) {
    context.addIssue({ code: "custom", path: ["digest"], message: "Exact provider cost receipt digest or reservation comparison is invalid." });
  }
});

export type ExactProviderCostReceiptV1 = z.infer<typeof ExactProviderCostReceiptV1>;

/**
 * Verify xAI's exact provider-reported billed ticks against the already pinned
 * route reservation. This is a content-free evidence receipt, not a tariff
 * estimate, payment posting, or invoice reconciliation.
 */
export function deriveExactProviderCostReceiptV1(input: {
  requestProof: unknown;
  providerUsage: unknown;
  observations: unknown;
  costEnvelope: unknown;
}): { ok: true; receipt: ExactProviderCostReceiptV1 }
  | { ok: false; reason: "REQUEST_PROOF_INVALID" | "USAGE_RECEIPT_INVALID" | "COST_ENVELOPE_INVALID"
    | "ROUTE_SCOPE_MISMATCH" | "EXACT_PROVIDER_COST_MISSING" | "EXACT_PROVIDER_COST_AMBIGUOUS"
    | "COST_EXCEEDS_RESERVATION" | "RECEIPT_INVALID" } {
  const proof = verifyExecutionRequestProofV1(input.requestProof);
  if (!proof || proof.adapterRevision !== "noitra.xai.responses-sse.v1") {
    return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  }
  const usage = verifyProviderMeteredUsageReceiptV1(input.providerUsage);
  if (!usage || usage.attemptId !== proof.attemptId) return { ok: false, reason: "USAGE_RECEIPT_INVALID" };

  const v2 = verifyRouteCostEnvelopeV2(input.costEnvelope);
  const baseline = v2 ? null : verifyWorkByokBaselineCostEnvelopeV1(input.costEnvelope);
  if (!v2 && !baseline) return { ok: false, reason: "COST_ENVELOPE_INVALID" };

  const routeBindingDigest = v2 ? v2.routeBindingDigest : baseline!.effectiveRouteBindingDigest;
  const costEnvelopeDigest = v2 ? v2.digest : baseline!.digest;
  const reservationUpperUsdMicros = v2
    ? v2.components.filter((component) => component.treatment === "independently_charged")
      .reduce((total, component) => total + BigInt(component.upperMicrosPerDispatch), 0n).toString()
    : baseline!.estimatedProviderCostUsdMicros;
  const envelopeDeadline = v2 ? v2.dispatchMustFinishByUtc : baseline!.dispatchMustFinishByUtc;
  const envelopeEvaluatedAt = v2 ? v2.evaluatedAtUtc : baseline!.evaluatedAtUtc;
  const envelopeValidUntil = v2 ? v2.validUntilUtc : baseline!.validUntilUtc;
  const measuredAt = Date.parse(usage.measuredAtUtc);
  if (proof.routeBindingDigest !== routeBindingDigest
    || proof.deploymentRevisionId !== (v2 ? v2.deploymentRevisionId : baseline!.deploymentRevisionId)
    || proof.adapterRevision !== (v2 ? v2.adapterRevision : baseline!.adapterRevision)
    || proof.attemptId !== usage.attemptId || proof.deadlineUtc !== envelopeDeadline
    || !Number.isFinite(measuredAt) || measuredAt < Date.parse(envelopeEvaluatedAt)
    || measuredAt > Date.parse(envelopeDeadline) || measuredAt >= Date.parse(envelopeValidUntil)
    || measuredAt < Date.parse(proof.createdAtUtc) || measuredAt > Date.parse(proof.deadlineUtc)
    || (v2 !== null && v2.dispatchesPerAttempt !== 1)) {
    return { ok: false, reason: "ROUTE_SCOPE_MISMATCH" };
  }

  const tickComponents = usage.components.filter((item) => item.unit === "usd_tick"
    || item.canonicalCategory === "provider_cost_usd_ticks");
  if (tickComponents.length === 0) return { ok: false, reason: "EXACT_PROVIDER_COST_MISSING" };
  if (tickComponents.length !== 1 || tickComponents[0]!.unit !== "usd_tick"
    || tickComponents[0]!.canonicalCategory !== "provider_cost_usd_ticks"
    || tickComponents[0]!.scope !== "request") return { ok: false, reason: "EXACT_PROVIDER_COST_AMBIGUOUS" };
  const ticks = BigInt(tickComponents[0]!.amount);
  const observations = ExecutionProviderObservationMetadataV1.array().min(3).max(20_000).safeParse(input.observations);
  if (!observations.success) return { ok: false, reason: "USAGE_RECEIPT_INVALID" };
  const costObservations = observations.data.flatMap((raw) => {
    const observation = verifyExecutionProviderObservationMetadataV1(raw);
    if (!observation || observation.attemptId !== proof.attemptId || observation.frame.kind !== "usage") return [];
    const matches = observation.frame.categories.filter((item) => item.observationKey === tickComponents[0]!.observationKey
      && item.unit === "usd_tick" && item.canonicalCategory === "provider_cost_usd_ticks"
      && item.scope === "request" && item.amount === tickComponents[0]!.amount);
    return matches.length === 1 ? [{ digest: observation.digest, sequence: observation.sequence }] : [];
  });
  if (costObservations.length !== 1 || !usage.sourceObservationDigests.includes(costObservations[0]!.digest)) {
    return { ok: false, reason: "USAGE_RECEIPT_INVALID" };
  }
  const reservationTicks = BigInt(reservationUpperUsdMicros) * 10_000n;
  if (ticks > reservationTicks) return { ok: false, reason: "COST_EXCEEDS_RESERVATION" };

  const body = ExactProviderCostReceiptBodyV1.safeParse({
    schemaVersion: 1,
    status: "exact_provider_reported_cost_within_reservation",
    assurance: "provider_reported_usd_ticks_checked_against_pinned_usd_micros_reservation",
    providerId: proof.providerId,
    attemptId: usage.attemptId,
    requestProofDigest: proof.digest,
    routeBindingDigest,
    costEnvelopeDigest,
    costObservationDigest: costObservations[0]!.digest,
    costObservationSequence: costObservations[0]!.sequence,
    measuredAtUtc: usage.measuredAtUtc,
    providerCostUsdTicks: ticks.toString(),
    reservationUpperUsdMicros,
    reservationUpperUsdTicks: reservationTicks.toString(),
  });
  if (!body.success) return { ok: false, reason: "RECEIPT_INVALID" };
  const receipt = ExactProviderCostReceiptV1.safeParse({ ...body.data, digest: digestJson(body.data) });
  return receipt.success ? { ok: true, receipt: receipt.data } : { ok: false, reason: "RECEIPT_INVALID" };
}
