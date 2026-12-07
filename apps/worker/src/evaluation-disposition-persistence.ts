import { canonicalJson, digestJson } from "@noitra/admission";
import { EvaluationDeliverableDispositionManifestV1 } from "@noitra/contracts/v1";
import { verifyDeliverableDispositionManifestV1 } from "@noitra/evaluation";
import type { Pool } from "pg";
import { z } from "zod";

const PersistedDispositionAckV1 = z.strictObject({
  schemaVersion: z.literal(1),
  state: z.literal("persisted"),
  replayed: z.boolean(),
  evaluationId: z.uuid(),
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type PersistEvaluationDispositionResultV1 =
  | { ok: true; replayed: boolean; evaluationId: string; manifestDigest: string }
  | { ok: false; reason: "INPUT_INVALID" | "MANIFEST_INVALID" | "SOURCE_BINDING_INVALID" | "PERSISTENCE_ACK_INVALID" };

/** Persist the canonical disposition manifest only after binding it to the exact source projection. */
export async function persistEvaluationDispositionManifestV1(input: {
  pool: Pool;
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
  manifest: unknown;
  planDigest: string;
  assessmentDigest: string;
}): Promise<PersistEvaluationDispositionResultV1> {
  const ids = z.object({ workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid() }).safeParse(input);
  const manifest = EvaluationDeliverableDispositionManifestV1.safeParse(input.manifest);
  if (!ids.success) return { ok: false, reason: "INPUT_INVALID" };
  if (!manifest.success || !verifyDeliverableDispositionManifestV1(manifest.data)) {
    return { ok: false, reason: "MANIFEST_INVALID" };
  }
  const body = manifest.data.body;
  if (body.planDigest !== input.planDigest || body.assessmentDigest !== input.assessmentDigest
    || digestJson(body) !== manifest.data.digest) return { ok: false, reason: "SOURCE_BINDING_INVALID" };
  const canonicalBody = Buffer.from(canonicalJson(body), "utf8");
  const result = await input.pool.query<{ persisted: unknown }>(
    "select private.persist_evaluation_deliverable_disposition_v1($1::uuid,$2::uuid,$3::uuid,$4::jsonb,$5::bytea) as persisted",
    [ids.data.workspaceId, ids.data.attemptId, ids.data.evaluationId, manifest.data, canonicalBody],
  );
  const acknowledgement = PersistedDispositionAckV1.safeParse(result.rows[0]?.persisted);
  if (!acknowledgement.success || acknowledgement.data.evaluationId !== ids.data.evaluationId
    || acknowledgement.data.manifestDigest !== manifest.data.digest) {
    return { ok: false, reason: "PERSISTENCE_ACK_INVALID" };
  }
  return { ok: true, replayed: acknowledgement.data.replayed,
    evaluationId: acknowledgement.data.evaluationId, manifestDigest: acknowledgement.data.manifestDigest };
}
