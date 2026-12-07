import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ExecutionCandidateArtifactV1,
  ExecutionRequestProofV1,
  ExecutionAttemptStatusV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { verifyExecutionRequestProofV1 } from "@noitra/execution";
import type { Pool } from "pg";
import { z } from "zod";
import { readExecutionCandidateObjectV1 } from "./storage-broker.js";

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  attemptId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  attemptStatus: ExecutionAttemptStatusV1,
  requestProof: ExecutionRequestProofV1,
  candidateManifest: ExecutionCandidateArtifactV1,
  routeBindingId: z.uuid(),
  routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  routeDecisionId: z.uuid(),
  routeDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  planCandidate: PlanCandidateV1,
});

const BootstrapAckV1 = z.strictObject({
  schemaVersion: z.literal(1),
  seed: z.strictObject({
    schemaVersion: z.literal(1),
    evaluationId: z.uuid(),
    inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
    resultDigest: z.string().regex(/^[0-9a-f]{64}$/),
    overall: z.literal("incomplete"),
    interpretation: z.literal("receipt_binding_only"),
    replayed: z.boolean(),
  }),
  job: z.strictObject({
    schemaVersion: z.literal(1),
    jobId: z.uuid(),
    workspaceId: z.uuid(),
    attemptId: z.uuid(),
    evaluationId: z.uuid(),
    candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
    state: z.enum(["queued", "leased", "completed", "failed"]),
    replayed: z.boolean(),
  }),
});

export type EvaluationVerifierBootstrapResultV1 =
  | { status: "queued"; evaluationId: string; jobId: string; replayed: boolean }
  | { status: "unavailable"; reason: "INPUT_INVALID" | "SOURCE_UNAVAILABLE" | "SOURCE_INVALID"
      | "CANDIDATE_UNAVAILABLE" | "POLICY_UNAVAILABLE" | "POLICY_INVALID" | "SEED_UNAVAILABLE"
      | "PERSISTENCE_UNAVAILABLE" | "ACK_INVALID" };

/**
 * Create the first evaluation row and verifier job for one settled attempt.
 * Candidate bytes and policy are independently checked before the atomic RPC;
 * that RPC repeats the authoritative database checks under its own transaction.
 */
export async function bootstrapEvaluationVerifierJobV1(input: {
  pool: Pool;
  bootstrapJobId: string;
  leaseFence: string;
  workspaceId: string;
  attemptId: string;
}): Promise<EvaluationVerifierBootstrapResultV1> {
  const ids = z.object({ bootstrapJobId: z.uuid(), leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
    workspaceId: z.uuid(), attemptId: z.uuid() }).safeParse(input);
  if (!ids.success) return { status: "unavailable", reason: "INPUT_INVALID" };

  let rawSource: unknown;
  try {
    const result = await input.pool.query<{ source: unknown }>(
      "select private.read_evaluation_verifier_bootstrap_source_v1($1::uuid,$2::uuid) as source",
      [ids.data.workspaceId, ids.data.attemptId],
    );
    rawSource = result.rows[0]?.source;
  } catch {
    return { status: "unavailable", reason: "SOURCE_UNAVAILABLE" };
  }
  const parsed = SourceV1.safeParse(rawSource);
  if (!parsed.success || parsed.data.workspaceId !== ids.data.workspaceId
    || parsed.data.attemptId !== ids.data.attemptId
    || parsed.data.attemptStatus.attemptId !== parsed.data.attemptId
    || parsed.data.attemptStatus.dispatch !== "finished"
    || parsed.data.attemptStatus.content !== "candidate_ready"
    || !["settled", "adjusted"].includes(parsed.data.attemptStatus.settlement)
    || !verifyExecutionRequestProofV1(parsed.data.requestProof)
    || parsed.data.requestProof.workspaceId !== parsed.data.workspaceId
    || parsed.data.requestProof.attemptId !== parsed.data.attemptId
    || parsed.data.requestProof.runId !== parsed.data.runId
    || parsed.data.requestProof.laneId !== parsed.data.laneId
    || parsed.data.requestProof.bindingGeneration !== parsed.data.stageGeneration
    || parsed.data.requestProof.routeBindingDigest !== parsed.data.routeBindingDigest
    || parsed.data.candidateManifest.digest !== digestJson(parsed.data.candidateManifest.body)
    || parsed.data.candidateManifest.body.workspaceId !== parsed.data.workspaceId
    || parsed.data.candidateManifest.body.attemptId !== parsed.data.attemptId
    || parsed.data.candidateManifest.body.runId !== parsed.data.runId
    || parsed.data.candidateManifest.body.laneId !== parsed.data.laneId
    || parsed.data.candidateManifest.body.bindingGeneration !== parsed.data.stageGeneration
    || parsed.data.candidateManifest.body.requestProofDigest !== parsed.data.requestProof.digest
    || parsed.data.candidateManifest.body.nodeId !== parsed.data.requestProof.nodeId
    || digestJson(parsed.data.planCandidate.body) !== parsed.data.planCandidate.digest
    || parsed.data.planCandidate.body.scopeDigest.length !== 64
    || parsed.data.planCandidate.body.lane !== "noitra"
    || !parsed.data.planCandidate.body.evaluationProfile
    || parsed.data.planCandidate.body.finalPorts.length !== 1
    || parsed.data.planCandidate.body.finalPorts[0]?.nodeId !== parsed.data.requestProof.nodeId
    || !parsed.data.planCandidate.body.nodes.some((node) => node.id === parsed.data.requestProof.nodeId && node.kind === "generate")) {
    return { status: "unavailable", reason: "SOURCE_INVALID" };
  }

  const source = parsed.data;
  let candidateBytes: Uint8Array;
  try {
    candidateBytes = await readExecutionCandidateObjectV1({ pool: input.pool,
      requestProof: source.requestProof, manifest: source.candidateManifest });
  } catch {
    return { status: "unavailable", reason: "CANDIDATE_UNAVAILABLE" };
  }
  let evaluation: typeof import("@noitra/evaluation");
  try {
    evaluation = await import("@noitra/evaluation");
  } catch {
    return { status: "unavailable", reason: "POLICY_UNAVAILABLE" };
  }
  const handoff = evaluation.bindEvaluationCandidateV1({ expectedRunId: source.runId, expectedLaneId: source.laneId,
    requestProof: source.requestProof, attemptStatus: source.attemptStatus,
    candidateManifest: source.candidateManifest, candidateBytes });
  if (handoff.status !== "ready_for_evaluation" || handoff.attemptId !== source.attemptId) {
    return { status: "unavailable", reason: "CANDIDATE_UNAVAILABLE" };
  }

  let policyRead: Awaited<ReturnType<typeof evaluation.readRegisteredEvaluationGatePolicyV1>>;
  try {
    policyRead = await evaluation.readRegisteredEvaluationGatePolicyV1({ query: (sql, values) => input.pool.query(sql, [...values]),
      evaluationPolicyRevision: source.planCandidate.body.evaluationProfile?.evaluationPolicyRevision ?? "",
      rubricDigest: source.planCandidate.body.evaluationProfile?.rubricDigest ?? "" });
  } catch {
    return { status: "unavailable", reason: "POLICY_UNAVAILABLE" };
  }
  if (!policyRead.ok) return { status: "unavailable", reason: policyRead.reason === "POLICY_INVALID"
    ? "POLICY_INVALID" : "POLICY_UNAVAILABLE" };

  const seed = evaluation.createEvaluationAssessmentBootstrapV1({
    coordinates: { runId: source.runId, laneId: source.laneId, attemptId: source.attemptId,
      stageGeneration: source.stageGeneration },
    planCandidate: source.planCandidate,
    candidateHandoff: handoff,
    policy: policyRead.policy,
  });
  if (seed.status !== "ready") return { status: "unavailable", reason: "SEED_UNAVAILABLE" };

  const canonicalHandoffBody = Buffer.from(canonicalJson(Object.fromEntries(
    Object.entries(handoff).filter(([key]) => key !== "digest")),), "utf8");
  const canonicalInput = Buffer.from(canonicalJson(seed.input), "utf8");
  const { digest: _resultDigest, ...resultBody } = seed.result;
  const canonicalResult = Buffer.from(canonicalJson(seed.result), "utf8");
  const canonicalResultBody = Buffer.from(canonicalJson(resultBody), "utf8");
  let rawAck: unknown;
  try {
    const result = await input.pool.query<{ bootstrap: unknown }>(
      "select private.bootstrap_evaluation_verifier_job_with_outbox_v1($1::uuid,$2::bigint,$3::uuid,$4::uuid,$5::jsonb,$6::bytea,$7::jsonb,$8::bytea,$9::text,$10::jsonb,$11::bytea,$12::bytea,$13::text) as bootstrap",
      [ids.data.bootstrapJobId, ids.data.leaseFence, ids.data.workspaceId, ids.data.attemptId,
        handoff, canonicalHandoffBody, seed.input, canonicalInput, digestJson(seed.input),
        seed.result, canonicalResult, canonicalResultBody, digestJson(seed.result)],
    );
    rawAck = result.rows[0]?.bootstrap;
  } catch {
    return { status: "unavailable", reason: "PERSISTENCE_UNAVAILABLE" };
  }
  const ack = BootstrapAckV1.safeParse(rawAck);
  if (!ack.success || ack.data.seed.inputDigest !== digestJson(seed.input)
    || ack.data.seed.resultDigest !== digestJson(seed.result)
    || ack.data.job.workspaceId !== source.workspaceId || ack.data.job.attemptId !== source.attemptId
    || ack.data.job.evaluationId !== ack.data.seed.evaluationId
    || ack.data.job.candidateManifestDigest !== source.candidateManifest.digest) {
    return { status: "unavailable", reason: "ACK_INVALID" };
  }
  return { status: "queued", evaluationId: ack.data.seed.evaluationId,
    jobId: ack.data.job.jobId, replayed: ack.data.seed.replayed && ack.data.job.replayed };
}
