import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Uuid = z.uuid();
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const Positive = z.string().regex(/^[1-9][0-9]{0,23}$/);
const Unit = z.enum(["token", "image", "audio_millisecond", "request", "byte", "millisecond", "accelerator_millisecond", "usd_microunit"]);
const UsageKey = z.strictObject({ canonicalCategory: Id, scope: Id, unit: Unit });
const UsageBound = z.strictObject({
  ...UsageKey.shape,
  unitsPerDispatchUpper: Uint,
});
const UsageEvidence = z.strictObject({
  ...UsageKey.shape,
  evidenceObservationIds: z.array(Uuid).min(1).max(100_000).refine((ids) =>
    new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
});
const CostComponent = z.strictObject({
  canonicalCategory: Id,
  usageUnit: z.enum(["input_token", "output_token", "cached_input_token", "reasoning_token", "image", "audio_second", "request", "tool_call", "compute_second"]),
  unit: Unit,
  sku: Id.nullable(),
  scope: Id,
  treatment: z.enum(["independently_charged", "included_in"]),
  includedInCategory: Id.nullable(),
  unitsPerDispatchUpper: Uint,
  upperMicrosPerDispatch: Uint,
  upperMicrosAcrossAllDispatches: Uint,
  evidenceObservationIds: z.array(Uuid).min(1).max(100_000).refine((ids) =>
    new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
}).superRefine((component, ctx) => {
  if (component.treatment === "independently_charged"
    ? component.sku === null || component.includedInCategory !== null
    : component.sku !== null || component.includedInCategory === null
      || component.upperMicrosPerDispatch !== "0" || component.upperMicrosAcrossAllDispatches !== "0") {
    ctx.addIssue({ code: "custom", message: "Cost treatment and charged amount disagree." });
  }
});

const RouteCostEnvelopeV2BodyShape = z.strictObject({
  schemaVersion: z.literal(2),
  assurance: z.literal("conservative_tariff_bound_from_empirical_fit"),
  planDigest: Digest,
  optionId: Id,
  nodeId: Id,
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  deploymentRevisionId: Uuid,
  routeRevision: Id,
  adapterRevision: Id,
  routeBindingDigest: Digest,
  evaluatedAtUtc: z.iso.datetime(),
  tariffObservedAtUtc: z.iso.datetime(),
  maxTariffAgeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  dispatchMustFinishByUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  tariffRevisionId: Uuid,
  tariffDigest: Digest,
  billingRouteDigest: Digest,
  chargeRulesDigest: Digest,
  catalogSnapshotId: Uuid,
  costModelRevision: Id,
  costModelDigest: Digest,
  tokenFitEvidenceDigest: Digest,
  usageBoundsDigest: Digest,
  usageBoundsPerDispatch: z.array(UsageBound).min(1).max(64),
  usageEvidence: z.array(UsageEvidence).min(1).max(64),
  attemptMax: z.number().int().min(1).max(100),
  dispatchesPerAttempt: z.number().int().min(1).max(100),
  maximumChargedDispatches: z.number().int().min(1).max(10_000),
  currency: z.literal("USD"),
  upperBoundUsdMicros: Uint,
  components: z.array(CostComponent).min(1).max(64),
}).superRefine((envelope, ctx) => {
  if ((envelope.mode === "war_soul" ? "soul" : "noitra") !== envelope.lane
    || Date.parse(envelope.evaluatedAtUtc) > Date.parse(envelope.dispatchMustFinishByUtc)
    || Date.parse(envelope.tariffObservedAtUtc) > Date.parse(envelope.evaluatedAtUtc)
    || Date.parse(envelope.evaluatedAtUtc) - Date.parse(envelope.tariffObservedAtUtc) > envelope.maxTariffAgeMs
    || Date.parse(envelope.dispatchMustFinishByUtc) - Date.parse(envelope.tariffObservedAtUtc) > envelope.maxTariffAgeMs
    || Date.parse(envelope.validUntilUtc) - Date.parse(envelope.tariffObservedAtUtc) > envelope.maxTariffAgeMs
    || Date.parse(envelope.dispatchMustFinishByUtc) >= Date.parse(envelope.validUntilUtc)
    || envelope.maximumChargedDispatches !== envelope.attemptMax * envelope.dispatchesPerAttempt) {
    ctx.addIssue({ code: "custom", path: ["dispatchMustFinishByUtc"], message: "Cost envelope scope, validity, or maximum dispatch count is inconsistent." });
  }

  const bounds = envelope.usageBoundsPerDispatch;
  const usageKeys = bounds.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  const componentKeys = envelope.components.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  const evidenceKeys = envelope.usageEvidence.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  if (new Set(usageKeys).size !== usageKeys.length || usageKeys.some((key, index) => index > 0 && usageKeys[index - 1]! >= key)
    || new Set(componentKeys).size !== componentKeys.length || componentKeys.some((key, index) => index > 0 && componentKeys[index - 1]! >= key)
    || new Set(evidenceKeys).size !== evidenceKeys.length || evidenceKeys.some((key, index) => index > 0 && evidenceKeys[index - 1]! >= key)
    || usageKeys.length !== componentKeys.length || usageKeys.some((key, index) => key !== componentKeys[index])
    || usageKeys.length !== evidenceKeys.length || usageKeys.some((key, index) => key !== evidenceKeys[index])) {
    ctx.addIssue({ code: "custom", path: ["usageBoundsPerDispatch"], message: "Cost, usage, and evidence keys must match in canonical order." });
  }

  let total = 0n;
  for (const [index, component] of envelope.components.entries()) {
    const bound = bounds[index];
    if (!bound || BigInt(bound.unitsPerDispatchUpper) !== BigInt(component.unitsPerDispatchUpper)
      || !usageUnitCompatible(component.usageUnit, component.unit)
      || BigInt(component.upperMicrosPerDispatch) * BigInt(envelope.maximumChargedDispatches)
        !== BigInt(component.upperMicrosAcrossAllDispatches)) {
      ctx.addIssue({ code: "custom", path: ["components", index], message: "Cost component must match the per-dispatch usage and cover every charged dispatch." });
    }
    if (component.treatment === "independently_charged") total += BigInt(component.upperMicrosAcrossAllDispatches);
    else {
      const parent = envelope.components.find((candidate) => candidate.canonicalCategory === component.includedInCategory
        && candidate.scope === component.scope && candidate.usageUnit === component.usageUnit
        && candidate.treatment === "independently_charged");
      if (!parent || BigInt(component.unitsPerDispatchUpper) > BigInt(parent.unitsPerDispatchUpper)) {
        ctx.addIssue({ code: "custom", path: ["components", index, "includedInCategory"], message: "Included usage must fit its independently charged parent." });
      }
    }
  }
  if (total !== BigInt(envelope.upperBoundUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["upperBoundUsdMicros"], message: "Cost total must equal independently charged components." });
  }
});

function usageUnitCompatible(rateUnit: z.infer<typeof CostComponent>["usageUnit"], boundUnit: z.infer<typeof Unit>): boolean {
  switch (rateUnit) {
    case "input_token": case "output_token": case "cached_input_token": case "reasoning_token": case "tool_call": return boundUnit === "token";
    case "audio_second": return boundUnit === "audio_millisecond";
    case "image": return boundUnit === "image";
    case "request": return boundUnit === "request";
    case "compute_second": return boundUnit === "millisecond" || boundUnit === "accelerator_millisecond";
  }
}

export const RouteCostEnvelopeV2Body = RouteCostEnvelopeV2BodyShape;
export const RouteCostEnvelopeV2 = z.strictObject({ ...RouteCostEnvelopeV2BodyShape.shape, digest: Digest });
export type RouteCostEnvelopeV2 = z.infer<typeof RouteCostEnvelopeV2>;

/**
 * Cost evidence for the plan-free Work/raw BYOK request. This is a tariff-based
 * estimate used with internal exposure holds; it never caps the provider invoice.
 */
const WorkByokBaselineCostEnvelopeBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assurance: z.literal("published_tariff_estimate_not_provider_invoice_cap"),
  originalTaskDigest: Digest,
  optionId: Id,
  nodeId: Id,
  mode: z.enum(["work", "war_soul"]),
  lane: z.literal("raw"),
  deploymentRevisionId: Uuid,
  routeRevision: Id,
  adapterRevision: Id,
  effectiveRouteBindingDigest: Digest,
  evaluatedAtUtc: z.iso.datetime(),
  tariffObservedAtUtc: z.iso.datetime(),
  maxTariffAgeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  dispatchMustFinishByUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  tariffRevisionId: Uuid,
  tariffDigest: Digest,
  billingRouteDigest: Digest,
  chargeRulesDigest: Digest,
  catalogSnapshotId: Uuid,
  costModelRevision: Id,
  costModelDigest: Digest,
  tokenFitEvidenceDigest: Digest,
  usageBoundsDigest: Digest,
  usageBoundsPerDispatch: z.array(UsageBound).min(1).max(64),
  usageEvidence: z.array(UsageEvidence).min(1).max(64),
  attemptMax: z.literal(1),
  dispatchesPerAttempt: z.literal(1),
  maximumChargedDispatches: z.literal(1),
  currency: z.literal("USD"),
  estimatedProviderCostUsdMicros: Uint,
  components: z.array(CostComponent).min(1).max(64),
}).superRefine((envelope, ctx) => {
  const evaluated = Date.parse(envelope.evaluatedAtUtc);
  const tariffObserved = Date.parse(envelope.tariffObservedAtUtc);
  const deadline = Date.parse(envelope.dispatchMustFinishByUtc);
  const validUntil = Date.parse(envelope.validUntilUtc);
  if (![evaluated, tariffObserved, deadline, validUntil].every(Number.isFinite)
    || tariffObserved > evaluated || deadline < evaluated
    || evaluated - tariffObserved > envelope.maxTariffAgeMs
    || deadline - tariffObserved > envelope.maxTariffAgeMs
    || validUntil <= deadline || validUntil - tariffObserved > envelope.maxTariffAgeMs) {
    ctx.addIssue({ code: "custom", path: ["validUntilUtc"], message: "Work/raw tariff evidence must remain fresh through the bounded dispatch deadline." });
  }
  const bounds = envelope.usageBoundsPerDispatch;
  const components = envelope.components;
  const evidence = envelope.usageEvidence;
  const key = (item: { canonicalCategory: string; scope: string; unit: string }) =>
    `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`;
  const boundKeys = bounds.map(key);
  const componentKeys = components.map(key);
  const evidenceKeys = evidence.map(key);
  const canonicallySorted = (keys: string[]) => keys.every((item, index) => index === 0 || keys[index - 1]! < item);
  if (!canonicallySorted(boundKeys) || !canonicallySorted(componentKeys) || !canonicallySorted(evidenceKeys)
    || new Set(boundKeys).size !== boundKeys.length || new Set(componentKeys).size !== componentKeys.length
    || new Set(evidenceKeys).size !== evidenceKeys.length
    || boundKeys.length !== componentKeys.length || boundKeys.some((item, index) => item !== componentKeys[index])
    || boundKeys.length !== evidenceKeys.length || boundKeys.some((item, index) => item !== evidenceKeys[index])) {
    ctx.addIssue({ code: "custom", path: ["usageBoundsPerDispatch"], message: "Work/raw usage, tariff and evidence lines must have identical canonical keys." });
  }
  let total = 0n;
  for (const [index, component] of components.entries()) {
    const bound = bounds[index];
    if (!bound || BigInt(bound.unitsPerDispatchUpper) !== BigInt(component.unitsPerDispatchUpper)
      || !usageUnitCompatible(component.usageUnit, component.unit)
      || component.upperMicrosPerDispatch !== component.upperMicrosAcrossAllDispatches) {
      ctx.addIssue({ code: "custom", path: ["components", index], message: "Each Work/raw charge must match its single-dispatch usage ceiling." });
    }
    if (component.treatment === "independently_charged") total += BigInt(component.upperMicrosPerDispatch);
    else {
      const parent = components.find((candidate) => candidate.canonicalCategory === component.includedInCategory
        && candidate.scope === component.scope && candidate.usageUnit === component.usageUnit
        && candidate.treatment === "independently_charged");
      if (!parent || BigInt(component.unitsPerDispatchUpper) > BigInt(parent.unitsPerDispatchUpper)) {
        ctx.addIssue({ code: "custom", path: ["components", index, "includedInCategory"], message: "Included usage must fit its independently charged parent." });
      }
    }
  }
  if (total !== BigInt(envelope.estimatedProviderCostUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["estimatedProviderCostUsdMicros"], message: "The tariff estimate must equal the independently charged component estimates." });
  }
});

export const WorkByokBaselineCostEnvelopeV1 = z.strictObject({
  ...WorkByokBaselineCostEnvelopeBodyV1.shape,
  digest: Digest,
});
export type WorkByokBaselineCostEnvelope = z.infer<typeof WorkByokBaselineCostEnvelopeV1>;
