import { verifyPersistedRouteQuoteAuthorityV1 } from "@noitra/admission";
import { z } from "zod";
import type { Pool } from "pg";

const RoutingQuoteAuthorityReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  quoteId: z.uuid(),
  workspaceId: z.uuid(),
  ownerId: z.uuid(),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  pins: z.record(z.string(), z.unknown()),
});

const Fence = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);

export type VerifiedRoutingQuoteAuthorityV1 = NonNullable<ReturnType<typeof verifyPersistedRouteQuoteAuthorityV1>> & {
  quoteId: string;
};

/** Lease-fenced database reader for the server-only quote authority snapshot. */
export async function readRoutingQuoteAuthorityV1(input: {
  pool: Pool;
  workerId: string;
  workspaceId: string;
  routingJobId: string;
  fence: string;
  expectedMode: "work" | "war_soul" | "war_noitra";
}): Promise<VerifiedRoutingQuoteAuthorityV1> {
  if (!z.uuid().safeParse(input.workerId).success
    || !z.uuid().safeParse(input.workspaceId).success
    || !z.uuid().safeParse(input.routingJobId).success
    || !Fence.safeParse(input.fence).success) {
    throw new Error("ROUTE_QUOTE_AUTHORITY_READ_IDENTITY_INVALID");
  }
  const result = await input.pool.query<{ authority: unknown }>(
    "select private.read_routing_quote_authority($1::uuid,$2::uuid,$3::uuid,$4::bigint) as authority",
    [input.workerId, input.workspaceId, input.routingJobId, input.fence],
  );
  const parsed = RoutingQuoteAuthorityReadV1.safeParse(result.rows[0]?.authority);
  if (!parsed.success || parsed.data.workspaceId !== input.workspaceId || parsed.data.mode !== input.expectedMode) {
    throw new Error("ROUTE_QUOTE_AUTHORITY_READ_INVALID");
  }
  const authority = verifyPersistedRouteQuoteAuthorityV1({
    quotePins: parsed.data.pins,
    expectedWorkspaceId: input.workspaceId,
    expectedOwnerId: parsed.data.ownerId,
    expectedMode: input.expectedMode,
  });
  if (!authority || authority.ownerId !== parsed.data.ownerId) {
    throw new Error("ROUTE_QUOTE_AUTHORITY_INTEGRITY_FAILED");
  }
  return { ...authority, quoteId: parsed.data.quoteId };
}
