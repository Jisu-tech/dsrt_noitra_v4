import { z } from "zod";
import type { Pool } from "pg";

const ReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), routeDecisionId: z.uuid(), routeDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  routeBindingId: z.uuid(), routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  outboxId: z.uuid(), replayed: z.boolean(),
});

/** Atomically persist a plan-free Work/raw decision, allocation and execution outbox. */
export async function persistWorkByokBaselineRouteSelectionV1(input: {
  pool: Pool; workerId: string; workspaceId: string; routingJobId: string; leaseFence: string; command: unknown;
}) {
  const context = z.strictObject({ workerId: z.uuid(), workspaceId: z.uuid(), routingJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/) }).safeParse(input);
  const command = z.strictObject({ schemaVersion: z.literal(1), routingJobId: z.uuid(), leaseFence: z.string(),
    workspaceId: z.uuid(), routeDecisionId: z.uuid(), routeDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
    routeBindingId: z.uuid(), bindingDigest: z.string().regex(/^[0-9a-f]{64}$/) }).passthrough().safeParse(input.command);
  if (!context.success || !command.success
    || command.data.workspaceId !== context.data.workspaceId
    || command.data.routingJobId !== context.data.routingJobId
    || command.data.leaseFence !== context.data.leaseFence) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_PERSISTENCE_INPUT_INVALID");
  }
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.persist_work_byok_baseline_route_selection_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb) as receipt",
    [context.data.workerId, context.data.workspaceId, context.data.routingJobId,
      context.data.leaseFence, JSON.stringify(input.command)],
  );
  const receipt = ReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.routeDecisionId !== command.data.routeDecisionId
    || receipt.data.routeDecisionDigest !== command.data.routeDecisionDigest
    || receipt.data.routeBindingId !== command.data.routeBindingId
    || receipt.data.routeBindingDigest !== command.data.bindingDigest) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_PERSISTENCE_RECEIPT_INVALID");
  }
  return receipt.data;
}
