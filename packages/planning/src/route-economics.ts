import { digestJson, verifyRouteAdmissionPinsV1 } from "@noitra/admission";
import { reserveUsageWithTariffV1, digestUsageUpperBoundsV1 } from "@noitra/evaluation";
import type { ReserveUsageWithTariffInputV1, UsageReservationBoundErrorV1 } from "@noitra/evaluation";
import {
  DeploymentRevisionV1,
  EffectiveRouteBindingV1,
  PlanCandidateV1,
  RouteCostEnvelopeBodyV1,
  RouteCostEnvelopeV1 as RouteCostEnvelopeSchemaV1,
  TariffChargeRulesV1,
  TariffRevisionV1,
} from "@noitra/contracts/v1";
import type { RouteCostEnvelope as RouteCostEnvelopeContract } from "@noitra/contracts/v1";
import { assessRouteV1, verifyManagedPoolGrantScopeV1 } from "@noitra/registry";
import type { RouteAssessmentInput } from "@noitra/registry";
import { z } from "zod";
import { deriveRouteUsageBoundsV1 } from "./route-cost-model.js";
import type { RouteUsageBoundDerivationErrorV1, RouteUsageBoundDerivationInputV1 } from "./route-cost-model.js";

type RegistryInputs = Omit<RouteAssessmentInput, "tariff" | "chargeRules" | "managedGrantVerified">
  & { requiredDataClasses: string[] };
type UsageInputs = Omit<RouteUsageBoundDerivationInputV1, "chargeRules">;
type TariffInputs = Omit<ReserveUsageWithTariffInputV1,
  "tariff" | "chargeRules" | "expectedUsageBoundsDigest" | "usageBoundsPerDispatch" | "attemptMax" | "dispatchesPerAttempt">;

const RegistryControlsV1 = z.strictObject({
  authorized: z.boolean(),
  pinsVerified: z.boolean(),
  policyAllows: z.boolean(),
  previewAllowed: z.boolean(),
  temporarilyUnavailable: z.boolean(),
  requiredCapabilityIds: z.array(z.string().min(1).max(128)).max(64)
    .refine((ids) => new Set(ids).size === ids.length),
  requiredDataClasses: z.array(z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/)).min(1).max(64)
    .refine((ids) => new Set(ids).size === ids.length),
  workspaceId: z.uuid(),
  ownerId: z.uuid(),
  operation: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  nowUtc: z.iso.datetime(),
  dispatchMustFinishByUtc: z.iso.datetime(),
  currentControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  scopedGrantId: z.uuid(),
  maxCapabilityAgeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  maxDeploymentAgeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  maxTariffAgeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export type RouteEconomicsInputV1 = {
  plan: unknown;
  nodeId: string;
  registry: RegistryInputs;
  admissionPins: unknown;
  managedGrantSource: unknown;
  usage: UsageInputs;
  tariff: unknown;
  chargeRules: unknown;
  pricing: TariffInputs;
  attemptMax: number;
  dispatchesPerAttempt: number;
};

export type RouteEconomicsErrorV1 =
  | { stage: "source"; reason: "PLAN_INVALID" | "NODE_NOT_FOUND" | "PLAN_PIN_MISMATCH" | "REGISTRY_SOURCE_MISMATCH" | "TIME_PIN_MISMATCH" }
  | { stage: "plan_limit"; reason: "ATTEMPT_LIMIT_EXCEEDED" | "DISPATCH_LIMIT_EXCEEDED" | "OUTPUT_LIMIT_EXCEEDED" }
  | { stage: "registry"; decision: Exclude<ReturnType<typeof assessRouteV1>, { kind: "eligible" }> }
  | { stage: "usage_bounds"; reason: RouteUsageBoundDerivationErrorV1 }
  | { stage: "tariff_bound"; reason: UsageReservationBoundErrorV1 }
  | { stage: "envelope"; reason: "ENVELOPE_INVALID"; paths: string[] };

export type RouteCostEnvelopeV1 = RouteCostEnvelopeContract;

export type RouteEconomicsResultV1 =
  | { ok: false; error: RouteEconomicsErrorV1 }
  | { ok: true; registryDecision: Extract<ReturnType<typeof assessRouteV1>, { kind: "eligible" }>; envelope: RouteCostEnvelopeV1 };

/**
 * Join pinned registry eligibility, exact plan-node limits, token evidence, and
 * tariff billing into one replayable upper-bound envelope. This does not reserve
 * an account, authorize a provider send, or establish savings.
 */
export function deriveRouteEconomicsV1(input: RouteEconomicsInputV1): RouteEconomicsResultV1 {
  const planResult = PlanCandidateV1.safeParse(input.plan);
  if (!planResult.success) return { ok: false, error: { stage: "source", reason: "PLAN_INVALID" } };
  if (!RegistryControlsV1.safeParse(input.registry).success) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }
  const plan = planResult.data;
  const admissionPins = verifyRouteAdmissionPinsV1(input.admissionPins);
  if (!admissionPins || admissionPins.mode !== plan.body.mode) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }
  if (digestJson(plan.body) !== plan.digest || plan.digest !== input.usage.planDigest) {
    return { ok: false, error: { stage: "source", reason: "PLAN_PIN_MISMATCH" } };
  }
  const node = plan.body.nodes.find((candidate) => candidate.id === input.nodeId);
  if (!node || input.usage.nodeId !== node.id) return { ok: false, error: { stage: "source", reason: "NODE_NOT_FOUND" } };
  const assessedCapabilities = new Set(input.registry.requiredCapabilityIds);
  if (node.capabilityRequirementIds.some((id) => !assessedCapabilities.has(id))) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }
  if (!Number.isSafeInteger(input.attemptMax) || input.attemptMax < 1 || input.attemptMax > node.limits.maxAttempts) {
    return { ok: false, error: { stage: "plan_limit", reason: "ATTEMPT_LIMIT_EXCEEDED" } };
  }
  if (!Number.isSafeInteger(input.dispatchesPerAttempt) || input.dispatchesPerAttempt < 1
    || input.dispatchesPerAttempt > node.limits.maxDispatches) {
    return { ok: false, error: { stage: "plan_limit", reason: "DISPATCH_LIMIT_EXCEEDED" } };
  }
  if (input.usage.outputTokenUpper > node.limits.maxOutputTokens) {
    return { ok: false, error: { stage: "plan_limit", reason: "OUTPUT_LIMIT_EXCEEDED" } };
  }

  const deploymentResult = DeploymentRevisionV1.safeParse(input.registry.deployment);
  const bindingResult = EffectiveRouteBindingV1.safeParse(input.registry.routeBinding);
  const tariffResult = TariffRevisionV1.safeParse(input.tariff);
  const chargeRulesResult = TariffChargeRulesV1.safeParse(input.chargeRules);
  if (!deploymentResult.success || !bindingResult.success || !tariffResult.success || !chargeRulesResult.success) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }
  const deployment = deploymentResult.data;
  const binding = bindingResult.data;
  const tariff = tariffResult.data;
  const chargeRules = chargeRulesResult.data;
  const { digest: deploymentDigest, ...deploymentBody } = deployment;
  const { digest: tariffDigest, ...tariffBody } = tariff;
  const { digest: chargeRulesDigest, ...chargeRulesBody } = chargeRules;
  if (digestJson(deploymentBody) !== deploymentDigest || digestJson(tariffBody) !== tariffDigest
    || digestJson(chargeRulesBody) !== chargeRulesDigest
    || deployment.id !== binding.deploymentRevisionId || deployment.id !== tariff.deploymentRevisionId
    || binding.tariffRevisionId !== tariff.id || chargeRules.tariffId !== tariff.id
    || chargeRulesDigest !== tariff.chargeRulesDigest
    || input.usage.deploymentRevisionId !== deployment.id
    || input.pricing.expectedDeploymentRevisionId !== deployment.id
    || input.pricing.expectedTariffId !== tariff.id
    || input.pricing.expectedBillingRouteDigest !== tariff.billingRouteDigest
    || input.usage.expectedChargeRulesDigest !== chargeRulesDigest) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }
  const registryEvidence = chargeRules.rules.every((rule) =>
    rule.evidenceObservationIds.every((id) => tariff.sourceObservationIds.includes(id)));
  if (!registryEvidence) return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  if (!admissionPinsMatchBinding(admissionPins, plan.body.mode, deployment, binding, tariff)) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }

  if (input.registry.nowUtc !== input.usage.nowUtc || input.registry.nowUtc !== input.pricing.nowUtc
    || input.registry.dispatchMustFinishByUtc !== input.usage.dispatchMustFinishByUtc
    || input.registry.dispatchMustFinishByUtc !== input.pricing.dispatchMustFinishByUtc) {
    return { ok: false, error: { stage: "source", reason: "TIME_PIN_MISMATCH" } };
  }

  let managedGrantVerified = false;
  if (binding.credentialHandleId === null && plan.body.mode !== "war_soul") {
    const grantResult = verifyManagedPoolGrantScopeV1({
      admissionPins,
      source: input.managedGrantSource,
      workspaceId: input.registry.workspaceId,
      mode: plan.body.mode,
      deploymentRevisionId: deployment.id,
      payerRef: binding.payerRef,
      effectiveRegionScope: binding.effectiveRegionScope,
      operation: input.registry.operation,
      requiredDataClasses: input.registry.requiredDataClasses,
      nowUtc: input.registry.nowUtc,
      dispatchMustFinishByUtc: input.registry.dispatchMustFinishByUtc,
    });
    managedGrantVerified = grantResult.ok && grantResult.grant.grantId === input.registry.scopedGrantId;
  }
  const registryDecision = assessRouteV1({ ...input.registry, tariff, chargeRules, managedGrantVerified });
  if (registryDecision.kind !== "eligible") return { ok: false, error: { stage: "registry", decision: registryDecision } };
  if (registryDecision.deploymentRevisionId !== deployment.id || registryDecision.tariffRevisionId !== tariff.id
    || registryDecision.capabilityRevisionId !== deployment.capabilityRevisionId
    || registryDecision.routeBindingDigest !== digestJson(binding)) {
    return { ok: false, error: { stage: "source", reason: "REGISTRY_SOURCE_MISMATCH" } };
  }

  const derived = deriveRouteUsageBoundsV1({ ...input.usage, chargeRules });
  if (!derived.ok) return { ok: false, error: { stage: "usage_bounds", reason: derived.reason } };
  const usageBoundsDigest = digestUsageUpperBoundsV1(derived.usageBoundsPerDispatch);
  if (!usageBoundsDigest || usageBoundsDigest !== derived.usageBoundsDigest) {
    return { ok: false, error: { stage: "usage_bounds", reason: "USAGE_SOURCE_UNSUPPORTED" } };
  }
  const reservation = reserveUsageWithTariffV1({
    ...input.pricing,
    tariff,
    chargeRules,
    expectedUsageBoundsDigest: usageBoundsDigest,
    usageBoundsPerDispatch: derived.usageBoundsPerDispatch,
    attemptMax: input.attemptMax,
    dispatchesPerAttempt: input.dispatchesPerAttempt,
  });
  if (!reservation.ok) return { ok: false, error: { stage: "tariff_bound", reason: reservation.reason } };

  const body = {
    schemaVersion: 1 as const,
    status: "conservative_cost_bound" as const,
    planDigest: plan.digest,
    nodeId: node.id,
    mode: plan.body.mode,
    lane: plan.body.lane,
    deploymentRevisionId: deployment.id,
    capabilityRevisionId: registryDecision.capabilityRevisionId,
    currentControlEpoch: registryDecision.currentControlEpoch,
    scopedGrantId: registryDecision.scopedGrantId,
    routeRevision: input.usage.routeRevision,
    adapterRevision: input.usage.adapterRevision,
    routeBindingDigest: registryDecision.routeBindingDigest,
    evaluatedAtUtc: input.registry.nowUtc,
    dispatchMustFinishByUtc: input.registry.dispatchMustFinishByUtc,
    tariffRevisionId: tariff.id,
    tariffDigest: reservation.tariffDigest,
    billingRouteDigest: reservation.billingRouteDigest,
    chargeRulesDigest: reservation.chargeRulesDigest,
    catalogSnapshotId: derived.catalogSnapshotId,
    costModelRevision: derived.costModelRevision,
    costModelDigest: derived.costModelDigest,
    tokenEvidenceDigest: derived.tokenEvidenceDigest,
    usageBoundsDigest: reservation.usageBoundsDigest,
    attemptMax: reservation.attemptMax,
    dispatchesPerAttempt: reservation.dispatchesPerAttempt,
    maximumChargedDispatches: reservation.maximumChargedDispatches,
    currency: reservation.currency,
    upperBoundUsdMicros: reservation.upperMicros,
    components: [...reservation.components].sort((a, b) => {
      const left = `${a.canonicalCategory}\u0000${a.scope}\u0000${a.usageUnit}`;
      const right = `${b.canonicalCategory}\u0000${b.scope}\u0000${b.usageUnit}`;
      return left < right ? -1 : left > right ? 1 : 0;
    }),
  };
  const parsedBody = RouteCostEnvelopeBodyV1.safeParse(body);
  if (!parsedBody.success) {
    return { ok: false, error: { stage: "envelope", reason: "ENVELOPE_INVALID", paths: parsedBody.error.issues.map((issue) => issue.path.join(".")) } };
  }
  const sealed = { ...parsedBody.data, digest: digestJson(parsedBody.data) };
  const parsedEnvelope = RouteCostEnvelopeSchemaV1.safeParse(sealed);
  if (!parsedEnvelope.success) {
    return { ok: false, error: { stage: "envelope", reason: "ENVELOPE_INVALID", paths: parsedEnvelope.error.issues.map((issue) => issue.path.join(".")) } };
  }
  const envelope: RouteCostEnvelopeV1 = parsedEnvelope.data;
  return { ok: true, registryDecision, envelope };
}

function admissionPinsMatchBinding(
  pins: NonNullable<ReturnType<typeof verifyRouteAdmissionPinsV1>>,
  mode: "work" | "war_soul" | "war_noitra",
  deployment: z.infer<typeof DeploymentRevisionV1>,
  binding: z.infer<typeof EffectiveRouteBindingV1>,
  tariff: z.infer<typeof TariffRevisionV1>,
): boolean {
  if (pins.mode !== mode) return false;
  if (binding.credentialHandleId === null) {
    const baselineShapeMatches = mode === "work"
      ? pins.baseline === null
      : pins.baseline !== null;
    return mode !== "war_soul" && pins.managedPoolDeploymentIds.includes(deployment.id)
      && baselineShapeMatches;
  }
  const baseline = pins.baseline;
  if (!baseline || mode === "work") return false;
  return baseline.deploymentRevisionId === deployment.id
    && baseline.endpointConfigId === binding.endpointConfigId
    && baseline.upstreamRouteId === binding.upstreamRouteId
    && baseline.revisionProofDigest === digestJson(deployment.revisionProof)
    && baseline.effectiveRegionScope === binding.effectiveRegionScope
    && baseline.payerRef === binding.payerRef
    && baseline.tariffRevisionId === tariff.id
    && baseline.credentialHandleId === binding.credentialHandleId
    && baseline.credentialEpoch === binding.credentialEpoch
    && baseline.configDigest === binding.configDigest
    && baseline.policyRevisionId === binding.policyRevisionId
    && baseline.dataPolicyDigest === binding.dataPolicyDigest;
}
