import {
  EvaluationRegisteredGuardrailInputV1,
  NonzeroEventSentinelPsuInputV1,
  NonzeroEventSentinelPsuResultV1,
  ZeroEventSentinelPsuInputV1,
  ZeroEventSentinelPsuResultV1,
  type EvaluationRegisteredGuardrailInput,
  type NonzeroEventSentinelPsuInput,
  type NonzeroEventSentinelPsuResult,
  type ZeroEventSentinelPsuInput,
  type ZeroEventSentinelPsuResult,
} from "@noitra/contracts/v1";
import { digestRegisteredGuardrailSetV1 } from "./registered-guardrails.js";
import { verifyNonzeroEventSentinelPsuV1, verifyZeroEventSentinelPsuV1 } from "./sentinel-bound.js";

export type NonzeroSentinelGuardrailBindingV1 =
  | { ok: false; reason: "INPUT_INVALID" | "SENTINEL_RESULT_INVALID" | "REGISTRATION_DIGEST_MISMATCH" | "SCOPE_MISMATCH" | "GATE_REQUIREMENT_MISMATCH" | "FINDING_ALREADY_PRESENT" }
  | { ok: true; registration: EvaluationRegisteredGuardrailInput };

export type ZeroSentinelGuardrailBindingV1 = NonzeroSentinelGuardrailBindingV1;

type SentinelInput = ZeroEventSentinelPsuInput | NonzeroEventSentinelPsuInput;
type SentinelResult = ZeroEventSentinelPsuResult | NonzeroEventSentinelPsuResult;

function bindVerifiedSentinel(
  registration: EvaluationRegisteredGuardrailInput,
  gateId: string,
  sentinelInput: SentinelInput,
  sentinelResult: SentinelResult,
): NonzeroSentinelGuardrailBindingV1 {
  if (digestRegisteredGuardrailSetV1(registration) !== registration.registrationDigest) {
    return { ok: false, reason: "REGISTRATION_DIGEST_MISMATCH" };
  }
  if (registration.studyId !== sentinelResult.studyId
    || registration.claimSlotId !== sentinelResult.claimSlotId
    || registration.manifestDigest !== sentinelResult.manifestDigest
    || registration.familyClaimCount !== sentinelResult.familyClaimCount
    || sentinelInput.studyId !== sentinelResult.studyId
    || sentinelInput.claimSlotId !== sentinelResult.claimSlotId
    || sentinelInput.manifestDigest !== sentinelResult.manifestDigest
    || sentinelInput.familyClaimCount !== sentinelResult.familyClaimCount) {
    return { ok: false, reason: "SCOPE_MISMATCH" };
  }

  const requirement = registration.requirements.find((item) => item.gateId === gateId);
  if (!requirement
    || requirement.boundSide !== "upper"
    || requirement.strict
    || requirement.populationDigest !== sentinelResult.independentPsuEvidenceDigest
    || requirement.boundMethodRevision !== sentinelResult.method
    || requirement.alpha !== sentinelResult.alphaClaim
    || requirement.minimumIndependentUnitCount !== sentinelResult.minimumRequiredPsuCount
    || requirement.threshold !== sentinelResult.maximumEventRate) {
    return { ok: false, reason: "GATE_REQUIREMENT_MISMATCH" };
  }
  if (registration.findings.some((finding) => finding.gateId === gateId)) {
    return { ok: false, reason: "FINDING_ALREADY_PRESENT" };
  }

  const finding = {
    gateId,
    populationDigest: sentinelResult.independentPsuEvidenceDigest,
    evidenceDigest: sentinelResult.digest,
    independentUnitCount: sentinelResult.independentPsuCount,
    boundMethodRevision: sentinelResult.method,
    alpha: sentinelResult.alphaClaim,
    status: "measured" as const,
    lowerBound: 0,
    upperBound: sentinelResult.conservativeUpperBound,
  };
  const completed = EvaluationRegisteredGuardrailInputV1.safeParse({
    ...registration,
    findings: [...registration.findings, finding].sort((left, right) =>
      left.gateId < right.gateId ? -1 : left.gateId > right.gateId ? 1 : 0),
  });
  return completed.success
    ? { ok: true, registration: completed.data }
    : { ok: false, reason: "INPUT_INVALID" };
}

/**
 * Bind a replay-verified, nonzero-event sentinel result to one frozen upper-bound
 * harm gate. This is deliberately method-specific; zero-event studies must use
 * the separate exact-binomial route, and source authentication remains external.
 */
export function bindNonzeroSentinelToRegisteredGuardrailV1(
  registrationValue: unknown,
  gateId: string,
  sentinelInputValue: unknown,
  sentinelResultValue: unknown,
): NonzeroSentinelGuardrailBindingV1 {
  const registrationParsed = EvaluationRegisteredGuardrailInputV1.safeParse(registrationValue);
  const sentinelInputParsed = NonzeroEventSentinelPsuInputV1.safeParse(sentinelInputValue);
  const sentinelResultParsed = NonzeroEventSentinelPsuResultV1.safeParse(sentinelResultValue);
  if (!registrationParsed.success || !sentinelInputParsed.success || !sentinelResultParsed.success) {
    return { ok: false, reason: "INPUT_INVALID" };
  }

  const registration: EvaluationRegisteredGuardrailInput = registrationParsed.data;
  const sentinelInput: NonzeroEventSentinelPsuInput = sentinelInputParsed.data;
  const sentinelResult: NonzeroEventSentinelPsuResult = sentinelResultParsed.data;
  if (!verifyNonzeroEventSentinelPsuV1(sentinelInput, sentinelResult)) {
    return { ok: false, reason: "SENTINEL_RESULT_INVALID" };
  }
  return bindVerifiedSentinel(registration, gateId, sentinelInput, sentinelResult);
}

/** Bind a replay-verified exact zero-event result to its separately registered method and upper-bound gate. */
export function bindZeroSentinelToRegisteredGuardrailV1(
  registrationValue: unknown,
  gateId: string,
  sentinelInputValue: unknown,
  sentinelResultValue: unknown,
): ZeroSentinelGuardrailBindingV1 {
  const registrationParsed = EvaluationRegisteredGuardrailInputV1.safeParse(registrationValue);
  const sentinelInputParsed = ZeroEventSentinelPsuInputV1.safeParse(sentinelInputValue);
  const sentinelResultParsed = ZeroEventSentinelPsuResultV1.safeParse(sentinelResultValue);
  if (!registrationParsed.success || !sentinelInputParsed.success || !sentinelResultParsed.success) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const registration: EvaluationRegisteredGuardrailInput = registrationParsed.data;
  const sentinelInput: ZeroEventSentinelPsuInput = sentinelInputParsed.data;
  const sentinelResult: ZeroEventSentinelPsuResult = sentinelResultParsed.data;
  if (!verifyZeroEventSentinelPsuV1(sentinelInput, sentinelResult)) {
    return { ok: false, reason: "SENTINEL_RESULT_INVALID" };
  }
  return bindVerifiedSentinel(registration, gateId, sentinelInput, sentinelResult);
}
