import { z } from "zod";

const ReceiptV2 = z.strictObject({
  schemaVersion: z.literal(2),
  routeSelection: z.strictObject({
    schemaVersion: z.literal(1),
    routeDecision: z.unknown(),
    routeBinding: z.unknown().nullable(),
  }),
  calibratedRouteDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  calibratedRouteBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  replayed: z.boolean(),
});

export type CalibratedRouteSelectionQueryV2 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ receipt?: unknown }> }>;

/** Persists the calibrated decision and V1 allocation as one fenced transaction. */
export async function persistCalibratedRouteSelectionV2(input: {
  query: CalibratedRouteSelectionQueryV2;
  workerId: string;
  workspaceId: string;
  routingJobId: string;
  leaseFence: string;
  command: unknown;
}): Promise<z.infer<typeof ReceiptV2>> {
  const context = z.strictObject({
    workerId: z.uuid(),
    workspaceId: z.uuid(),
    routingJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  }).safeParse(input);
  if (!context.success) throw new Error("CALIBRATED_ROUTE_PERSISTENCE_CONTEXT_INVALID");
  const command = z.strictObject({
    schemaVersion: z.literal(2),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  }).passthrough().safeParse(input.command);
  if (!command.success) throw new Error("CALIBRATED_ROUTE_PERSISTENCE_COMMAND_INVALID");

  const result = await input.query(
    "select private.persist_calibrated_route_selection_v2($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb) as receipt",
    [context.data.workerId, context.data.workspaceId, context.data.routingJobId,
      context.data.leaseFence, JSON.stringify(input.command)],
  );
  const receipt = ReceiptV2.safeParse(result.rows[0]?.receipt);
  if (!receipt.success) throw new Error("CALIBRATED_ROUTE_PERSISTENCE_RECEIPT_INVALID");
  if (receipt.data.calibratedRouteDecisionDigest !== (input.command as Record<string, unknown>).calibratedRouteDecisionDigest
    || receipt.data.calibratedRouteBindingDigest !== (input.command as Record<string, unknown>).calibratedRouteBindingDigest) {
    throw new Error("CALIBRATED_ROUTE_PERSISTENCE_RECEIPT_SCOPE_MISMATCH");
  }
  return receipt.data;
}
