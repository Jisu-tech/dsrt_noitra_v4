import { Buffer } from "node:buffer";
import { canonicalJson, digestJson } from "@noitra/admission";
import type { PersistRouteSelectionCommandV1 } from "./routing-commands.js";
import { buildPersistRouteSelectionCommandV1 } from "./routing-commands.js";
import { verifyCalibratedRouteBindingV2 } from "./route-binding-v2.js";
import { verifyCalibratedRouteSearchDecisionV2 } from "./route-search-v2.js";

export type PersistCalibratedRouteSelectionCommandV2 = {
  schemaVersion: 2;
  baseSelection: PersistRouteSelectionCommandV1;
  calibratedRouteDecisionDigest: string;
  calibratedRouteBindingDigest: string;
  tokenFitEvidenceDigests: string[];
  costEnvelopeDigests: string[];
  calibratedSearchInputDigest: string;
  canonicalCalibratedSearchInputBase64: string;
  canonicalCalibratedDecisionBase64: string;
  canonicalCalibratedDecisionBodyBase64: string;
  canonicalCalibratedBindingBase64: string;
  canonicalCalibratedBindingDigestBodyBase64: string;
  canonicalPackageBodyBase64: string;
  digest: string;
};

/** Prepare a canonical V2 package for a transactional worker-only persistence RPC. */
export function buildPersistCalibratedRouteSelectionCommandV2(input: {
  routeDecisionId: string;
  routeBindingId?: string;
  identity: unknown;
  routeProfile: unknown;
  searchInput: unknown;
  calibratedDecision: unknown;
  calibratedBinding?: unknown;
}): PersistCalibratedRouteSelectionCommandV2 | null {
  const decision = verifyCalibratedRouteSearchDecisionV2(input.calibratedDecision, input.searchInput);
  if (!decision) return null;
  const searchInputCanonical = canonicalJson(input.searchInput);
  const binding = input.calibratedBinding === undefined ? null
    : verifyCalibratedRouteBindingV2(input.calibratedBinding, decision, input.searchInput);
  if (decision.routeDecision.status === "blocked"
    ? input.routeBindingId !== undefined || input.calibratedBinding !== undefined
    : input.routeBindingId === undefined || !binding) return null;

  const baseSelection = buildPersistRouteSelectionCommandV1({
    routeDecisionId: input.routeDecisionId,
    ...(input.routeBindingId === undefined ? {} : { routeBindingId: input.routeBindingId }),
    identity: input.identity,
    routeProfile: input.routeProfile,
    routeInput: decision.routeInput,
    routeDecision: decision.routeDecision,
    ...(binding ? { routeBinding: binding.allocationBinding } : {}),
  });
  if (!baseSelection || baseSelection.decision.routeDecisionDigest !== decision.routeDecision.digest
    || (binding && baseSelection.binding?.bindingDigest !== binding.allocationBinding.digest)) return null;

  const body: Omit<PersistCalibratedRouteSelectionCommandV2, "digest" | "canonicalPackageBodyBase64"> = {
    schemaVersion: 2,
    baseSelection,
    calibratedRouteDecisionDigest: decision.digest,
    calibratedRouteBindingDigest: binding?.digest ?? digestJson({ schemaVersion: 2, routeDecisionDigest: decision.digest, binding: null }),
    tokenFitEvidenceDigests: decision.tokenFitEvidenceDigests,
    costEnvelopeDigests: decision.costEnvelopeDigests,
    calibratedSearchInputDigest: decision.inputDigest,
    canonicalCalibratedSearchInputBase64: Buffer.from(searchInputCanonical, "utf8").toString("base64"),
    canonicalCalibratedDecisionBase64: Buffer.from(canonicalJson(decision), "utf8").toString("base64"),
    canonicalCalibratedDecisionBodyBase64: Buffer.from(canonicalJson((({ digest: _digest, ...value }) => value)(decision)), "utf8").toString("base64"),
    canonicalCalibratedBindingBase64: Buffer.from(canonicalJson(binding), "utf8").toString("base64"),
    canonicalCalibratedBindingDigestBodyBase64: Buffer.from(canonicalJson(binding
      ? (({ digest: _digest, ...value }) => value)(binding)
      : { schemaVersion: 2, routeDecisionDigest: decision.digest, binding: null }), "utf8").toString("base64"),
  };
  return {
    ...body,
    canonicalPackageBodyBase64: Buffer.from(canonicalJson(body), "utf8").toString("base64"),
    digest: digestJson(body),
  };
}
