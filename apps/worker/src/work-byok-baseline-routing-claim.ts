import type { Pool } from "pg";
import { WorkByokBaselineRoutingJobClaimV1 } from "@noitra/contracts/v1";
import { z } from "zod";

/** Claim one preflight-approved, plan-free Work/raw BYOK routing job. */
export async function claimWorkByokBaselineRoutingJobV1(input: {
  pool: Pool;
  workerId: string;
  leaseSeconds?: number;
}) {
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!z.uuid().safeParse(input.workerId).success || !Number.isInteger(leaseSeconds)
    || leaseSeconds < 10 || leaseSeconds > 300) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_CLAIM_INPUT_INVALID");
  }
  const result = await input.pool.query<{ job: unknown }>(
    "select private.claim_work_byok_baseline_routing_job($1::uuid,$2::integer) as job",
    [input.workerId, leaseSeconds],
  );
  const raw = result.rows[0]?.job;
  if (raw === null || raw === undefined) return null;
  const claim = WorkByokBaselineRoutingJobClaimV1.safeParse(raw);
  if (!claim.success) throw new Error("WORK_BYOK_BASELINE_ROUTE_CLAIM_INVALID");
  return claim.data;
}
