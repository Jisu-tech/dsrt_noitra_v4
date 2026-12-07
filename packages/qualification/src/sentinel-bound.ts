import { digestJson } from "@noitra/admission";
import {
  ZeroEventSentinelPsuInputV1,
  ZeroEventSentinelPsuResultV1,
  NonzeroEventSentinelPsuInputV1,
  NonzeroEventSentinelPsuResultV1,
  type ZeroEventSentinelPsuInput,
  type ZeroEventSentinelPsuResult,
  type NonzeroEventSentinelPsuInput,
  type NonzeroEventSentinelPsuResult,
} from "@noitra/contracts/v1";

export type ZeroEventSentinelPsuAnalysisV1 =
  | { ok: false; reason: "INPUT_INVALID" | "OBSERVED_EVENT_REQUIRES_REGISTERED_NONZERO_METHOD" }
  | { ok: true; result: ZeroEventSentinelPsuResult };

export type NonzeroEventSentinelPsuAnalysisV1 =
  | { ok: false; reason: "INPUT_INVALID" }
  | { ok: true; result: NonzeroEventSentinelPsuResult };

/**
 * Compute the exact one-sided zero-event binomial upper bound for independent,
 * unweighted sentinel PSUs. This function deliberately does not generalize to
 * weighted, clustered, stratified, or nonzero-event samples.
 */
export function analyzeZeroEventSentinelPsuV1(inputValue: unknown): ZeroEventSentinelPsuAnalysisV1 {
  const parsed = ZeroEventSentinelPsuInputV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input: ZeroEventSentinelPsuInput = parsed.data;
  if (input.psus.some((psu) => psu.eventObserved)) {
    return { ok: false, reason: "OBSERVED_EVENT_REQUIRES_REGISTERED_NONZERO_METHOD" };
  }

  const independentPsuCount = input.psus.length;
  const formulaBound = -Math.expm1(Math.log(input.alphaClaim) / independentPsuCount);
  // Move the reported float outward with a small absolute rounding margin so boundary decisions fail closed.
  const conservativeUpperBound = Math.min(1, formulaBound + 8 * Number.EPSILON);
  if (!Number.isFinite(conservativeUpperBound) || conservativeUpperBound <= 0 || conservativeUpperBound >= 1) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const reasonCodes: ZeroEventSentinelPsuResult["reasonCodes"] = [
    ...(independentPsuCount < input.minimumRequiredPsuCount ? ["SUPPORT_BELOW_REGISTERED_MINIMUM" as const] : []),
    ...(conservativeUpperBound > input.maximumEventRate ? ["UPPER_BOUND_EXCEEDS_REGISTERED_LIMIT" as const] : []),
  ];
  const body = {
    schemaVersion: 1 as const,
    method: "zero_event_exact_binomial_upper_float64_outward_v1" as const,
    studyId: input.studyId,
    claimSlotId: input.claimSlotId,
    assignmentDigest: input.assignmentDigest,
    manifestDigest: input.manifestDigest,
    inputDigest: digestJson(input),
    independentPsuEvidenceDigest: input.independentPsuEvidenceDigest,
    samplingDesign: input.samplingDesign,
    familyClaimCount: input.familyClaimCount,
    alphaClaim: input.alphaClaim,
    maximumEventRate: input.maximumEventRate,
    minimumRequiredPsuCount: input.minimumRequiredPsuCount,
    independentPsuCount,
    eventCount: 0 as const,
    conservativeUpperBound,
    decision: reasonCodes.length === 0 ? "PASS" as const : "INCONCLUSIVE" as const,
    reasonCodes,
  };
  const result = { ...body, digest: digestJson(body) };
  const validated = ZeroEventSentinelPsuResultV1.safeParse(result);
  return validated.success ? { ok: true, result: validated.data } : { ok: false, reason: "INPUT_INVALID" };
}

/** Recompute the zero-event upper bound and compare the complete sealed result. */
export function verifyZeroEventSentinelPsuV1(inputValue: unknown, resultValue: unknown): boolean {
  const stored = ZeroEventSentinelPsuResultV1.safeParse(resultValue);
  if (!stored.success) return false;
  const replayed = analyzeZeroEventSentinelPsuV1(inputValue);
  return replayed.ok && digestJson(replayed.result) === digestJson(stored.data);
}

/**
 * Compute a one-sided Hoeffding upper bound for nonzero observed events across
 * independent, unweighted sentinel PSUs. The method is distribution-free but
 * intentionally conservative; zero-event studies use the separately registered
 * exact-binomial method instead.
 */
export function analyzeNonzeroEventSentinelPsuV1(inputValue: unknown): NonzeroEventSentinelPsuAnalysisV1 {
  const parsed = NonzeroEventSentinelPsuInputV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input: NonzeroEventSentinelPsuInput = parsed.data;
  const independentPsuCount = input.psus.length;
  const eventCount = input.psus.reduce((count, psu) => count + Number(psu.eventObserved), 0);
  if (eventCount < 1 || eventCount > independentPsuCount) return { ok: false, reason: "INPUT_INVALID" };

  const observedRate = eventCount / independentPsuCount;
  const radius = Math.sqrt(-Math.log(input.alphaClaim) / (2 * independentPsuCount));
  const formulaBound = Math.min(1, observedRate + radius);
  // Account for ordinary binary64 rounding by moving the bound outward.
  const conservativeUpperBound = Math.min(1, formulaBound + 16 * Number.EPSILON);
  if (!Number.isFinite(conservativeUpperBound)) return { ok: false, reason: "INPUT_INVALID" };
  const reasonCodes: NonzeroEventSentinelPsuResult["reasonCodes"] = [
    ...(independentPsuCount < input.minimumRequiredPsuCount ? ["SUPPORT_BELOW_REGISTERED_MINIMUM" as const] : []),
    ...(conservativeUpperBound > input.maximumEventRate ? ["UPPER_BOUND_EXCEEDS_REGISTERED_LIMIT" as const] : []),
  ];
  const body = {
    schemaVersion: 1 as const,
    method: "hoeffding_nonzero_event_upper_v1" as const,
    studyId: input.studyId,
    claimSlotId: input.claimSlotId,
    assignmentDigest: input.assignmentDigest,
    manifestDigest: input.manifestDigest,
    inputDigest: digestJson(input),
    independentPsuEvidenceDigest: input.independentPsuEvidenceDigest,
    samplingDesign: input.samplingDesign,
    familyClaimCount: input.familyClaimCount,
    alphaClaim: input.alphaClaim,
    maximumEventRate: input.maximumEventRate,
    minimumRequiredPsuCount: input.minimumRequiredPsuCount,
    independentPsuCount,
    eventCount,
    conservativeUpperBound,
    decision: reasonCodes.length === 0 ? "PASS" as const : "INCONCLUSIVE" as const,
    reasonCodes,
  };
  const result = { ...body, digest: digestJson(body) };
  const validated = NonzeroEventSentinelPsuResultV1.safeParse(result);
  return validated.success ? { ok: true, result: validated.data } : { ok: false, reason: "INPUT_INVALID" };
}

/** Recompute the exact registered Hoeffding input/result pair for offline replay. */
export function verifyNonzeroEventSentinelPsuV1(inputValue: unknown, resultValue: unknown): boolean {
  const stored = NonzeroEventSentinelPsuResultV1.safeParse(resultValue);
  if (!stored.success) return false;
  const replayed = analyzeNonzeroEventSentinelPsuV1(inputValue);
  return replayed.ok && digestJson(replayed.result) === digestJson(stored.data);
}
