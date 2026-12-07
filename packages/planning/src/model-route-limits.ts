import { digestJson } from "@noitra/admission";
import {
  CapabilityRevisionV1,
  MODEL_CONTEXT_WINDOW_TOKENS_CAPABILITY_V1,
  MODEL_MAX_OUTPUT_TOKENS_CAPABILITY_V1,
} from "@noitra/contracts/v1";
import { z } from "zod";

export type ModelRouteLimitsV1 = {
  contextWindowTokens: number;
  maxOutputTokens: number;
  capabilityRevisionId: string;
  contextEvidenceObservationIds: string[];
  outputEvidenceObservationIds: string[];
  validUntilUtc: string;
};

export type ModelRouteLimitsResultV1 =
  | { ok: true; limits: ModelRouteLimitsV1 }
  | { ok: false; reason: "CAPABILITY_REVISION_INVALID" | "CAPABILITY_REVISION_PIN_MISMATCH"
      | "TOKEN_LIMIT_ASSERTION_UNAVAILABLE" | "TOKEN_LIMIT_ASSERTION_INVALID" | "TOKEN_LIMIT_ASSERTION_EXPIRED" };

/** Resolve exact model context/output limits from current verified registry assertions. */
export function resolveModelRouteLimitsV1(input: {
  capabilityRevision: unknown;
  expectedDeploymentRevisionId: string;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
}): ModelRouteLimitsResultV1 {
  const revision = CapabilityRevisionV1.safeParse(input.capabilityRevision);
  if (!revision.success) return { ok: false, reason: "CAPABILITY_REVISION_INVALID" };
  const { digest, ...body } = revision.data;
  if (digestJson(body) !== digest) return { ok: false, reason: "CAPABILITY_REVISION_INVALID" };
  if (revision.data.deploymentRevisionId !== input.expectedDeploymentRevisionId
    || revision.data.state !== "active" || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !z.iso.datetime().safeParse(input.dispatchDeadlineUtc).success
    || Date.parse(revision.data.observedAtUtc) > Date.parse(input.evaluatedAtUtc)
    || Date.parse(revision.data.validUntilUtc) <= Date.parse(input.dispatchDeadlineUtc)
    || Date.parse(input.dispatchDeadlineUtc) < Date.parse(input.evaluatedAtUtc)) {
    return { ok: false, reason: "CAPABILITY_REVISION_PIN_MISMATCH" };
  }
  const context = revision.data.assertions.find((item) => item.capabilityId === MODEL_CONTEXT_WINDOW_TOKENS_CAPABILITY_V1);
  const output = revision.data.assertions.find((item) => item.capabilityId === MODEL_MAX_OUTPUT_TOKENS_CAPABILITY_V1);
  if (!context || !output) return { ok: false, reason: "TOKEN_LIMIT_ASSERTION_UNAVAILABLE" };
  for (const assertion of [context, output]) {
    if (assertion.status !== "supported" || assertion.value?.kind !== "integer") {
      return { ok: false, reason: "TOKEN_LIMIT_ASSERTION_INVALID" };
    }
    if (!assertion.validUntilUtc || !assertion.testedAtUtc
      || Date.parse(assertion.testedAtUtc) > Date.parse(input.evaluatedAtUtc)
      || Date.parse(assertion.validUntilUtc) <= Date.parse(input.dispatchDeadlineUtc)
      || Date.parse(revision.data.validUntilUtc) <= Date.parse(input.dispatchDeadlineUtc)) {
      return { ok: false, reason: "TOKEN_LIMIT_ASSERTION_EXPIRED" };
    }
  }
  if (context.value?.kind !== "integer" || output.value?.kind !== "integer") {
    return { ok: false, reason: "TOKEN_LIMIT_ASSERTION_INVALID" };
  }
  const contextTokens = BigInt(context.value.value);
  const outputTokens = BigInt(output.value.value);
  if (contextTokens < 1n || outputTokens < 1n || outputTokens > contextTokens
    || contextTokens > 2_147_483_647n || outputTokens > 2_147_483_647n) {
    return { ok: false, reason: "TOKEN_LIMIT_ASSERTION_INVALID" };
  }
  return {
    ok: true,
    limits: {
      contextWindowTokens: Number(contextTokens),
      maxOutputTokens: Number(outputTokens),
      capabilityRevisionId: revision.data.id,
      contextEvidenceObservationIds: context.evidenceObservationIds,
      outputEvidenceObservationIds: output.evidenceObservationIds,
      validUntilUtc: new Date(Math.min(
        Date.parse(revision.data.validUntilUtc), Date.parse(context.validUntilUtc!), Date.parse(output.validUntilUtc!),
      )).toISOString(),
    },
  };
}
