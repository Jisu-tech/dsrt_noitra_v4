import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, ExecutionRequestProofV1 } from "@noitra/contracts/v1";
import { readExecutionCandidateObjectV1 } from "./storage-broker.js";
import { readExecutionNodeCandidateV1 } from "./execution-node-artifact-persistence.js";
import { throwIfWorkByokRawAnswerAbortedV1, validateWorkByokRawAnswerBytesV1, WorkByokRawAnswerFailureCodeV1 } from "./work-byok-raw-answer-contract.js";
import type { ExecutionNodeQueueQueryV1 } from "./execution-node-queue.js";
import type { Pool } from "pg";
import { z } from "zod";
export { workByokRawCandidateRejectionCodeV1, throwIfWorkByokRawAnswerAbortedV1, validateWorkByokRawAnswerBytesV1 } from "./work-byok-raw-answer-contract.js";

const PublicationReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  state: z.literal("published"),
  replayed: z.boolean(),
  runId: z.uuid(),
  laneId: z.uuid(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Publish only the verified text candidate from a plan-free Work or War Soul Raw BYOK node. */
export async function publishWorkByokRawAnswerV1(input: {
  pool: Pool;
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  requestProof: unknown;
  signal?: AbortSignal;
}): Promise<z.infer<typeof PublicationReceiptV1>> {
  throwIfWorkByokRawAnswerAbortedV1(input.signal);
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  if (!claim.success || !nodeInputs.success || !proof.success
    || (nodeInputs.data.routeBinding.mode !== "work" && nodeInputs.data.routeBinding.mode !== "war_soul")
    || nodeInputs.data.routeBinding.lane !== "raw"
    || nodeInputs.data.routeBinding.planDigest !== undefined || !nodeInputs.data.routeBinding.baselineContractDigest
    || nodeInputs.data.routeBinding.nodes.length !== 1 || claim.data.executionKind !== "model"
    || claim.data.dependsOn.length !== 0 || nodeInputs.data.planNode !== undefined
    || claim.data.workspaceId !== nodeInputs.data.workspaceId || claim.data.runId !== nodeInputs.data.runId
    || claim.data.laneId !== nodeInputs.data.laneId || claim.data.nodeId !== nodeInputs.data.nodeId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.leaseFence !== nodeInputs.data.leaseFence
    || input.workerId !== nodeInputs.data.leaseOwner
    || proof.data.workspaceId !== claim.data.workspaceId || proof.data.runId !== claim.data.runId
    || proof.data.laneId !== claim.data.laneId || proof.data.nodeId !== claim.data.nodeId
    || proof.data.bindingGeneration !== claim.data.stageGeneration
    || proof.data.routeBindingDigest !== nodeInputs.data.routeBindingDigest
    || proof.data.outputSchemaDigest !== null || proof.data.outputSchemaValidatorRevision !== null) {
    throw new Error(WorkByokRawAnswerFailureCodeV1.answerScopeInvalid);
  }

  const candidate = await readExecutionNodeCandidateV1({
    query: input.query,
    workerId: input.workerId,
    claim: claim.data,
    nodeInputs: nodeInputs.data,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (candidate.requestProof.digest !== proof.data.digest
    || candidate.candidateManifest.body.declaredMediaType !== "text/plain"
    || candidate.candidateManifest.body.schemaValidation !== null
    || candidate.candidateManifest.body.attemptId !== proof.data.attemptId
    || candidate.candidateManifest.body.requestProofDigest !== proof.data.digest) {
    throw new Error(WorkByokRawAnswerFailureCodeV1.candidateScopeInvalid);
  }
  const bytes = await readExecutionCandidateObjectV1({
    pool: input.pool,
    requestProof: candidate.requestProof,
    manifest: candidate.candidateManifest,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  throwIfWorkByokRawAnswerAbortedV1(input.signal);
  const content = validateWorkByokRawAnswerBytesV1(bytes,
    candidate.candidateManifest.body.byteLength);
  throwIfWorkByokRawAnswerAbortedV1(input.signal);

  const result = await input.pool.query(
    "select private.publish_work_byok_raw_answer($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text) as publication",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence,
      proof.data.attemptId, content],
  );
  const receipt = PublicationReceiptV1.safeParse(result.rows[0]?.publication);
  if (!receipt.success || receipt.data.runId !== claim.data.runId || receipt.data.laneId !== claim.data.laneId
    || receipt.data.contentSha256 !== candidate.candidateManifest.body.contentSha256) {
    throw new Error("WORK_BYOK_RAW_PUBLICATION_RECEIPT_INVALID");
  }
  return receipt.data;
}
