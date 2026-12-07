import { sealEvaluationReportV1, deriveDeliverableDispositionsV1 } from "@noitra/evaluation";
import type { EvaluationDeliverableSourceV1 } from "./evaluation-deliverable-source.js";
import { readEvaluationDeliverableSourceV1 } from "./evaluation-deliverable-source.js";
import { persistEvaluationDispositionManifestV1 } from "./evaluation-disposition-persistence.js";
import type { Pool } from "pg";

export type PersistedEvaluationReportResultV1 =
  | { status: "generated"; source: EvaluationDeliverableSourceV1; report: NonNullable<ReturnType<typeof sealEvaluationReportV1>>;
      dispositionManifest: Extract<ReturnType<typeof deriveDeliverableDispositionsV1>, { status: "derived" }> ["manifest"] }
  | { status: "withheld"; reason: "INPUT_INVALID" | "SOURCE_INVALID" | "ASSESSMENT_INVALID" | "PLAN_GATE_MAPPING_INVALID"
      | "REPORT_INVALID" | "PERSISTENCE_ACK_INVALID" | "MANIFEST_INVALID" | "SOURCE_BINDING_INVALID" };

/** Generate report fields only from the worker-only persisted plan and receipt-assessment source. */
export async function generatePersistedEvaluationReportV1(input: {
  pool: Pool;
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
}): Promise<PersistedEvaluationReportResultV1> {
  const sourceResult = await readEvaluationDeliverableSourceV1(input);
  if (!sourceResult.ok) return { status: "withheld", reason: sourceResult.reason };
  const source = sourceResult.source;
  const dispositionResult = deriveDeliverableDispositionsV1({
    planCandidate: source.planCandidate,
    gateAssessmentInput: source.evaluationInput,
    gateAssessment: source.evaluationResult,
  });
  if (dispositionResult.status !== "derived") {
    return { status: "withheld", reason: dispositionResult.reason === "PLAN_GATE_MAPPING_INVALID"
      ? "PLAN_GATE_MAPPING_INVALID" : dispositionResult.reason === "ASSESSMENT_INVALID"
        ? "ASSESSMENT_INVALID" : dispositionResult.reason === "INPUT_INVALID"
          ? "SOURCE_INVALID" : "SOURCE_INVALID" };
  }
  const dispositions = dispositionResult.manifest.body.deliverables;

  const eligibleDeliverableIds = dispositions.filter((item) => item.status === "eligible")
    .map((item) => item.deliverableId).sort(compareIds);
  const omittedDeliverableIds = dispositions.filter((item) => item.status === "withheld")
    .map((item) => item.deliverableId).sort(compareIds);
  const hasUnmappedAssessmentFailure = dispositions.some((item) =>
    item.reasonCodes.includes("ASSESSMENT_HAS_UNMAPPED_FAILURE"));
  const unresolvedGateIds = hasUnmappedAssessmentFailure
    ? source.evaluationInput.gates.filter((gate) => gate.mandatory).map((gate) => gate.gateId).sort(compareIds)
    : [...new Set(dispositions.flatMap((item) => item.blockingGateIds))].sort(compareIds);
  const recommendation = eligibleDeliverableIds.length === 0 ? "withhold" as const
    : omittedDeliverableIds.length > 0 ? "eligible_partial" as const : "eligible" as const;
  const report = sealEvaluationReportV1({
    schemaVersion: 1,
    intakeDigest: source.evaluationInput.intakeDigest,
    subjectManifestDigest: source.evaluationInput.subjectManifestDigest,
    scopeDigest: source.evaluationInput.scopeDigest,
    rubricDigest: source.evaluationInput.rubricDigest,
    evaluationPolicyRevision: source.evaluationInput.evaluationPolicyRevision,
    receiptDigests: source.evaluationInput.receipts.map((receipt) => receipt.digest).sort(compareIds),
    unresolvedGateIds,
    defects: [],
    eligibleDeliverableIds,
    omittedDeliverableIds,
    recommendation,
  });
  if (!report) return { status: "withheld", reason: "REPORT_INVALID" };
  const persisted = await persistEvaluationDispositionManifestV1({
    pool: input.pool,
    workspaceId: input.workspaceId,
    attemptId: input.attemptId,
    evaluationId: input.evaluationId,
    manifest: dispositionResult.manifest,
    planDigest: source.planCandidate.digest,
    assessmentDigest: source.evaluationResult.digest,
  });
  if (!persisted.ok) return { status: "withheld", reason: persisted.reason };
  return { status: "generated", source, report, dispositionManifest: dispositionResult.manifest };
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
