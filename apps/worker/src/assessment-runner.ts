import { canonicalJson } from "@noitra/admission";
import { assessSealedPromptIntakeV1 } from "@noitra/assessment";
import { AssessmentJobClaimV1, type SealedIntakeV1 } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { validateAssessmentInputReadV1 } from "./assessment-input.js";

const RULES_REVISION = "assessment-en-basic-v1";

function supportsPromptTextAttachments(intake: SealedIntakeV1): boolean {
  return intake.body.attachments.every((attachment) =>
    (attachment.detectedMediaType === "text/plain" || attachment.detectedMediaType === "text/markdown")
    && attachment.representations.length > 0
    && attachment.representations.every((representation) => representation.kind === "text"
      && representation.locatorKind === "line" && representation.normalizerRevision === "n4-02-text-1"));
}

async function failClaimedAssessment(pool: Pool, workerId: string, claim: ReturnType<typeof AssessmentJobClaimV1.parse>, reason: string): Promise<void> {
  await pool.query(
    "select private.fail_assessment_orchestration_job($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::bigint,$6::text)",
    [workerId, claim.workspaceId, claim.runId, claim.jobId, claim.fence, reason],
  );
  console.error(JSON.stringify({ level: "error", event: "assessment_stage_failed", runId: claim.runId, jobId: claim.jobId, reason }));
}

/** Claim and process at most one persisted assessment stage. Returns false when the queue is empty. */
export async function processOneAssessmentOrchestrationJob(pool: Pool, workerId: string): Promise<boolean> {
  const reaped = await pool.query<{ count: number }>(
    "select private.reap_expired_assessment_orchestration_jobs($1::uuid,$2::integer) as count",
    [workerId, 20],
  );
  const reapedCount = reaped.rows[0]?.count ?? 0;
  if (reapedCount > 0) console.warn(JSON.stringify({ level: "warn", event: "assessment_expired_jobs_failed", count: reapedCount }));

  const claimResult = await pool.query<{ job: unknown }>(
    "select private.claim_assessment_orchestration_job($1::uuid,$2::integer) as job",
    [workerId, 30],
  );
  const rawClaim = claimResult.rows[0]?.job;
  if (rawClaim === null || rawClaim === undefined) return false;
  const parsedClaim = AssessmentJobClaimV1.safeParse(rawClaim);
  if (!parsedClaim.success) throw new Error("ASSESSMENT_CLAIM_INVALID");
  const claim = parsedClaim.data;

  const readResult = await pool.query<{ input: unknown }>(
    "select private.read_assessment_input($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::bigint) as input",
    [workerId, claim.workspaceId, claim.runId, claim.jobId, claim.fence],
  );
  const input = validateAssessmentInputReadV1(readResult.rows[0]?.input, claim);
  if (!input.ok) {
    if (claim.jobKind === "preflight") {
      const reason = input.reason === "INPUT_DIGEST_MISMATCH" ? "INPUT_DIGEST_MISMATCH" : "INPUT_SCHEMA_INVALID";
      await pool.query(
        "select private.publish_assessment_preflight($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::bigint,$6::text,'blocked',$7::text)",
        [workerId, claim.workspaceId, claim.runId, claim.jobId, claim.fence, claim.inputDigest, reason],
      );
      console.info(JSON.stringify({ level: "warn", event: "assessment_preflight_blocked", runId: claim.runId, reason }));
      return true;
    }
    await failClaimedAssessment(pool, workerId, claim, "ASSESSMENT_INPUT_REJECTED");
    return true;
  }

  if (claim.jobKind === "preflight") {
    const supported = input.intake.body.taskTextSource.kind === "prompt" && supportsPromptTextAttachments(input.intake);
    const disposition = supported ? "allowed" : "blocked";
    const reason = supported ? null : "UNSUPPORTED_INPUT_SHAPE";
    await pool.query(
      "select private.publish_assessment_preflight($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text)",
      [workerId, claim.workspaceId, claim.runId, claim.jobId, claim.fence, claim.inputDigest, disposition, reason],
    );
    console.info(JSON.stringify({ level: "info", event: "assessment_preflight_published", runId: claim.runId, disposition, reason }));
    return true;
  }

  if (claim.laneId === null || input.command.laneKind === null
    || input.intake.body.taskTextSource.kind !== "prompt" || !supportsPromptTextAttachments(input.intake)) {
    await failClaimedAssessment(pool, workerId, claim, "ASSESSMENT_INPUT_UNSUPPORTED");
    return true;
  }
  const assessed = assessSealedPromptIntakeV1({
    schemaVersion: 1,
    intake: input.intake,
    lane: input.command.laneKind,
    policyRevision: input.command.policyRevision,
    taxonomyRevision: input.command.taxonomyRevision,
    rulesRevision: RULES_REVISION,
  });
  if (!assessed.ok) {
    await failClaimedAssessment(pool, workerId, claim, "ASSESSMENT_KERNEL_REJECTED");
    return true;
  }

  const body = assessed.assessment.body;
  const canonicalBody = Buffer.from(canonicalJson(body), "utf8");
  await pool.query(
    "select private.publish_assessment_result($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::jsonb,$8::bytea,null,$9::text,$10::text,null,'deterministic')",
    [workerId, claim.workspaceId, claim.runId, claim.laneId, claim.jobId, claim.fence,
      body, canonicalBody, assessed.assessment.digest, body.decision.kind],
  );
  console.info(JSON.stringify({ level: "info", event: "assessment_result_published", runId: claim.runId, laneId: claim.laneId, disposition: body.decision.kind }));
  return true;
}
