import { TariffChargeRulesV1, TariffRevisionV1, WorkByokBaselineRoutingJobClaimV1 } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), workspaceId: z.uuid(), routingJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), runId: z.uuid(), quoteId: z.uuid(),
  tariffRevision: z.unknown(), chargeRules: z.unknown(), capturedAtUtc: z.iso.datetime(),
});

/** Read the quote-pinned published tariff under the plan-free routing lease. */
export async function readWorkByokBaselineEconomicsSourceV1(input: {
  pool: Pool; workerId: string; claim: unknown; source: {
    routeAuthority: { routePins: { baseline: { tariffRevisionId: string; deploymentRevisionId: string } | null } };
  };
}) {
  const claim = WorkByokBaselineRoutingJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) {
    throw new Error("WORK_BYOK_BASELINE_ECONOMICS_SOURCE_REQUEST_INVALID");
  }
  const baselinePin = input.source.routeAuthority.routePins.baseline;
  if (!baselinePin) throw new Error("WORK_BYOK_BASELINE_ECONOMICS_SOURCE_PIN_MISSING");
  const result = await input.pool.query<{ source?: unknown }>(
    "select private.read_work_byok_baseline_economics_source_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence],
  );
  const parsed = SourceV1.safeParse(result.rows[0]?.source);
  if (!parsed.success) throw new Error("WORK_BYOK_BASELINE_ECONOMICS_SOURCE_RESPONSE_INVALID");
  const value = parsed.data;
  const tariff = TariffRevisionV1.safeParse(value.tariffRevision);
  const chargeRules = TariffChargeRulesV1.safeParse(value.chargeRules);
  if (!tariff.success || !chargeRules.success
    || value.workerId !== input.workerId || value.workspaceId !== claim.data.workspaceId
    || value.routingJobId !== claim.data.routingJobId || value.runId !== claim.data.runId
    || value.leaseFence !== claim.data.leaseFence
    || tariff.data.id !== baselinePin.tariffRevisionId
    || tariff.data.deploymentRevisionId !== baselinePin.deploymentRevisionId
    || chargeRules.data.tariffId !== tariff.data.id
    || chargeRules.data.digest !== tariff.data.chargeRulesDigest) {
    throw new Error("WORK_BYOK_BASELINE_ECONOMICS_SOURCE_SCOPE_MISMATCH");
  }
  return { tariff: tariff.data, chargeRules: chargeRules.data, capturedAtUtc: value.capturedAtUtc };
}
