import { digestJson } from "@noitra/admission";
import {
  EvaluationGatePolicyBodyV1,
  EvaluationGatePolicyRevisionV1,
  type EvaluationGatePolicyRevision,
} from "@noitra/contracts/v1";

/** Seal the complete immutable gate declaration set for one policy and rubric revision. */
export function sealEvaluationGatePolicyV1(value: unknown): EvaluationGatePolicyRevision | null {
  const body = EvaluationGatePolicyBodyV1.safeParse(value);
  if (!body.success) return null;
  return { ...body.data, digest: digestJson(body.data) };
}

/** Verify the registered gate declaration set digest before using it as an authority input. */
export function verifyEvaluationGatePolicyV1(value: unknown): EvaluationGatePolicyRevision | null {
  const policy = EvaluationGatePolicyRevisionV1.safeParse(value);
  if (!policy.success) return null;
  const { digest, ...body } = policy.data;
  return digestJson(body) === digest ? policy.data : null;
}
