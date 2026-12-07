import { digestJson } from "@noitra/admission";
import {
  EvaluationRegisteredGuardrailInputV1,
  EvaluationRegisteredGuardrailResultV1,
  type EvaluationRegisteredGuardrailInput,
  type EvaluationRegisteredGuardrailResult,
} from "@noitra/contracts/v1";

type GuardrailDecision = "PASS" | "FAIL" | "INCONCLUSIVE";

function registrationBody(input: EvaluationRegisteredGuardrailInput) {
  return {
    schemaVersion: 1,
    studyId: input.studyId,
    claimSlotId: input.claimSlotId,
    manifestDigest: input.manifestDigest,
    familyClaimCount: input.familyClaimCount,
    requirements: input.requirements,
  };
}

/** Digest the exact preregistered gate set, excluding all post-outcome findings. */
export function digestRegisteredGuardrailSetV1(inputValue: unknown): string | null {
  const parsed = EvaluationRegisteredGuardrailInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  return digestJson(registrationBody(parsed.data));
}

/**
 * Evaluate every preregistered one-sided guardrail against its bound evidence.
 * The caller must authenticate the frozen registration and source evidence digests before use;
 * this function verifies completeness, identity, support, bound method and threshold arithmetic.
 */
export function analyzeRegisteredGuardrailsV1(inputValue: unknown): EvaluationRegisteredGuardrailResult | null {
  const parsed = EvaluationRegisteredGuardrailInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const input: EvaluationRegisteredGuardrailInput = parsed.data;
  if (digestJson(registrationBody(input)) !== input.registrationDigest) return null;
  const findingsById = new Map(input.findings.map((finding) => [finding.gateId, finding]));
  const findings: EvaluationRegisteredGuardrailResult["findings"] = [];

  for (const requirement of input.requirements) {
    const finding = findingsById.get(requirement.gateId);
    if (!finding) {
      findings.push({
        gateId: requirement.gateId,
        evidenceDigest: null,
        independentUnitCount: 0,
        lowerBound: null,
        upperBound: null,
        decision: "INCONCLUSIVE",
        reasonCode: "EVIDENCE_UNRESOLVED",
      });
      continue;
    }

    let decision: GuardrailDecision = "INCONCLUSIVE";
    let reasonCode: "LOW_SUPPORT" | "EVIDENCE_UNRESOLVED" | "BOUNDARY_NOT_ESTABLISHED" | null = null;
    if (finding.independentUnitCount < requirement.minimumIndependentUnitCount) {
      reasonCode = "LOW_SUPPORT";
    } else if (finding.populationDigest !== requirement.populationDigest
      || finding.boundMethodRevision !== requirement.boundMethodRevision
      || finding.alpha !== requirement.alpha
      || finding.status === "unresolved") {
      reasonCode = "EVIDENCE_UNRESOLVED";
    } else {
      const pass = requirement.boundSide === "lower"
        ? requirement.strict ? finding.lowerBound > requirement.threshold : finding.lowerBound >= requirement.threshold
        : requirement.strict ? finding.upperBound < requirement.threshold : finding.upperBound <= requirement.threshold;
      const fail = requirement.boundSide === "lower"
        ? requirement.strict ? finding.upperBound <= requirement.threshold : finding.upperBound < requirement.threshold
        : requirement.strict ? finding.lowerBound >= requirement.threshold : finding.lowerBound > requirement.threshold;
      if (pass) decision = "PASS";
      else if (fail) decision = "FAIL";
      else reasonCode = "BOUNDARY_NOT_ESTABLISHED";
    }

    findings.push({
      gateId: requirement.gateId,
      evidenceDigest: finding.evidenceDigest,
      independentUnitCount: finding.independentUnitCount,
      lowerBound: finding.status === "measured" ? finding.lowerBound : null,
      upperBound: finding.status === "measured" ? finding.upperBound : null,
      decision,
      reasonCode,
    });
  }

  const decision: GuardrailDecision = findings.some((item) => item.decision === "FAIL") ? "FAIL"
    : findings.some((item) => item.decision !== "PASS") ? "INCONCLUSIVE" : "PASS";
  const body = {
    schemaVersion: 1 as const,
    studyId: input.studyId,
    claimSlotId: input.claimSlotId,
    manifestDigest: input.manifestDigest,
    registrationDigest: input.registrationDigest,
    inputDigest: digestJson(input),
    familyClaimCount: input.familyClaimCount,
    findings,
    decision,
  };
  const result = { ...body, digest: digestJson(body) };
  return EvaluationRegisteredGuardrailResultV1.safeParse(result).success ? result : null;
}

/** Replay the exact guardrail result from the sealed input and compare its content digest. */
export function verifyRegisteredGuardrailsV1(inputValue: unknown, resultValue: unknown): boolean {
  const stored = EvaluationRegisteredGuardrailResultV1.safeParse(resultValue);
  if (!stored.success) return false;
  const replayed = analyzeRegisteredGuardrailsV1(inputValue);
  return replayed !== null && digestJson(replayed) === digestJson(stored.data);
}
