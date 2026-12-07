import { z } from "zod";

export type EvaluationVerifierJobRequestQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ job?: unknown }> }>;

export type EvaluationVerifierJobRequestResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "REQUEST_UNAVAILABLE" | "ACK_INVALID" }
  | { ok: true; jobId: string; state: "queued" | "leased" | "completed" | "failed"; replayed: boolean };

/** Ask the worker-only RPC to enqueue a candidate only after its evaluation source is durably persisted. */
export async function requestEvaluationVerifierJobV1(input: {
  query: EvaluationVerifierJobRequestQueryV1;
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
}): Promise<EvaluationVerifierJobRequestResultV1> {
  const ids = z.object({ workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid() }).safeParse(input);
  if (!ids.success) return { ok: false, reason: "INPUT_INVALID" };
  let row: unknown;
  try {
    const result = await input.query(
      "select private.request_evaluation_verifier_job_v1($1::uuid,$2::uuid,$3::uuid) as job",
      [ids.data.workspaceId, ids.data.attemptId, ids.data.evaluationId]);
    row = result.rows[0]?.job;
  } catch {
    return { ok: false, reason: "REQUEST_UNAVAILABLE" };
  }
  const ack = z.strictObject({ schemaVersion: z.literal(1), jobId: z.uuid(), workspaceId: z.uuid(),
    attemptId: z.uuid(), evaluationId: z.uuid(), candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
    state: z.enum(["queued", "leased", "completed", "failed"]), replayed: z.boolean() }).safeParse(row);
  if (!ack.success || ack.data.workspaceId !== ids.data.workspaceId || ack.data.attemptId !== ids.data.attemptId
    || ack.data.evaluationId !== ids.data.evaluationId) return { ok: false, reason: "ACK_INVALID" };
  return { ok: true, jobId: ack.data.jobId, state: ack.data.state, replayed: ack.data.replayed };
}
