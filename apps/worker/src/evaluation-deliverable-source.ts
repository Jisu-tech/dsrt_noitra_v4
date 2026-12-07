import { digestJson } from "@noitra/admission";
import {
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { verifyEvaluationGateAssessmentV1 } from "@noitra/evaluation";
import type { Pool } from "pg";
import { z } from "zod";

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  attemptId: z.uuid(),
  routeBindingId: z.uuid(),
  routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  routeDecisionId: z.uuid(),
  routeDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  planCandidate: PlanCandidateV1,
  evaluationId: z.uuid(),
  evaluationInput: EvaluationGateAssessmentInputV1,
  evaluationResult: EvaluationGateAssessmentResultV1,
  evaluationInputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  evaluationResultDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type EvaluationDeliverableSourceV1 = z.infer<typeof SourceV1>;
export type EvaluationDeliverableSourceResultV1 =
  | { ok: true; source: EvaluationDeliverableSourceV1 }
  | { ok: false; reason: "INPUT_INVALID" | "SOURCE_INVALID" | "ASSESSMENT_INVALID" };

/** Read the exact settled attempt, persisted receipt assessment, and route-pinned plan from the worker-only SQL source. */
export async function readEvaluationDeliverableSourceV1(input: {
  pool: Pool;
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
}): Promise<EvaluationDeliverableSourceResultV1> {
  const ids = z.object({ workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid() }).safeParse(input);
  if (!ids.success) return { ok: false, reason: "INPUT_INVALID" };
  const result = await input.pool.query<{ source: unknown }>(
    "select private.read_evaluation_deliverable_sources_v1($1::uuid,$2::uuid,$3::uuid) as source",
    [ids.data.workspaceId, ids.data.attemptId, ids.data.evaluationId],
  );
  const raw = result.rows[0]?.source;
  const source = SourceV1.safeParse(raw);
  if (!source.success || source.data.workspaceId !== ids.data.workspaceId
    || source.data.attemptId !== ids.data.attemptId || source.data.evaluationId !== ids.data.evaluationId
    || digestJson(source.data.planCandidate.body) !== source.data.planCandidate.digest
    || digestJson(source.data.evaluationInput) !== source.data.evaluationInputDigest
    || digestJson(source.data.evaluationResult) !== source.data.evaluationResultDigest
    || source.data.planCandidate.body.intakeDigest !== source.data.evaluationInput.intakeDigest
    || source.data.planCandidate.body.scopeDigest !== source.data.evaluationInput.scopeDigest) {
    return { ok: false, reason: "SOURCE_INVALID" };
  }
  if (!verifyEvaluationGateAssessmentV1(source.data.evaluationInput, source.data.evaluationResult)) {
    return { ok: false, reason: "ASSESSMENT_INVALID" };
  }
  return { ok: true, source: source.data };
}
