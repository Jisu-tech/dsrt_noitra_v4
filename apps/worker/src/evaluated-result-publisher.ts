import { canonicalJson, digestJson } from "@noitra/admission";
import { ExecutionCandidateArtifactV1, ExecutionRequestProofV1 } from "@noitra/contracts/v1";
import { readExecutionCandidateObjectV1 } from "./storage-broker.js";
import { assessPersistedReleaseReadinessV1 } from "./evaluation-release-readiness.js";
import { generatePersistedEvaluationReportV1 } from "./evaluation-report-generation.js";
import { validateExtractiveAnswerPublicationV1 } from "./extractive-answer-publication.js";
import type { Pool } from "pg";
import { z } from "zod";

const PublishReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), state: z.literal("published"), replayed: z.boolean(),
  runId: z.uuid(), laneId: z.uuid(), contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  evaluationDigest: z.string().regex(/^[0-9a-f]{64}$/), releaseReportDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type EvaluatedResultPublicationOutcomeV1 =
  | { status: "published"; receipt: z.infer<typeof PublishReceiptV1> }
  | { status: "withheld"; reasonCode: "CANDIDATE_INELIGIBLE" | "EVALUATION_INELIGIBLE" | "RELEASE_EVIDENCE_INVALID" };

/** Retrieve, revalidate and atomically publish one fully eligible single-node answer. */
export async function publishEvaluatedResultV1(input: {
  pool: Pool;
  workspaceId: string;
  runId: string;
  laneId: string;
  attemptId: string;
  evaluationId: string;
  evidence: {
    requestProof: unknown;
    candidateManifest: unknown;
    candidateHandoff: unknown;
    attestations: unknown;
  };
}): Promise<EvaluatedResultPublicationOutcomeV1> {
  const ids = z.object({ workspaceId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
    attemptId: z.uuid(), evaluationId: z.uuid() }).safeParse(input);
  const proof = ExecutionRequestProofV1.safeParse(input.evidence.requestProof);
  const artifact = ExecutionCandidateArtifactV1.safeParse(input.evidence.candidateManifest);
  if (!ids.success || !proof.success || !artifact.success) throw new Error("RELEASE_INPUT_INVALID");
  const body = artifact.data.body;
  if (body.workspaceId !== input.workspaceId || body.runId !== input.runId
      || body.laneId !== input.laneId || body.attemptId !== input.attemptId
      || (body.declaredMediaType !== "text/plain" && body.declaredMediaType !== "application/json")) {
    throw new Error("RELEASE_CANDIDATE_BINDING_INVALID");
  }
  const bytes = await readExecutionCandidateObjectV1({ pool: input.pool,
    requestProof: proof.data, manifest: artifact.data });
  const content = bytes.toString("utf8");
  if (!Buffer.from(content, "utf8").equals(bytes)) throw new Error("RELEASE_CANDIDATE_ENCODING_INVALID");
  const generated = await generatePersistedEvaluationReportV1({ pool: input.pool,
    workspaceId: input.workspaceId, attemptId: input.attemptId, evaluationId: input.evaluationId });
  if (generated.status !== "generated") throw new Error(`RELEASE_REPORT_${generated.reason}`);
  if (generated.source.evaluationId !== input.evaluationId
      || generated.source.attemptId !== input.attemptId
      || generated.source.evaluationInput.candidateManifestDigest !== artifact.data.digest) {
    throw new Error("RELEASE_REPORT_SOURCE_BINDING_INVALID");
  }
  if (body.declaredMediaType === "application/json") {
    const eligible = await validateExtractiveAnswerPublicationV1({
      pool: input.pool,
      candidateBytes: bytes,
      contentSha256: body.contentSha256,
      schemaValidation: body.schemaValidation,
      planCandidate: generated.source.planCandidate,
      evaluationInput: generated.source.evaluationInput,
      evaluationResult: generated.source.evaluationResult,
    });
    if (!eligible) return { status: "withheld", reasonCode: "CANDIDATE_INELIGIBLE" };
  }
  if (generated.report.body.recommendation !== "eligible"
      || generated.source.evaluationResult.overall !== "all_pass") {
    return { status: "withheld", reasonCode: "EVALUATION_INELIGIBLE" };
  }
  const evidence = {
    candidateHandoff: input.evidence.candidateHandoff,
    candidateBytes: bytes,
    gateAssessmentInput: generated.source.evaluationInput,
    gateAssessment: generated.source.evaluationResult,
    report: generated.report,
    attestations: input.evidence.attestations,
  };
  const readiness = await assessPersistedReleaseReadinessV1({
    query: async (sql, values) => {
      const result = await input.pool.query(sql, [...values]);
      return { rows: result.rows as Array<{ key?: unknown; assessment?: unknown }> };
    },
    evidence,
  });
  if (readiness.status !== "ready_for_publisher_review"
      || readiness.candidateManifestDigest !== artifact.data.digest
      || readiness.contentSha256 !== body.contentSha256) {
    const reasonCode = readiness.status === "withheld" && ["CANDIDATE_INVALID", "CANDIDATE_BYTES_MISMATCH"]
      .includes(readiness.reason) ? "CANDIDATE_INELIGIBLE"
      : readiness.status === "withheld" && ["ASSESSMENT_INVALID", "REPORT_NOT_FULLY_ELIGIBLE"]
        .includes(readiness.reason) ? "EVALUATION_INELIGIBLE" : "RELEASE_EVIDENCE_INVALID";
    return { status: "withheld", reasonCode };
  }
  const report = generated.report;
  if (digestJson(report.body) !== report.digest) throw new Error("RELEASE_REPORT_INVALID");
  const canonicalReportBody = Buffer.from(canonicalJson(report.body), "utf8");
  const result = await input.pool.query(
    "select private.publish_evaluated_lane_result($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::jsonb,$7::bytea,$8::text) as publication",
    [input.workspaceId, input.runId, input.laneId, input.attemptId, input.evaluationId,
      report, canonicalReportBody, content],
  );
  const receipt = PublishReceiptV1.safeParse(result.rows[0]?.publication);
  if (!receipt.success || receipt.data.runId !== input.runId || receipt.data.laneId !== input.laneId
      || receipt.data.contentSha256 !== body.contentSha256
      || receipt.data.releaseReportDigest !== report.digest) {
    throw new Error("RELEASE_PUBLICATION_ACK_INVALID");
  }
  return { status: "published", receipt: receipt.data };
}
