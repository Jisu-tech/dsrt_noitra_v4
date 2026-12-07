import { ContextAccessReceiptV1, ContextFragmentLocatorV1 } from "@noitra/contracts/v1";
import { z } from "zod";
import type { Pool } from "pg";
import type { ContextReadPortV1, ContextReadPortResultV1 } from "@noitra/context";

const RpcResultV1 = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    fragment: z.strictObject({
      kind: z.literal("text"),
      fragmentId: z.string().min(1).max(128),
      sourceVersionId: z.uuid(),
      representationId: z.uuid(),
      locator: ContextFragmentLocatorV1,
      payloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
      byteLength: z.number().int().min(1).max(512 * 1024),
      text: z.string(),
      receipt: ContextAccessReceiptV1,
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(["NOT_FOUND", "ACCESS_REVOKED", "SOURCE_STALE", "RETENTION_EXPIRED", "PAYLOAD_UNAVAILABLE"]),
  }),
]);

/** Server-side adapter for the worker-only SQL reader; it never accepts tenant identity as authorization proof. */
export class PostgresContextReadPortV1 implements ContextReadPortV1 {
  constructor(private readonly pool: Pool, private readonly workerId: string) {
    if (!z.uuid().safeParse(workerId).success) throw new Error("CONTEXT_READER_WORKER_ID_INVALID");
  }

  async readFragment(input: Parameters<ContextReadPortV1["readFragment"]>[0], signal: AbortSignal): Promise<ContextReadPortResultV1> {
    if (signal.aborted) return { ok: false, reason: "ABORTED" };
    const result = await this.pool.query<{ value: unknown }>(
      "select private.read_context_fragment($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text) as value",
      [this.workerId, input.workspaceId, input.runId, input.laneId, input.packDigest,
        input.objectiveId, input.fragmentId, input.purpose],
    );
    if (signal.aborted) return { ok: false, reason: "ABORTED" };
    const parsed = RpcResultV1.safeParse(result.rows[0]?.value);
    if (!parsed.success) return { ok: false, reason: "PAYLOAD_UNAVAILABLE" };
    if (!parsed.data.ok) return parsed.data;
    const fragment = parsed.data.fragment;
    if (fragment.locator.kind !== "text") return { ok: false, reason: "PAYLOAD_UNAVAILABLE" };
    return {
      ok: true,
      fragment: {
        kind: "text",
        fragmentId: fragment.fragmentId,
        sourceVersionId: fragment.sourceVersionId,
        representationId: fragment.representationId,
        locator: fragment.locator,
        payloadDigest: fragment.payloadDigest,
        byteLength: fragment.byteLength,
        bytes: new TextEncoder().encode(fragment.text),
        receipt: fragment.receipt,
      },
    };
  }
}
