import { Buffer } from "node:buffer";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ExecutionAttemptStatusV1,
  ExecutionCandidateArtifactV1,
  ExecutionNodeJobClaimV1,
} from "@noitra/contracts/v1";
import type { ExecutionAttemptStatus, ExecutionCandidateArtifact } from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const FinishReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  dispatch: z.enum(["known_not_sent", "unknown", "finished"]),
  content: z.enum(["none", "buffering", "candidate_ready", "truncated", "refused", "invalid", "withheld"]),
  // Only the accounting/reconciliation transaction may move an attempt to a
  // settled or adjusted state. This worker RPC records execution outcomes only.
  settlement: z.enum(["reserved", "estimated", "pending"]),
  candidateDigest: Digest.nullable(),
  identityDrift: z.boolean().nullable(),
  finishedAtUtc: z.iso.datetime(),
  replayed: z.boolean(),
});

export type ExecutionAttemptFinishQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ attempt?: unknown }> }>;

/** Fenced, idempotent terminal persistence for one already-consumed model attempt. */
export async function finishExecutionAttemptV1(input: {
  query: ExecutionAttemptFinishQueryV1;
  workerId: string;
  claim: unknown;
  attemptId: string;
  status: unknown;
  outcome: "finished" | "known_not_sent" | "unknown";
  candidate: unknown;
  observations: { flush(): Promise<void> };
  reasonCode?: string;
  identityDrift?: boolean | null;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const status = ExecutionAttemptStatusV1.safeParse(input.status);
  const candidate = input.candidate === null ? null : ExecutionCandidateArtifactV1.safeParse(input.candidate);
  if (!claim.success || !status.success || !z.uuid().safeParse(input.workerId).success
    || !z.uuid().safeParse(input.attemptId).success || status.data.attemptId !== input.attemptId
    || (input.reasonCode !== undefined && !/^[A-Z][A-Z0-9_]{0,63}$/.test(input.reasonCode))
    || (candidate !== null && !candidate.success)) {
    throw new Error("EXECUTION_ATTEMPT_FINISH_INPUT_INVALID");
  }
  if (claim.data.executionKind !== "model" || status.data.settlement === "unstarted"
    || ((status.data.dispatch === "finished") !== (input.outcome === "finished"))
    || ((status.data.dispatch === "known_not_sent") !== (input.outcome === "known_not_sent"))
    || ((status.data.dispatch === "unknown") !== (input.outcome === "unknown"))) {
    throw new Error("EXECUTION_ATTEMPT_FINISH_SCOPE_INVALID");
  }

  const artifact: ExecutionCandidateArtifact | null = candidate === null ? null : candidate.data;
  if ((artifact !== null && (input.outcome !== "finished" || status.data.content !== "candidate_ready"
      || digestJson(artifact.body) !== artifact.digest))
    || (artifact === null && status.data.content === "candidate_ready")
    || (artifact !== null && input.reasonCode !== undefined)) {
    throw new Error("EXECUTION_ATTEMPT_FINISH_CANDIDATE_INVALID");
  }
  const canonicalBody = artifact === null ? null : Buffer.from(canonicalJson(artifact.body), "utf8");
  const identityDrift = input.identityDrift ?? null;
  // Persist all observed frames under the same lease before committing terminal state.
  await input.observations.flush();
  const result = await input.query(
    "select private.finish_execution_attempt($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::text,$8::jsonb,$9::bytea,$10::boolean,$11::text) as attempt",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence,
      input.attemptId, JSON.stringify(status.data), input.outcome, artifact === null ? null : JSON.stringify(artifact),
      canonicalBody, identityDrift, input.reasonCode ?? null],
  );
  const receipt = FinishReceiptV1.safeParse(result.rows[0]?.attempt);
  const expectedDigest = artifact?.body.contentSha256 ?? null;
  if (!receipt.success || receipt.data.attemptId !== input.attemptId
    || receipt.data.dispatch !== status.data.dispatch || receipt.data.content !== status.data.content
    || receipt.data.settlement !== status.data.settlement || receipt.data.candidateDigest !== expectedDigest
    || receipt.data.identityDrift !== identityDrift) {
    throw new Error("EXECUTION_ATTEMPT_FINISH_RECEIPT_INVALID");
  }
  return receipt.data;
}
