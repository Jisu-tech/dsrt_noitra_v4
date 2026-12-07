import { digestJson } from "@noitra/admission";
import {
  EvaluationBodyV1,
  EvaluationReportV1,
  type EvaluationReport,
} from "@noitra/contracts/v1";

/** Seal a bounded evaluation report after schema validation; this does not authenticate its sources or authorize release. */
export function sealEvaluationReportV1(value: unknown): EvaluationReport | null {
  const body = EvaluationBodyV1.safeParse(value);
  if (!body.success) return null;
  return { schemaVersion: 1, body: body.data, digest: digestJson(body.data) };
}

/** Verify canonical report integrity only; the caller must authenticate the candidate, receipts, policy and current access. */
export function verifyEvaluationReportV1(value: unknown): EvaluationReport | null {
  const report = EvaluationReportV1.safeParse(value);
  if (!report.success || digestJson(report.data.body) !== report.data.digest) return null;
  return report.data;
}
