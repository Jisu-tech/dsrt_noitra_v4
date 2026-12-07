import { digestJson } from "@noitra/admission";
import { FutureInputPromptByteBoundV1, FutureInputTokenFitEvidenceV1 } from "@noitra/contracts/v2";
import {
  RouteCostModelV1,
  RouteTokenBoundEvidenceBodyV1,
  RouteTokenBoundEvidenceV1,
  TariffChargeRulesV1,
} from "@noitra/contracts/v1";
import type { RouteCostModel, RouteTokenBoundEvidence } from "@noitra/contracts/v1";
import { RouteTokenFitEvidenceV2 } from "@noitra/contracts/v2";
import { verifyRouteTokenFitBindingV2 } from "@noitra/execution";
import { TokenCounterProfileV1 } from "./token-fit-calibration.js";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);

export type RouteUsageBoundDerivationInputV1 = {
  costModel: unknown;
  expectedCostModelRevision: string;
  expectedCostModelDigest: string;
  expectedCatalogSnapshotId: string;
  chargeRules: unknown;
  expectedChargeRulesDigest: string;
  tokenEvidence: unknown;
  expectedTokenEvidenceDigest: string;
  planDigest: string;
  nodeId: string;
  routeRevision: string;
  adapterRevision: string;
  deploymentRevisionId: string;
  inputTokenUpper: number;
  outputTokenUpper: number;
  contextTokenLimit: number;
  maxOutputTokens: number;
  nowUtc: string;
  dispatchMustFinishByUtc: string;
};

export type RouteUsageBoundDerivationErrorV1 =
  | "INPUT_INVALID"
  | "COST_MODEL_INVALID"
  | "COST_MODEL_PIN_MISMATCH"
  | "COST_MODEL_NOT_CURRENT"
  | "CHARGE_RULES_INVALID"
  | "CHARGE_RULES_PIN_MISMATCH"
  | "COST_MODEL_COVERAGE_MISMATCH"
  | "TOKEN_EVIDENCE_INVALID"
  | "TOKEN_EVIDENCE_PIN_MISMATCH"
  | "TOKEN_EVIDENCE_NOT_CURRENT"
  | "TOKEN_COUNTER_MISMATCH"
  | "USAGE_SOURCE_UNSUPPORTED";

export type RouteUsageBoundDerivationResultV1 =
  | { ok: false; reason: RouteUsageBoundDerivationErrorV1 }
  | {
    ok: true;
    schemaVersion: 1;
    costModelRevision: string;
    costModelDigest: string;
    catalogSnapshotId: string;
    chargeRulesDigest: string;
    tokenEvidenceDigest: string;
    usageBoundsDigest: string;
    usageBoundsPerDispatch: Array<{
      canonicalCategory: string;
      unit: RouteCostModel["usageClasses"][number]["unit"];
      scope: string;
      unitsPerDispatchUpper: string;
    }>;
    usageEvidence: Array<{
      canonicalCategory: string;
      scope: string;
      unit: RouteCostModel["usageClasses"][number]["unit"];
      evidenceObservationIds: string[];
    }>;
  };

/** Seal token-counter evidence after validating its strict request, route, and bound contract. */
export function sealRouteTokenBoundEvidenceV1(value: unknown): RouteTokenBoundEvidence | null {
  const parsed = RouteTokenBoundEvidenceBodyV1.safeParse(value);
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

/**
 * Resolve an approved cost model into canonical per-dispatch usage ceilings for one exact route node.
 * Every charge-rule class must be covered; no usage amount, tariff, or price is invented here.
 */
export function deriveRouteUsageBoundsV1(input: RouteUsageBoundDerivationInputV1): RouteUsageBoundDerivationResultV1 {
  if (!input || typeof input !== "object"
    || !Digest.safeParse(input.expectedCostModelDigest).success
    || !Digest.safeParse(input.expectedChargeRulesDigest).success
    || !Digest.safeParse(input.expectedTokenEvidenceDigest).success
    || !Digest.safeParse(input.planDigest).success
    || !z.uuid().safeParse(input.expectedCatalogSnapshotId).success
    || !z.uuid().safeParse(input.deploymentRevisionId).success
    || !z.iso.datetime().safeParse(input.nowUtc).success
    || !z.iso.datetime().safeParse(input.dispatchMustFinishByUtc).success
    || !Number.isSafeInteger(input.inputTokenUpper) || input.inputTokenUpper < 0
    || !Number.isSafeInteger(input.outputTokenUpper) || input.outputTokenUpper < 0
    || !Number.isSafeInteger(input.contextTokenLimit) || input.contextTokenLimit < 1
    || !Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1) {
    return { ok: false, reason: "INPUT_INVALID" };
  }

  const costModelResult = RouteCostModelV1.safeParse(input.costModel);
  if (!costModelResult.success) return { ok: false, reason: "COST_MODEL_INVALID" };
  const costModel = costModelResult.data;
  const { digest: costModelDigest, ...costModelBody } = costModel;
  if (digestJson(costModelBody) !== costModelDigest) return { ok: false, reason: "COST_MODEL_INVALID" };
  if (costModel.revision !== input.expectedCostModelRevision || costModel.digest !== input.expectedCostModelDigest
    || costModel.catalogSnapshotId !== input.expectedCatalogSnapshotId
    || costModel.chargeRulesDigest !== input.expectedChargeRulesDigest) {
    return { ok: false, reason: "COST_MODEL_PIN_MISMATCH" };
  }

  const now = Date.parse(input.nowUtc);
  const finishBy = Date.parse(input.dispatchMustFinishByUtc);
  if (now < Date.parse(costModel.observedAtUtc) || now >= Date.parse(costModel.validUntilUtc)
    || finishBy < now || finishBy >= Date.parse(costModel.validUntilUtc)) {
    return { ok: false, reason: "COST_MODEL_NOT_CURRENT" };
  }

  const chargeRulesResult = TariffChargeRulesV1.safeParse(input.chargeRules);
  if (!chargeRulesResult.success) return { ok: false, reason: "CHARGE_RULES_INVALID" };
  const chargeRules = chargeRulesResult.data;
  const { digest: chargeRulesDigest, ...chargeRulesBody } = chargeRules;
  if (digestJson(chargeRulesBody) !== chargeRulesDigest) return { ok: false, reason: "CHARGE_RULES_INVALID" };
  if (chargeRulesDigest !== input.expectedChargeRulesDigest) return { ok: false, reason: "CHARGE_RULES_PIN_MISMATCH" };

  const modelKeys = costModel.usageClasses.map(usageKey);
  const chargeKeys = chargeRules.rules.map(usageKey);
  if (modelKeys.length !== chargeKeys.length || modelKeys.some((key, index) => key !== chargeKeys[index])) {
    return { ok: false, reason: "COST_MODEL_COVERAGE_MISMATCH" };
  }

  const evidenceResult = RouteTokenBoundEvidenceV1.safeParse(input.tokenEvidence);
  if (!evidenceResult.success) return { ok: false, reason: "TOKEN_EVIDENCE_INVALID" };
  const tokenEvidence = evidenceResult.data;
  const { digest: tokenEvidenceDigest, ...tokenEvidenceBody } = tokenEvidence;
  if (digestJson(tokenEvidenceBody) !== tokenEvidenceDigest) return { ok: false, reason: "TOKEN_EVIDENCE_INVALID" };
  if (tokenEvidence.digest !== input.expectedTokenEvidenceDigest) return { ok: false, reason: "TOKEN_EVIDENCE_PIN_MISMATCH" };
  if (tokenEvidence.planDigest !== input.planDigest || tokenEvidence.nodeId !== input.nodeId
    || tokenEvidence.routeRevision !== input.routeRevision || tokenEvidence.adapterRevision !== input.adapterRevision
    || tokenEvidence.deploymentRevisionId !== input.deploymentRevisionId
    || tokenEvidence.inputTokenUpper !== input.inputTokenUpper || tokenEvidence.outputTokenUpper !== input.outputTokenUpper
    || tokenEvidence.contextTokenLimit !== input.contextTokenLimit || tokenEvidence.maxOutputTokens !== input.maxOutputTokens) {
    return { ok: false, reason: "TOKEN_EVIDENCE_PIN_MISMATCH" };
  }
  if (now < Date.parse(tokenEvidence.observedAtUtc) || now >= Date.parse(tokenEvidence.validUntilUtc)
    || finishBy >= Date.parse(tokenEvidence.validUntilUtc)) return { ok: false, reason: "TOKEN_EVIDENCE_NOT_CURRENT" };
  if (costModel.usageClasses.some((entry) => entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper")
    && tokenEvidence.counterRevision !== costModel.tokenizerRevision) {
    return { ok: false, reason: "TOKEN_COUNTER_MISMATCH" };
  }

  const usageBoundsPerDispatch = costModel.usageClasses.map((entry) => {
    const upper = entry.source.kind === "input_token_upper" ? input.inputTokenUpper
      : entry.source.kind === "output_token_upper" ? input.outputTokenUpper
        : entry.source.kind === "one_per_dispatch" ? 1
          : entry.source.upper;
    if ((entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper") && entry.unit !== "token") return null;
    if (entry.source.kind === "one_per_dispatch" && (entry.unit !== "request" || entry.canonicalCategory !== "request_count")) return null;
    return { canonicalCategory: entry.canonicalCategory, unit: entry.unit, scope: entry.scope, unitsPerDispatchUpper: String(upper) };
  });
  if (usageBoundsPerDispatch.some((bound) => bound === null)) return { ok: false, reason: "USAGE_SOURCE_UNSUPPORTED" };
  const bounds = usageBoundsPerDispatch as NonNullable<(typeof usageBoundsPerDispatch)[number]>[];
  const usageEvidence = costModel.usageClasses.map((entry) => ({
    canonicalCategory: entry.canonicalCategory,
    scope: entry.scope,
    unit: entry.unit,
    evidenceObservationIds: [...new Set([
      ...entry.evidenceObservationIds,
      ...(entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper" ? tokenEvidence.evidenceObservationIds : []),
    ])].sort(),
  }));
  return {
    ok: true,
    schemaVersion: 1,
    costModelRevision: costModel.revision,
    costModelDigest,
    catalogSnapshotId: costModel.catalogSnapshotId,
    chargeRulesDigest,
    tokenEvidenceDigest,
    usageBoundsDigest: digestJson(bounds),
    usageBoundsPerDispatch: bounds,
    usageEvidence,
  };
}

export type RouteUsageBoundDerivationInputV2 = {
  costModel: unknown;
  expectedCostModelRevision: string;
  expectedCostModelDigest: string;
  expectedCatalogSnapshotId: string;
  chargeRules: unknown;
  expectedChargeRulesDigest: string;
  tokenFitEvidence: unknown;
  futureInputBound?: unknown;
  expectedTokenFitEvidenceDigest: string;
  planDigest: string;
  nodeId: string;
  routeRevision: string;
  adapterRevision: string;
  deploymentRevisionId: string;
  requestPayloadDigest?: string;
  futureInputBoundDigest?: string;
  profileDigest: string;
  /** Required alongside future-input fit so its model/tokenizer stratum is independently checked. */
  tokenCounterProfile?: unknown;
  inputTokenUpper: number;
  outputTokenUpper: number;
  contextTokenLimit: number;
  maxOutputTokens: number;
  nowUtc: string;
  dispatchMustFinishByUtc: string;
};

export type RouteUsageBoundDerivationErrorV2 = RouteUsageBoundDerivationErrorV1
  | "TOKEN_FIT_EVIDENCE_INVALID" | "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" | "TOKEN_FIT_EVIDENCE_NOT_CURRENT" | "TOKEN_PROFILE_COST_MODEL_MISMATCH";

export type RouteUsageBoundDerivationResultV2 =
  | { ok: false; reason: RouteUsageBoundDerivationErrorV2 }
  | {
      ok: true;
      schemaVersion: 2;
      costModelRevision: string;
      costModelDigest: string;
      catalogSnapshotId: string;
      chargeRulesDigest: string;
      tokenFitEvidenceDigest: string;
      usageBoundsDigest: string;
      usageBoundsPerDispatch: Array<{
        canonicalCategory: string;
        unit: RouteCostModel["usageClasses"][number]["unit"];
        scope: string;
        unitsPerDispatchUpper: string;
      }>;
      usageEvidence: Array<{
        canonicalCategory: string;
        scope: string;
        unit: RouteCostModel["usageClasses"][number]["unit"];
        evidenceObservationIds: string[];
      }>;
    };

/** Derive usage and evidence directly from a V2 empirical fit receipt. */
export function deriveRouteUsageBoundsV2(input: RouteUsageBoundDerivationInputV2): RouteUsageBoundDerivationResultV2 {
  if (!input || typeof input !== "object"
    || !Digest.safeParse(input.expectedCostModelDigest).success
    || !Digest.safeParse(input.expectedChargeRulesDigest).success
    || !Digest.safeParse(input.expectedTokenFitEvidenceDigest).success
    || !Digest.safeParse(input.planDigest).success
    || !Digest.safeParse(input.profileDigest).success
    || !z.uuid().safeParse(input.expectedCatalogSnapshotId).success
    || !z.uuid().safeParse(input.deploymentRevisionId).success
    || !z.iso.datetime().safeParse(input.nowUtc).success
    || !z.iso.datetime().safeParse(input.dispatchMustFinishByUtc).success
    || !Number.isSafeInteger(input.inputTokenUpper) || input.inputTokenUpper < 0
    || !Number.isSafeInteger(input.outputTokenUpper) || input.outputTokenUpper < 0
    || !Number.isSafeInteger(input.contextTokenLimit) || input.contextTokenLimit < 1
    || !Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1) {
    return { ok: false, reason: "INPUT_INVALID" };
  }

  const modelResult = RouteCostModelV1.safeParse(input.costModel);
  if (!modelResult.success) return { ok: false, reason: "COST_MODEL_INVALID" };
  const model = modelResult.data;
  const { digest: modelDigest, ...modelBody } = model;
  if (digestJson(modelBody) !== modelDigest) return { ok: false, reason: "COST_MODEL_INVALID" };
  if (model.revision !== input.expectedCostModelRevision || model.digest !== input.expectedCostModelDigest
    || model.catalogSnapshotId !== input.expectedCatalogSnapshotId
    || model.chargeRulesDigest !== input.expectedChargeRulesDigest) return { ok: false, reason: "COST_MODEL_PIN_MISMATCH" };
  const now = Date.parse(input.nowUtc);
  const deadline = Date.parse(input.dispatchMustFinishByUtc);
  if (now < Date.parse(model.observedAtUtc) || now >= Date.parse(model.validUntilUtc)
    || deadline < now || deadline >= Date.parse(model.validUntilUtc)) return { ok: false, reason: "COST_MODEL_NOT_CURRENT" };

  const rulesResult = TariffChargeRulesV1.safeParse(input.chargeRules);
  if (!rulesResult.success) return { ok: false, reason: "CHARGE_RULES_INVALID" };
  const rules = rulesResult.data;
  const { digest: rulesDigest, ...rulesBody } = rules;
  if (digestJson(rulesBody) !== rulesDigest) return { ok: false, reason: "CHARGE_RULES_INVALID" };
  if (rulesDigest !== input.expectedChargeRulesDigest) return { ok: false, reason: "CHARGE_RULES_PIN_MISMATCH" };
  if (model.usageClasses.length !== rules.rules.length
    || model.usageClasses.some((item, index) => usageKey(item) !== usageKey(rules.rules[index]!))) {
    return { ok: false, reason: "COST_MODEL_COVERAGE_MISMATCH" };
  }

  const parsedFit = RouteTokenFitEvidenceV2.safeParse(input.tokenFitEvidence);
  const parsedFutureFit = FutureInputTokenFitEvidenceV1.safeParse(input.tokenFitEvidence);
  const fit = parsedFit.success ? parsedFit.data : null;
  const futureFit = !fit && parsedFutureFit.success ? parsedFutureFit.data : null;
  if (!fit && !futureFit) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_INVALID" };
  const fitDigest = fit?.digest ?? futureFit!.digest;
  const fitBody = fit
    ? (({ digest: _digest, ...body }) => body)(fit)
    : (({ digest: _digest, ...body }) => body)(futureFit!);
  if (digestJson(fitBody) !== fitDigest) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_INVALID" };
  if (fitDigest !== input.expectedTokenFitEvidenceDigest) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" };
  const inputTokenUpper = fit?.inputTokenUpper ?? futureFit!.inputTokenUpperBound;
  const outputTokenUpper = fit?.outputTokenUpper ?? futureFit!.reservedOutputTokens;
  const tokenizerRevision = fit?.tokenizerRevision ?? futureFit!.tokenizerRevision;
  if (futureFit) {
    const bound = FutureInputPromptByteBoundV1.safeParse(input.futureInputBound);
    const profile = TokenCounterProfileV1.safeParse(input.tokenCounterProfile);
    if (!bound.success || !profile.success) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" };
    const { digest: boundDigest, ...boundBody } = bound.data;
    const profileDigest = digestJson(profile.data);
    if (digestJson(boundBody) !== boundDigest || futureFit.futureInputBoundDigest !== boundDigest
      || input.futureInputBoundDigest !== boundDigest || input.requestPayloadDigest !== undefined
      || bound.data.candidateDigest !== input.planDigest
      || bound.data.nodeId !== input.nodeId || futureFit.routeRevision !== input.routeRevision
      || futureFit.adapterRevision !== input.adapterRevision
      || futureFit.deploymentRevisionId !== input.deploymentRevisionId
      || futureFit.profileDigest !== input.profileDigest || profileDigest !== futureFit.profileDigest
      || profile.data.requestedModelId !== futureFit.requestedModelId
      || profile.data.modelRevision !== futureFit.deploymentRevisionId
      || profile.data.routeRevision !== futureFit.routeRevision
      || profile.data.adapterRevision !== futureFit.adapterRevision
      || profile.data.apiSurface !== futureFit.apiSurface
      || profile.data.serializerRevision !== futureFit.serializerRevision
      || profile.data.tokenizerRevision !== futureFit.tokenizerRevision
      || profile.data.modalityProfileDigest !== futureFit.modalityProfileDigest
      || futureFit.tokenizerRevision !== model.tokenizerRevision
      || futureFit.contextWindowTokens !== input.contextTokenLimit
      || futureFit.maxOutputTokens !== input.maxOutputTokens
      || futureFit.reservedOutputTokens !== input.outputTokenUpper
      || Date.parse(input.nowUtc) < Date.parse(futureFit.measuredAtUtc)
      || Date.parse(input.nowUtc) >= Date.parse(futureFit.validUntilUtc)
      || Date.parse(input.dispatchMustFinishByUtc) < Date.parse(input.nowUtc)
      || Date.parse(input.dispatchMustFinishByUtc) >= Date.parse(futureFit.validUntilUtc)) {
      return { ok: false, reason: "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" };
    }
  } else {
    if (!input.requestPayloadDigest || !Digest.safeParse(input.requestPayloadDigest).success
      || input.futureInputBoundDigest !== undefined) {
      return { ok: false, reason: "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" };
    }
    const binding = verifyRouteTokenFitBindingV2(fit!, {
      planDigest: input.planDigest,
      nodeId: input.nodeId,
      routeRevision: input.routeRevision,
      adapterRevision: input.adapterRevision,
      deploymentRevisionId: input.deploymentRevisionId,
      requestPayloadDigest: input.requestPayloadDigest,
      profileDigest: input.profileDigest,
      tokenizerRevision: fit!.tokenizerRevision,
      inputTokenUpper,
      outputTokenUpper,
      contextTokenLimit: input.contextTokenLimit,
      maxOutputTokens: input.maxOutputTokens,
    }, input.nowUtc, input.dispatchMustFinishByUtc);
    if (!binding.ok) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" };
  }
  if (inputTokenUpper !== input.inputTokenUpper || outputTokenUpper !== input.outputTokenUpper) {
    return { ok: false, reason: "TOKEN_FIT_EVIDENCE_PIN_MISMATCH" };
  }
  if (model.usageClasses.some((entry) => entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper")
    && model.tokenizerRevision !== tokenizerRevision) {
    return { ok: false, reason: "TOKEN_PROFILE_COST_MODEL_MISMATCH" };
  }

  const usageBoundsPerDispatch = model.usageClasses.map((entry) => {
    const upper = entry.source.kind === "input_token_upper" ? inputTokenUpper
      : entry.source.kind === "output_token_upper" ? outputTokenUpper
        : entry.source.kind === "one_per_dispatch" ? 1 : entry.source.upper;
    if ((entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper") && entry.unit !== "token") return null;
    if (entry.source.kind === "one_per_dispatch" && (entry.unit !== "request" || entry.canonicalCategory !== "request_count")) return null;
    return { canonicalCategory: entry.canonicalCategory, unit: entry.unit, scope: entry.scope, unitsPerDispatchUpper: String(upper) };
  });
  if (usageBoundsPerDispatch.some((item) => item === null)) return { ok: false, reason: "USAGE_SOURCE_UNSUPPORTED" };
  const bounds = usageBoundsPerDispatch as NonNullable<(typeof usageBoundsPerDispatch)[number]>[];
  const usageEvidence = model.usageClasses.map((entry) => ({
    canonicalCategory: entry.canonicalCategory,
    scope: entry.scope,
    unit: entry.unit,
    evidenceObservationIds: [...new Set([
      ...entry.evidenceObservationIds,
      ...(entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper"
        ? (fit?.contributingObservationIds ?? futureFit!.contributingObservationIds) : []),
    ])].sort(),
  }));
  return {
    ok: true,
    schemaVersion: 2,
    costModelRevision: model.revision,
    costModelDigest: modelDigest,
    catalogSnapshotId: model.catalogSnapshotId,
    chargeRulesDigest: rulesDigest,
    tokenFitEvidenceDigest: fitDigest,
    usageBoundsDigest: digestJson(bounds),
    usageBoundsPerDispatch: bounds,
    usageEvidence,
  };
}

function usageKey(value: { canonicalCategory: string; scope: string; unit: string }): string {
  return `${value.canonicalCategory}\u0000${value.scope}\u0000${value.unit}`;
}
