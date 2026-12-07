import { createHash } from "node:crypto";
import { canonicalJson, digestJson } from "@noitra/admission";
import { PlanCandidateV1, RoutingJobClaimV1 } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Port = z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
const OutputSchemaRowV1 = z.strictObject({
  producerNodeId: Identifier,
  port: Port,
  schemaRef: Identifier,
  schemaRevisionId: z.uuid(),
  schemaRevision: Identifier,
  schemaDigest: Digest,
  schemaBody: z.record(z.string(), z.unknown()),
  canonicalBodyBase64: z.string().min(4).max(44_000),
  maxMaterializedBytes: z.number().int().min(1).max(2_147_483_647),
});
const ReadResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  routingJobId: z.uuid(),
  fence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  candidateId: z.uuid(),
  candidateDigest: Digest,
  outputs: z.array(OutputSchemaRowV1).max(32),
});

export type VerifiedRoutingPlanOutputSchemaSnapshotV1 = {
  schemaVersion: 1;
  candidateId: string;
  candidateDigest: string;
  outputs: Array<z.infer<typeof OutputSchemaRowV1>>;
  digest: string;
};

/**
 * Read the approved plan-output schemas before route binding, under the active
 * routing lease. This source supplies metadata for future-input bounds only; it
 * does not validate future bytes, create a route, or authorize a provider send.
 */
export async function readRoutingPlanOutputSchemasV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  candidateId: string;
  plan: unknown;
}): Promise<VerifiedRoutingPlanOutputSchemaSnapshotV1> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!claim.success || !plan.success || !z.uuid().safeParse(input.workerId).success
    || !z.uuid().safeParse(input.candidateId).success) throw new Error("ROUTING_OUTPUT_SCHEMA_IDENTITY_INVALID");

  const result = await input.pool.query<{ source: unknown }>(
    "select private.read_routing_plan_output_schemas_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text) as source",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence,
      input.candidateId, plan.data.digest],
  );
  const parsed = ReadResponseV1.safeParse(result.rows[0]?.source);
  if (!parsed.success) throw new Error("ROUTING_OUTPUT_SCHEMA_SOURCE_INVALID");
  const source = parsed.data;
  if (source.workerId !== input.workerId || source.workspaceId !== claim.data.workspaceId
    || source.routingJobId !== claim.data.routingJobId || source.fence !== claim.data.leaseFence
    || source.candidateId !== input.candidateId || source.candidateDigest !== plan.data.digest) {
    throw new Error("ROUTING_OUTPUT_SCHEMA_SCOPE_MISMATCH");
  }

  const expected = new Map<string, { schemaRef: string; maxMaterializedBytes: number }>();
  for (const consumer of plan.data.body.nodes) {
    for (const edge of consumer.inputs) {
      if (edge.kind !== "edge") continue;
      const producer = plan.data.body.nodes.find((node) => node.id === edge.producerId);
      const port = producer?.outputs.find((output) => output.port === edge.port);
      if (!producer || !port || port.schemaRef !== edge.schemaRef) {
        throw new Error("ROUTING_OUTPUT_SCHEMA_PLAN_EDGE_INVALID");
      }
      const key = `${edge.producerId}\u0000${edge.port}`;
      const current = expected.get(key);
      if (current && current.schemaRef !== edge.schemaRef) throw new Error("ROUTING_OUTPUT_SCHEMA_PLAN_EDGE_INVALID");
      expected.set(key, { schemaRef: edge.schemaRef, maxMaterializedBytes: producer.limits.maxMaterializedBytes });
    }
  }

  const seen = new Set<string>();
  for (const row of source.outputs) {
    const key = `${row.producerNodeId}\u0000${row.port}`;
    const pin = expected.get(key);
    const compact = row.canonicalBodyBase64.replace(/[\r\n\t ]/g, "");
    if (!pin || seen.has(key) || row.schemaRef !== pin.schemaRef
      || row.maxMaterializedBytes !== pin.maxMaterializedBytes
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(compact)) {
      throw new Error("ROUTING_OUTPUT_SCHEMA_BINDING_INVALID");
    }
    const canonicalBytes = Buffer.from(compact, "base64");
    let canonicalText: string;
    try { canonicalText = new TextDecoder("utf-8", { fatal: true }).decode(canonicalBytes); }
    catch { throw new Error("ROUTING_OUTPUT_SCHEMA_CANONICAL_BODY_INVALID"); }
    if (canonicalBytes.toString("base64") !== compact || canonicalText !== canonicalJson(row.schemaBody)
      || createHash("sha256").update(canonicalBytes).digest("hex") !== row.schemaDigest
      || digestJson(row.schemaBody) !== row.schemaDigest) {
      throw new Error("ROUTING_OUTPUT_SCHEMA_DIGEST_INVALID");
    }
    seen.add(key);
  }
  if (seen.size !== expected.size) throw new Error("ROUTING_OUTPUT_SCHEMA_SET_INCOMPLETE");

  const body = {
    schemaVersion: 1 as const,
    candidateId: source.candidateId,
    candidateDigest: source.candidateDigest,
    outputs: source.outputs,
  };
  return { ...body, digest: digestJson(body) };
}
