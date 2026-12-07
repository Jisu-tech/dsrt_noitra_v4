import { createHash } from "node:crypto";
import { CANONICAL_JSON_REVISION_V1, canonicalJson, digestJson } from "@noitra/admission";
import {
  EvaluationDeterministicCheckInputV1,
  EvaluationGateDefinitionV1,
  EvaluationPredicateObservationV1,
  type EvaluationDeterministicCheckInput,
  type EvaluationGateReceipt,
} from "@noitra/contracts/v1";
import { sealEvaluationGateReceiptV1 } from "./gate-receipts.js";
import { verifyExactSourceSpanLinkageV1 } from "./source-span-linkage.js";
import { z } from "zod";

export type EvaluationDeterministicCheckResultV1 =
  | { status: "recorded"; receipt: EvaluationGateReceipt; missingItemIds: string[]; calculation: { amount: string; unit: string; evidenceDigest: string } | null }
  | { status: "unavailable"; reason: "INPUT_INVALID" | "GATE_BINDING_INVALID" | "GATE_NOT_APPLICABLE"
      | "SCOPE_MISMATCH" | "PREDICATE_UNSUPPORTED" | "PREDICATE_CONFIG_MISMATCH"
      | "VERIFIER_NOT_ELIGIBLE" | "OBSERVATION_TARGET_MISMATCH" | "REQUIRED_EVIDENCE_MISSING"
      | "OBSERVATION_LIMIT_EXCEEDED" | "OBSERVATION_DIGEST_MISMATCH" | "OBSERVATION_BINDING_MISMATCH"
      | "TARGET_TEXT_INVALID" | "TARGET_JSON_INVALID" | "SOURCE_EVIDENCE_INVALID" };

export type BoundedCountObservationResultV1 =
  | { ok: true; observation: Extract<ReturnType<typeof EvaluationPredicateObservationV1.parse>, { kind: "bounded_count" }> }
  | { ok: false; reason: "INPUT_INVALID" | "OBSERVATION_LIMIT_EXCEEDED" | "TARGET_TEXT_INVALID" };

/**
 * Derive a bounded-count observation from the exact target bytes. The caller still
 * owns artifact authorization and evidence provenance; this helper only measures
 * bytes supplied to it and binds the result to their SHA-256 digest.
 */
export function observeBoundedCountFromBytesV1(input: {
  bytes: unknown;
  unit: "utf8_bytes" | "unicode_scalars";
  evidenceRefs: unknown;
  maxInputBytes: number;
}): BoundedCountObservationResultV1 {
  if (!(input.bytes instanceof Uint8Array) || !Number.isInteger(input.maxInputBytes)
    || input.maxInputBytes < 1 || input.maxInputBytes > 2_097_152
    || (input.unit !== "utf8_bytes" && input.unit !== "unicode_scalars")) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  if (input.bytes.byteLength > input.maxInputBytes) return { ok: false, reason: "OBSERVATION_LIMIT_EXCEEDED" };
  // Copy once so measurement and digest refer to the same bytes even when the input
  // is backed by shared memory or a resizable view.
  const targetBytes = Uint8Array.from(input.bytes);
  let observedCount: number;
  if (input.unit === "utf8_bytes") {
    observedCount = targetBytes.byteLength;
  } else {
    let text: string;
    // Count every Unicode scalar in the exact decoded sequence, including an initial
    // U+FEFF; do not normalize or silently strip the UTF-8 BOM.
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(targetBytes); }
    catch { return { ok: false, reason: "TARGET_TEXT_INVALID" }; }
    observedCount = [...text].length;
  }
  const observation = EvaluationPredicateObservationV1.safeParse({ schemaVersion: 1,
    kind: "bounded_count", completeness: "complete",
    targetArtifactDigest: createHash("sha256").update(targetBytes).digest("hex"),
    unit: input.unit, observedCount, evidenceRefs: input.evidenceRefs });
  return observation.success && observation.data.kind === "bounded_count"
    ? { ok: true, observation: observation.data }
    : { ok: false, reason: "INPUT_INVALID" };
}

// Rebuild the object from its shape before projecting fields. The exported
// input schema has a superRefine, and Zod 4 forbids .omit() on refined objects.
const CandidateByteCheckInputV1 = z.strictObject(EvaluationDeterministicCheckInputV1.shape)
  .omit({ observation: true })
  .extend({ candidateBytes: z.instanceof(Uint8Array) });

/**
 * Evaluate a bounded-count gate directly against candidate bytes already authorized
 * and retrieved by the caller. The bytes must match both the gate target digest and
 * the deterministic observation; source authorization remains outside this kernel.
 */
export function recordBoundedCountCheckAgainstCandidateBytesV1(inputValue: unknown): EvaluationDeterministicCheckResultV1 {
  const parsed = CandidateByteCheckInputV1.safeParse(inputValue);
  if (!parsed.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const input = parsed.data;
  const definition = EvaluationGateDefinitionV1.safeParse(input.definition);
  if (!definition.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const config = input.predicateConfig;
  if (config.kind !== "bounded_count" || definition.data.acceptancePredicate.kind !== "bounded_count") {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }

  if (input.candidateBytes.byteLength > definition.data.resourceLimits.maxInputBytes) {
    return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
  }
  const observed = observeBoundedCountFromBytesV1({ bytes: input.candidateBytes, unit: config.unit,
    evidenceRefs: [input.gate.targetArtifactDigest], maxInputBytes: definition.data.resourceLimits.maxInputBytes });
  if (!observed.ok) return { status: "unavailable", reason: observed.reason === "TARGET_TEXT_INVALID"
    ? "TARGET_TEXT_INVALID" : observed.reason === "OBSERVATION_LIMIT_EXCEEDED"
      ? "OBSERVATION_LIMIT_EXCEEDED" : "INPUT_INVALID" };
  if (observed.observation.targetArtifactDigest !== input.gate.targetArtifactDigest) {
    return { status: "unavailable", reason: "OBSERVATION_TARGET_MISMATCH" };
  }
  return recordDeterministicEvaluationCheckV1({
    schemaVersion: 1,
    gate: input.gate,
    definition: input.definition,
    predicateConfig: config,
    observation: observed.observation,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    verifierId: input.verifierId,
    verifierRevision: input.verifierRevision,
    activation: input.activation,
  });
}

/**
 * Evaluate a coverage set over an exact canonical JSON array of stable item IDs.
 * This proves structural ID coverage only; it does not verify the meaning or
 * correctness of prose associated with those IDs.
 */
export function recordCoverageSetCheckAgainstCandidateBytesV1(inputValue: unknown): EvaluationDeterministicCheckResultV1 {
  const parsed = CandidateByteCheckInputV1.safeParse(inputValue);
  if (!parsed.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const input = parsed.data;
  const definition = EvaluationGateDefinitionV1.safeParse(input.definition);
  if (!definition.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const config = input.predicateConfig;
  if (config.kind !== "coverage_set" || definition.data.acceptancePredicate.kind !== "coverage_set") {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }
  if (input.candidateBytes.byteLength > definition.data.resourceLimits.maxInputBytes) {
    return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
  }

  const targetBytes = Uint8Array.from(input.candidateBytes);
  const targetArtifactDigest = createHash("sha256").update(targetBytes).digest("hex");
  if (targetArtifactDigest !== input.gate.targetArtifactDigest) {
    return { status: "unavailable", reason: "OBSERVATION_TARGET_MISMATCH" };
  }

  let decoded: unknown;
  let canonicalBytes: Uint8Array;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(targetBytes);
    decoded = JSON.parse(text) as unknown;
    canonicalBytes = new TextEncoder().encode(canonicalJson(decoded));
  } catch {
    return { status: "unavailable", reason: "TARGET_JSON_INVALID" };
  }
  if (canonicalBytes.byteLength !== targetBytes.byteLength
    || canonicalBytes.some((byte, index) => byte !== targetBytes[index])
    || !Array.isArray(decoded) || decoded.some((item) => typeof item !== "string")) {
    return { status: "unavailable", reason: "TARGET_JSON_INVALID" };
  }

  const observation = EvaluationPredicateObservationV1.safeParse({
    schemaVersion: 1,
    kind: "coverage_set",
    completeness: "complete",
    targetArtifactDigest,
    observedItemIds: decoded,
    evidenceRefs: [targetArtifactDigest],
  });
  if (!observation.success || observation.data.kind !== "coverage_set") {
    return { status: "unavailable", reason: "TARGET_JSON_INVALID" };
  }
  return recordDeterministicEvaluationCheckV1({
    schemaVersion: 1,
    gate: input.gate,
    definition: input.definition,
    predicateConfig: config,
    observation: observation.data,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    verifierId: input.verifierId,
    verifierRevision: input.gate.verifierRevision,
    activation: input.activation,
  });
}

/**
 * Evaluate a canonical-JSON exact-equality gate against the exact candidate bytes.
 * Requiring byte-for-byte canonical JSON also rejects duplicate keys and alternate
 * serializations whose parsed values might otherwise be ambiguous.
 */
export function recordExactEqualityCheckAgainstCandidateBytesV1(inputValue: unknown): EvaluationDeterministicCheckResultV1 {
  const parsed = CandidateByteCheckInputV1.safeParse(inputValue);
  if (!parsed.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const input = parsed.data;
  const definition = EvaluationGateDefinitionV1.safeParse(input.definition);
  if (!definition.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const config = input.predicateConfig;
  if (config.kind !== "exact_equality" || definition.data.acceptancePredicate.kind !== "exact_equality") {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }
  if (config.canonicalizationRevision !== CANONICAL_JSON_REVISION_V1) {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }
  if (input.candidateBytes.byteLength > definition.data.resourceLimits.maxInputBytes) {
    return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
  }

  const targetBytes = Uint8Array.from(input.candidateBytes);
  const targetArtifactDigest = createHash("sha256").update(targetBytes).digest("hex");
  if (targetArtifactDigest !== input.gate.targetArtifactDigest) {
    return { status: "unavailable", reason: "OBSERVATION_TARGET_MISMATCH" };
  }
  let observedValue: unknown;
  let canonicalBytes: Uint8Array;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(targetBytes);
    observedValue = JSON.parse(text) as unknown;
    canonicalBytes = new TextEncoder().encode(canonicalJson(observedValue));
  } catch {
    return { status: "unavailable", reason: "TARGET_JSON_INVALID" };
  }
  if (canonicalBytes.byteLength !== targetBytes.byteLength
    || canonicalBytes.some((byte, index) => byte !== targetBytes[index])) {
    return { status: "unavailable", reason: "TARGET_JSON_INVALID" };
  }

  const observation = EvaluationPredicateObservationV1.safeParse({
    schemaVersion: 1,
    kind: "exact_equality",
    completeness: "complete",
    targetArtifactDigest,
    observedValue,
    observedValueDigest: digestJson(observedValue),
    evidenceRefs: [targetArtifactDigest],
  });
  if (!observation.success || observation.data.kind !== "exact_equality") {
    return { status: "unavailable", reason: "TARGET_JSON_INVALID" };
  }
  return recordDeterministicEvaluationCheckV1({
    schemaVersion: 1,
    gate: input.gate,
    definition: input.definition,
    predicateConfig: config,
    observation: observation.data,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    verifierId: input.verifierId,
    verifierRevision: input.verifierRevision,
    activation: input.activation,
  });
}

const SourceSpanCheckInputV1 = z.strictObject(EvaluationDeterministicCheckInputV1.shape)
  .omit({ observation: true })
  .extend({ candidateBytes: z.instanceof(Uint8Array), authorizedFragments: z.array(z.unknown()) });

/**
 * Verify canonical claim JSON against exact fragment bytes supplied by the
 * context ACL reader, then bind the complete finding set into a deterministic
 * gate receipt. Semantic entailment remains outside this byte-linkage check.
 */
export function recordSourceSpanLinkageCheckAgainstCandidateBytesV1(inputValue: unknown): EvaluationDeterministicCheckResultV1 {
  const parsed = SourceSpanCheckInputV1.safeParse(inputValue);
  if (!parsed.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const input = parsed.data;
  const definition = EvaluationGateDefinitionV1.safeParse(input.definition);
  if (!definition.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  if (input.predicateConfig.kind !== "source_span_linkage"
    || definition.data.acceptancePredicate.kind !== "source_span_linkage") {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }
  if (input.candidateBytes.byteLength > definition.data.resourceLimits.maxInputBytes) {
    return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
  }
  const linkage = verifyExactSourceSpanLinkageV1({ candidateBytes: input.candidateBytes,
    authorizedFragments: input.authorizedFragments });
  if (linkage.status !== "evaluated") {
    return { status: "unavailable", reason: linkage.reason === "INPUT_INVALID"
      || linkage.reason === "DUPLICATE_FRAGMENT" ? "SOURCE_EVIDENCE_INVALID"
      : linkage.reason === "CANDIDATE_NOT_CANONICAL_JSON" || linkage.reason === "CANDIDATE_JSON_INVALID"
        ? "TARGET_JSON_INVALID" : "SOURCE_EVIDENCE_INVALID" };
  }
  if (linkage.candidateDigest !== input.gate.targetArtifactDigest) {
    return { status: "unavailable", reason: "OBSERVATION_TARGET_MISMATCH" };
  }
  const observation = EvaluationPredicateObservationV1.safeParse({
    schemaVersion: 1,
    kind: "source_span_linkage",
    completeness: "complete",
    targetArtifactDigest: linkage.candidateDigest,
    linkage,
    evidenceRefs: [...new Set([linkage.candidateDigest, linkage.digest,
      ...linkage.claims.flatMap((claim) => claim.links.flatMap((item) => item.fragmentDigest ? [item.fragmentDigest] : []))])].sort(),
  });
  if (!observation.success || observation.data.kind !== "source_span_linkage") {
    return { status: "unavailable", reason: "SOURCE_EVIDENCE_INVALID" };
  }
  return recordDeterministicEvaluationCheckV1({
    schemaVersion: 1,
    gate: input.gate,
    definition: input.definition,
    predicateConfig: input.predicateConfig,
    observation: observation.data,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    verifierId: input.verifierId,
    verifierRevision: input.verifierRevision,
    activation: input.activation,
  });
}

/**
 * Evaluate source-defined deterministic exact-equality, coverage-set, calculation-interval and bounded-count checks.
 * The observation must come from a separately authorized bounded parser/source reader;
 * this result is a local check receipt, not source authentication or release authority.
 */
export function recordDeterministicEvaluationCheckV1(inputValue: unknown): EvaluationDeterministicCheckResultV1 {
  const parsed = EvaluationDeterministicCheckInputV1.safeParse(inputValue);
  if (!parsed.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const input: EvaluationDeterministicCheckInput = parsed.data;
  const { gate, definition, predicateConfig, observation } = input;

  if (definition.gateId !== gate.gateId || definition.gateRevision !== gate.gateRevision
    || !sameIds(definition.obligationIds, gate.obligationIds)
    || definition.independencePolicyRevision !== gate.independencePolicyRevision
    || (definition.classification === "mandatory" && !gate.mandatory)
    || (definition.classification === "diagnostic" && gate.mandatory)) {
    return { status: "unavailable", reason: "GATE_BINDING_INVALID" };
  }
  if (gate.applicability !== "applicable") return { status: "unavailable", reason: "GATE_NOT_APPLICABLE" };
  if (input.scopeDigest !== definition.requiredSourceScopeDigest) return { status: "unavailable", reason: "SCOPE_MISMATCH" };
  if (definition.acceptancePredicate.kind !== predicateConfig.kind
    || definition.acceptancePredicate.revision !== predicateConfig.predicateRevision) {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }
  if (predicateConfig.kind === "exact_equality"
    && predicateConfig.canonicalizationRevision !== CANONICAL_JSON_REVISION_V1) {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }
  if (digestJson(predicateConfig) !== definition.acceptancePredicate.configDigest) {
    return { status: "unavailable", reason: "PREDICATE_CONFIG_MISMATCH" };
  }
  if (!definition.eligibleVerifierIds.includes(input.verifierId) || input.verifierRevision !== gate.verifierRevision) {
    return { status: "unavailable", reason: "VERIFIER_NOT_ELIGIBLE" };
  }
  if (observation.kind !== predicateConfig.kind || observation.targetArtifactDigest !== gate.targetArtifactDigest) {
    return { status: "unavailable", reason: "OBSERVATION_TARGET_MISMATCH" };
  }
  if (observation.evidenceRefs.length === 0) return { status: "unavailable", reason: "REQUIRED_EVIDENCE_MISSING" };
  if (observation.kind === "calculation_interval"
    && observation.inputs.some((value) => !observation.evidenceRefs.includes(value.evidenceRef))) {
    return { status: "unavailable", reason: "REQUIRED_EVIDENCE_MISSING" };
  }
  let observationBytes: number;
  try { observationBytes = new TextEncoder().encode(canonicalJson(observation)).byteLength; }
  catch { return { status: "unavailable", reason: "OBSERVATION_DIGEST_MISMATCH" }; }
  if (observationBytes > definition.resourceLimits.maxInputBytes) {
    return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
  }

  let verdict: "pass" | "fail" | "insufficient_evidence";
  let reasonCodes: string[];
  let missingItemIds: string[] = [];
  let calculation: { amount: string; unit: string; evidenceDigest: string } | null = null;
  let derivedEvidenceRefs: string[] = [digestJson(observation)];
  if (observation.completeness === "incomplete") {
    verdict = "insufficient_evidence";
    reasonCodes = ["EVALUATION_LIMIT"];
  } else if (predicateConfig.kind === "exact_equality" && observation.kind === "exact_equality") {
    let canonicalBytes: number;
    let observedDigest: string;
    try {
      const canonical = canonicalJson(observation.observedValue);
      canonicalBytes = new TextEncoder().encode(canonical).byteLength;
      observedDigest = digestJson(observation.observedValue);
    } catch {
      return { status: "unavailable", reason: "OBSERVATION_DIGEST_MISMATCH" };
    }
    if (canonicalBytes > definition.resourceLimits.maxInputBytes) {
      return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
    }
    if (observation.observedValueDigest !== observedDigest) {
      return { status: "unavailable", reason: "OBSERVATION_DIGEST_MISMATCH" };
    }
    verdict = observedDigest === predicateConfig.expectedValueDigest ? "pass" : "fail";
    reasonCodes = verdict === "pass" ? [] : ["EXACT_VALUE_MISMATCH"];
  } else if (predicateConfig.kind === "coverage_set" && observation.kind === "coverage_set") {
    const observed = new Set(observation.observedItemIds);
    missingItemIds = predicateConfig.requiredItemIds.filter((item) => !observed.has(item));
    verdict = missingItemIds.length === 0 ? "pass" : "fail";
    reasonCodes = verdict === "pass" ? [] : ["COVERAGE_INCOMPLETE"];
  } else if (predicateConfig.kind === "calculation_interval" && observation.kind === "calculation_interval") {
    const result = evaluateInterval(predicateConfig, observation.inputs);
    if (!result) return { status: "unavailable", reason: "OBSERVATION_BINDING_MISMATCH" };
    calculation = result.calculation;
    derivedEvidenceRefs.push(result.calculation.evidenceDigest);
    verdict = result.withinInterval ? "pass" : "fail";
    reasonCodes = verdict === "pass" ? [] : ["CALCULATION_OUTSIDE_INTERVAL"];
  } else if (predicateConfig.kind === "bounded_count" && observation.kind === "bounded_count") {
    if (predicateConfig.unit !== observation.unit) {
      return { status: "unavailable", reason: "OBSERVATION_BINDING_MISMATCH" };
    }
    const withinBounds = observation.observedCount >= predicateConfig.minimum
      && observation.observedCount <= predicateConfig.maximum;
    verdict = withinBounds ? "pass" : "fail";
    reasonCodes = withinBounds ? [] : ["BOUNDS_VIOLATION"];
  } else if (predicateConfig.kind === "source_span_linkage" && observation.kind === "source_span_linkage") {
    const { digest: linkageDigest, ...linkageBody } = observation.linkage;
    const expectedLinkageDigest = digestJson(linkageBody);
    const allExact = observation.linkage.claims.length > 0
      && observation.linkage.claims.every((claim) => claim.links.length > 0
        && claim.links.every((link) => link.verdict === "exact_match"));
    const sourceDigests = observation.linkage.claims.flatMap((claim) => claim.links
      .flatMap((link) => link.fragmentDigest ? [link.fragmentDigest] : []));
    if (predicateConfig.candidateFormat !== observation.linkage.candidateFormat || !predicateConfig.requireEveryClaimLinked
      || observation.linkage.interpretation !== "exact_source_span_linkage_only"
      || observation.linkage.candidateDigest !== observation.targetArtifactDigest
      || observation.linkage.overall !== (allExact ? "all_linked" : "unlinked_evidence")
      || expectedLinkageDigest !== linkageDigest
      || !observation.evidenceRefs.includes(linkageDigest)
      || !observation.evidenceRefs.includes(observation.targetArtifactDigest)
      || sourceDigests.some((digest) => !observation.evidenceRefs.includes(digest))) {
      return { status: "unavailable", reason: "OBSERVATION_DIGEST_MISMATCH" };
    }
    derivedEvidenceRefs.push(linkageDigest);
    verdict = allExact ? "pass" : "fail";
    reasonCodes = allExact ? [] : ["SOURCE_SPAN_LINKAGE_FAILED"];
  } else {
    return { status: "unavailable", reason: "PREDICATE_UNSUPPORTED" };
  }

  const receipt = sealEvaluationGateReceiptV1({
    schemaVersion: 1,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    gateId: gate.gateId,
    gateRevision: gate.gateRevision,
    obligationIds: gate.obligationIds,
    targetArtifactDigest: gate.targetArtifactDigest,
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    verifierRevision: input.verifierRevision,
    independencePolicyRevision: gate.independencePolicyRevision,
    evidenceRefs: [...new Set([
      ...observation.evidenceRefs,
      ...derivedEvidenceRefs,
      ...(input.activation === null ? [] : [input.activation.evidenceDigest]),
    ])].sort(),
    verdict,
    reasonCodes,
  });
  if (receipt && new TextEncoder().encode(canonicalJson(receipt)).byteLength > definition.resourceLimits.maxOutputBytes) {
    return { status: "unavailable", reason: "OBSERVATION_LIMIT_EXCEEDED" };
  }
  return receipt === null
    ? { status: "unavailable", reason: "INPUT_INVALID" }
    : { status: "recorded", receipt, missingItemIds, calculation };
}

type Decimal = { coefficient: bigint; scale: number };

function evaluateInterval(
  config: Extract<EvaluationDeterministicCheckInput["predicateConfig"], { kind: "calculation_interval" }>,
  inputs: Extract<EvaluationDeterministicCheckInput["observation"], { kind: "calculation_interval" }> ["inputs"],
): { withinInterval: boolean; calculation: { amount: string; unit: string; evidenceDigest: string } } | null {
  if (config.operation === "difference" && config.inputIds.length !== 2) return null;
  if (inputs.length !== config.inputIds.length || inputs.some((item, index) => item.inputId !== config.inputIds[index])) return null;
  if (inputs.some((item) => item.unit !== config.outputUnit)) return null;
  const values = inputs.map((item) => parseDecimal(item.amount));
  const lower = parseDecimal(config.lowerBound);
  const upper = parseDecimal(config.upperBound);
  const tolerance = parseDecimal(config.tolerance);
  if (values.some((item) => item === null) || !lower || !upper || !tolerance || tolerance.coefficient < 0n) return null;
  if (compareDecimal(lower, upper) > 0) return null;
  const parsed = values as Decimal[];
  const scale = Math.max(lower.scale, upper.scale, tolerance.scale, ...parsed.map((value) => value.scale));
  if (scale > 128) return null;
  const aligned = parsed.map((value) => align(value, scale));
  const result = config.operation === "sum"
    ? aligned.reduce((sum, value) => sum + value, 0n)
    : aligned[0]! - aligned[1]!;
  const low = align(lower, scale) - align(tolerance, scale);
  const high = align(upper, scale) + align(tolerance, scale);
  const amount = formatDecimal({ coefficient: result, scale });
  const evidenceBody = {
    schemaVersion: 1 as const,
    predicateRevision: config.predicateRevision,
    operation: config.operation,
    inputIds: config.inputIds,
    inputs: inputs.map(({ inputId, amount: inputAmount, unit, evidenceRef }) => ({ inputId, amount: inputAmount, unit, evidenceRef })),
    amount,
    unit: config.outputUnit,
  };
  return {
    withinInterval: result >= low && result <= high,
    calculation: { amount, unit: config.outputUnit, evidenceDigest: digestJson(evidenceBody) },
  };
}

function parseDecimal(value: string): Decimal | null {
  if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/u.test(value) || value === "-0") return null;
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const [whole, fraction = ""] = unsigned.split(".");
  const coefficient = BigInt(`${whole}${fraction}`) * (negative ? -1n : 1n);
  return { coefficient, scale: fraction.length };
}

function align(value: Decimal, scale: number): bigint {
  return value.coefficient * 10n ** BigInt(scale - value.scale);
}

function compareDecimal(left: Decimal, right: Decimal): number {
  const scale = Math.max(left.scale, right.scale);
  const a = align(left, scale);
  const b = align(right, scale);
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatDecimal(value: Decimal): string {
  const negative = value.coefficient < 0n;
  const digits = (negative ? -value.coefficient : value.coefficient).toString().padStart(value.scale + 1, "0");
  if (value.scale === 0) return `${negative ? "-" : ""}${digits}`;
  const whole = digits.slice(0, -value.scale) || "0";
  const fraction = digits.slice(-value.scale).replace(/0+$/u, "");
  return `${negative ? "-" : ""}${whole}${fraction.length === 0 ? "" : `.${fraction}`}`;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}
