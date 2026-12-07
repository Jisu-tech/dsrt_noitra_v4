import { digestJson } from "@noitra/admission";
import { CalibratedRouteBindingV2, CalibratedRouteBindingV2Body } from "@noitra/contracts/v2";
import { z } from "zod";
import { createRouteBindingV1, verifyRouteBindingAgainstDecisionV1 } from "./binding.js";
import { verifyCalibratedRouteSearchDecisionV2 } from "./route-search-v2.js";

/** Bind V2 fit/cost evidence to the existing, fully allocated route binding. */
export function createCalibratedRouteBindingV2(input: {
  decision: unknown;
  searchInput: unknown;
  construction: unknown;
}): z.infer<typeof CalibratedRouteBindingV2> | null {
  const decision = verifyCalibratedRouteSearchDecisionV2(input.decision, input.searchInput);
  if (!decision) return null;
  const allocationBinding = createRouteBindingV1(decision.routeInput, decision.routeDecision, input.construction);
  if (!allocationBinding) return null;
  const body = CalibratedRouteBindingV2Body.safeParse({
    schemaVersion: 2,
    calibratedRouteDecisionDigest: decision.digest,
    tokenFitEvidenceDigests: decision.tokenFitEvidenceDigests,
    costEnvelopeDigests: decision.costEnvelopeDigests,
    allocationBinding,
  });
  if (!body.success) return null;
  return CalibratedRouteBindingV2.parse({ ...body.data, digest: digestJson(body.data) });
}

/** Recompute the calibrated decision and its exact allocation-bearing binding. */
export function verifyCalibratedRouteBindingV2(
  bindingValue: unknown,
  decisionValue: unknown,
  searchInputValue: unknown,
): z.infer<typeof CalibratedRouteBindingV2> | null {
  const binding = CalibratedRouteBindingV2.safeParse(bindingValue);
  const decision = verifyCalibratedRouteSearchDecisionV2(decisionValue, searchInputValue);
  if (!binding.success || !decision) return null;
  const { digest, ...body } = binding.data;
  if (digestJson(body) !== digest || binding.data.calibratedRouteDecisionDigest !== decision.digest
    || digestJson(binding.data.tokenFitEvidenceDigests) !== digestJson(decision.tokenFitEvidenceDigests)
    || digestJson(binding.data.costEnvelopeDigests) !== digestJson(decision.costEnvelopeDigests)
    || !verifyRouteBindingAgainstDecisionV1(binding.data.allocationBinding,
      decision.routeDecision, decision.routeInput)) return null;
  return binding.data;
}
