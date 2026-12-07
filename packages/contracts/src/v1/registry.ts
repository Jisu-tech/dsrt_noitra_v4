import { z } from "zod";

const Uuid = z.uuid();
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Slug = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/);
const OpaqueProviderId = z.string().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), "Provider request IDs are opaque but cannot contain control characters.");
const RevisionState = z.enum(["candidate", "active", "preview", "sunset_scheduled", "stale", "retired", "revoked"]);
const ObservationRef = z.array(Uuid).min(1).max(256).refine((ids) => new Set(ids).size === ids.length);
const PostgresBigintMaximumV1 = 9_223_372_036_854_775_807n;
export const PostgresBigintTextV1 = z.string().refine(
  (value) => /^(0|[1-9][0-9]{0,18})$/u.test(value) && BigInt(value) <= PostgresBigintMaximumV1,
  "Value must be a non-negative PostgreSQL bigint encoded as decimal text.",
);
export const PositivePostgresBigintTextV1 = PostgresBigintTextV1.refine(
  (value) => value !== "0",
  "Value must be a positive PostgreSQL bigint encoded as decimal text.",
);
export const EffectiveTimeV1 = z.discriminatedUnion("precision", [
  z.strictObject({ precision: z.literal("instant"), fromUtc: z.iso.datetime().nullable(), toUtc: z.iso.datetime().nullable() })
    .refine((value) => (value.fromUtc !== null || value.toUtc !== null) && (value.fromUtc === null || value.toUtc === null || Date.parse(value.toUtc) > Date.parse(value.fromUtc))),
  z.strictObject({ precision: z.literal("day"), fromDate: z.iso.date().nullable(), toDate: z.iso.date().nullable() })
    .refine((value) => (value.fromDate !== null || value.toDate !== null) && (value.fromDate === null || value.toDate === null || value.toDate > value.fromDate)),
  z.strictObject({ precision: z.literal("unknown"), sourceText: z.string().max(256).nullable() }),
]);
export type EffectiveTime = z.infer<typeof EffectiveTimeV1>;

export const RegistryProviderV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerKey: Slug, displayName: z.string().min(1).max(200), enabled: z.boolean(),
});
export const RegistryModelFamilyV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerId: Uuid, familyKey: Slug, displayName: z.string().min(1).max(200),
});
export const ProviderModelIdentityV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerId: Uuid, familyId: Uuid.nullable(), providerModelId: OpaqueProviderId,
});
export const RegistrySourceManifestV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerId: Uuid, sourceKey: Slug,
  revision: z.string().min(1).max(128), approvalState: z.enum(["proposed", "approved", "retired"]),
  host: z.string().min(1).max(253), paths: z.array(z.string().regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/u)).min(1).max(64),
  credentialRole: Slug.nullable(), responseSchemaRevision: Slug, coverageScopeDigest: Digest,
  pagination: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("none") }), z.strictObject({ kind: z.literal("page_token"), requestField: Slug, responseField: Slug }), z.strictObject({ kind: z.literal("cursor"), requestField: Slug, responseField: Slug })]),
  requestTimeoutMs: z.number().int().min(100).max(30_000), maxPages: z.number().int().min(1).max(50), maxDecodedBytes: z.number().int().min(1).max(5_242_880), manifestDigest: Digest,
});
const RegistryEndpointConfigFieldsV1 = {
  schemaVersion: z.literal(1), configKey: Slug, providerId: Uuid, surfaceId: Slug,
  endpointOrigin: z.url().refine((value) => { const url = new URL(value); return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password; }),
  // Optional only for legacy records. New provider registrations should pin the complete request path.
  endpointPath: z.string().min(1).max(512).regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/u).refine((value) => !value.includes("//") && !value.split("/").some((segment) => segment === "." || segment === ".." )).optional(),
  host: z.string().min(1).max(253), allowedPathPrefixes: z.array(z.string().regex(/^\/[A-Za-z0-9._~!$&()*+,;=:@%/-]*$/u)).min(1).max(64),
  routePolicyDigest: Digest, approvalState: z.enum(["proposed", "approved", "retired"]),
} as const;
export const RegistryEndpointConfigBodyV1 = z.strictObject(RegistryEndpointConfigFieldsV1)
  .refine((value) => new URL(value.endpointOrigin).host === value.host, "Endpoint origin must match its fixed allowed host.");
export const RegistryEndpointConfigV1 = z.strictObject({ ...RegistryEndpointConfigFieldsV1, configDigest: Digest })
  .refine((value) => new URL(value.endpointOrigin).host === value.host, "Endpoint origin must match its fixed allowed host.");
export type RegistryEndpointConfigBody = z.infer<typeof RegistryEndpointConfigBodyV1>;

export const RegistryObservationBodyV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerId: Uuid, sourceId: Slug, scopeDigest: Digest,
  sourceType: z.enum(["inventory", "lifecycle_notice", "documentation", "account_agreement", "synthetic_probe", "internal_policy"]),
  verifiedUri: z.url().refine((value) => { const url = new URL(value); return url.protocol === "https:" && url.username === "" && url.password === "" && url.search === "" && url.hash === ""; }, "Registry source URI must be HTTPS and contain no credentials, query, or fragment."),
  fetchedAtUtc: z.iso.datetime(), effectiveTime: EffectiveTimeV1, capturedPayloadDigest: Digest, privateCaptureRef: z.string().min(1).max(512),
  parserRevision: Slug, authority: z.enum(["official_structured", "official_notice", "approved_probe", "internal_control"]),
  coverageStatus: z.enum(["complete", "partial", "failed", "not_applicable"]), coverageDigest: Digest.nullable(),
  recordedAtUtc: z.iso.datetime(),
});
export const RegistryObservationV1 = z.strictObject({ ...RegistryObservationBodyV1.shape, digest: Digest });

export const CapabilityValueV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("flag"), value: z.boolean() }),
  z.strictObject({ kind: z.literal("integer"), value: z.string().regex(/^-?(0|[1-9][0-9]{0,23})$/) }),
  z.strictObject({ kind: z.literal("text"), value: z.string().max(2048) }),
  z.strictObject({ kind: z.literal("enum"), value: Slug }),
  z.strictObject({ kind: z.literal("record"), value: z.record(Slug, z.union([z.boolean(), z.string().max(512), z.number().finite(), z.null()])).refine((value) => Object.keys(value).length <= 32) }),
]);
export const CapabilityAssertionV1 = z.strictObject({
  capabilityId: Slug, status: z.enum(["supported", "unknown", "unsupported"]), value: CapabilityValueV1.nullable(),
  evidenceObservationIds: ObservationRef, testedAtUtc: z.iso.datetime().nullable(), validUntilUtc: z.iso.datetime().nullable(),
}).superRefine((value, ctx) => {
  if (value.status === "supported" && (value.value === null || value.evidenceObservationIds.length === 0 || value.testedAtUtc === null || value.validUntilUtc === null)) ctx.addIssue({ code: "custom", message: "Supported capabilities require a value, evidence, and a validity interval." });
  if (value.status !== "supported" && value.value !== null) ctx.addIssue({ code: "custom", message: "Only supported capabilities may include a value." });
  if (value.status === "unsupported" && value.evidenceObservationIds.length === 0) ctx.addIssue({ code: "custom", message: "Unsupported capabilities require evidence." });
  if (value.testedAtUtc && value.validUntilUtc && Date.parse(value.validUntilUtc) <= Date.parse(value.testedAtUtc)) ctx.addIssue({ code: "custom", message: "Capability evidence validity must be positive." });
});
export const CapabilityRevisionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, deploymentRevisionId: Uuid, state: RevisionState,
  assertions: z.array(CapabilityAssertionV1).max(256).refine((items) => new Set(items.map((x) => x.capabilityId)).size === items.length),
  policyRevisionId: Uuid, sourceObservationIds: ObservationRef, observedAtUtc: z.iso.datetime(), validUntilUtc: z.iso.datetime(),
}).superRefine((value, ctx) => {
  if (Date.parse(value.validUntilUtc) <= Date.parse(value.observedAtUtc)) ctx.addIssue({ code: "custom", message: "Capability validity must be a positive interval." });
  const sources = new Set(value.sourceObservationIds);
  if (value.assertions.some((assertion) => assertion.evidenceObservationIds.some((id) => !sources.has(id)))) ctx.addIssue({ code: "custom", message: "Capability assertion evidence must be part of the revision evidence set." });
});
export const CapabilityRevisionV1 = z.strictObject({ ...CapabilityRevisionBodyV1.shape, digest: Digest });

/** Canonical capability identifiers for source-backed provider token limits. */
export const MODEL_CONTEXT_WINDOW_TOKENS_CAPABILITY_V1 = "context_window_tokens" as const;
export const MODEL_MAX_OUTPUT_TOKENS_CAPABILITY_V1 = "max_output_tokens" as const;

export const DeploymentRevisionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerId: Uuid, modelIdentityId: Uuid, modelRequestId: OpaqueProviderId, surfaceId: Slug,
  endpointConfigId: Slug, upstreamRouteId: Slug.nullable(), effectiveRegionScope: Slug,
  revisionProof: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("versioned_identity"), value: OpaqueProviderId, evidenceObservationIds: ObservationRef }),
    z.strictObject({ kind: z.literal("unverified_alias"), alias: OpaqueProviderId }),
  ]),
  capabilityRevisionId: Uuid, policyRevisionId: Uuid, sourceObservationIds: ObservationRef,
  naturalKeyDigest: Digest, lifecycleState: RevisionState, observedAtUtc: z.iso.datetime(), validUntilUtc: z.iso.datetime(), effectiveTime: EffectiveTimeV1,
}).superRefine((value, ctx) => {
  if (Date.parse(value.validUntilUtc) <= Date.parse(value.observedAtUtc)) ctx.addIssue({ code: "custom", message: "Invalid deployment validity interval." });
  if (value.revisionProof.kind === "versioned_identity" && value.revisionProof.evidenceObservationIds.some((id) => !value.sourceObservationIds.includes(id))) ctx.addIssue({ code: "custom", message: "Revision proof evidence must be part of the deployment evidence set." });
});
export const DeploymentRevisionV1 = z.strictObject({ ...DeploymentRevisionBodyV1.shape, digest: Digest });

export const TariffRateV1 = z.strictObject({
  sku: Slug, usageUnit: z.enum(["input_token", "output_token", "cached_input_token", "reasoning_token", "image", "audio_second", "request", "tool_call", "compute_second"]),
  currency: z.string().regex(/^[A-Z]{3}$/), lowerMicrosNumerator: z.string().regex(/^(0|[1-9][0-9]{0,23})$/), upperMicrosNumerator: z.string().regex(/^(0|[1-9][0-9]{0,23})$/),
  unitDenominator: z.string().regex(/^[1-9][0-9]{0,23}$/), evidenceObservationId: Uuid,
}).refine((rate) => BigInt(rate.lowerMicrosNumerator) <= BigInt(rate.upperMicrosNumerator), "Rate lower bound must not exceed its upper bound.");
const TariffBodyShape = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, deploymentRevisionId: Uuid, billingRouteDigest: Digest, regionScope: Slug,
  sku: Slug, accountCohort: Slug.nullable(), state: RevisionState, certainty: z.enum(["known", "bounded", "unknown"]),
  rates: z.array(TariffRateV1).max(128), effectiveTime: EffectiveTimeV1,
  observedAtUtc: z.iso.datetime(), validUntilUtc: z.iso.datetime(), sourceObservationIds: ObservationRef,
  chargeRulesDigest: Digest,
});
function validateTariff(value: z.infer<typeof TariffBodyShape>, ctx: z.RefinementCtx): void {
  if (value.certainty === "unknown" && value.rates.length !== 0) ctx.addIssue({ code: "custom", message: "Unknown tariff cannot contain numeric rates." });
  if (value.certainty === "known" && value.rates.length === 0) ctx.addIssue({ code: "custom", message: "Known tariff requires verified rate lines." });
  if (value.certainty === "known" && value.rates.some((rate) => rate.lowerMicrosNumerator !== rate.upperMicrosNumerator)) ctx.addIssue({ code: "custom", message: "Known tariff rates must have equal bounds." });
  if (value.certainty === "bounded" && value.rates.length === 0) ctx.addIssue({ code: "custom", message: "Bounded tariff requires verified upper-bound rate lines." });
  if (Date.parse(value.validUntilUtc) <= Date.parse(value.observedAtUtc)) ctx.addIssue({ code: "custom", message: "Tariff validity must be a positive interval." });
  const sources = new Set(value.sourceObservationIds);
  if (value.rates.some((rate) => !sources.has(rate.evidenceObservationId))) ctx.addIssue({ code: "custom", message: "Tariff rate evidence must be part of the revision evidence set." });
}
export const TariffRevisionBodyV1 = TariffBodyShape.superRefine(validateTariff);
export const TariffRevisionV1 = z.strictObject({ ...TariffBodyShape.shape, digest: Digest }).superRefine((value, ctx) => validateTariff(value, ctx));

const TariffChargeUnitV1 = z.enum(["token", "image", "audio_millisecond", "request", "byte", "millisecond", "accelerator_millisecond", "usd_microunit"]);
const TariffChargeRuleKeyV1 = z.strictObject({
  canonicalCategory: Slug,
  unit: TariffChargeUnitV1,
  scope: Slug,
});
export const TariffChargeRuleV1 = z.strictObject({
  ...TariffChargeRuleKeyV1.shape,
  treatment: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("independently_charged"), usageUnit: TariffRateV1.shape.usageUnit, sku: Slug, roundingBoundary: z.literal("per_dispatch_line") }),
    z.strictObject({ kind: z.literal("included_in"), category: Slug, unit: TariffChargeUnitV1, scope: Slug }),
    z.strictObject({ kind: z.literal("unknown") }),
  ]),
  evidenceObservationIds: ObservationRef.refine((ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
});
const TariffChargeRulesShapeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  tariffId: Uuid,
  rules: z.array(TariffChargeRuleV1).min(1).max(64),
});
function validateTariffChargeRules(body: z.infer<typeof TariffChargeRulesShapeV1>, ctx: z.RefinementCtx): void {
  const keys = body.rules.map((rule) => `${rule.canonicalCategory}\u0000${rule.scope}\u0000${rule.unit}`);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "Charge rules must be unique by category, scope and unit." });
  if (keys.some((key, index) => index > 0 && keys[index - 1]! >= key)) {
    ctx.addIssue({ code: "custom", message: "Charge rules must be in canonical category, scope and unit order." });
  }
  const byKey = new Map(body.rules.map((rule) => [`${rule.canonicalCategory}\u0000${rule.scope}\u0000${rule.unit}`, rule]));
  for (const [index, rule] of body.rules.entries()) {
    if (rule.treatment.kind !== "included_in") continue;
    const parentKey = `${rule.treatment.category}\u0000${rule.treatment.scope}\u0000${rule.treatment.unit}`;
    const parent = byKey.get(parentKey);
    if (!parent || parent.treatment.kind !== "independently_charged" || parentKey === keys[index]
      || rule.treatment.unit !== rule.unit || rule.treatment.scope !== rule.scope) {
      ctx.addIssue({ code: "custom", path: ["rules", index, "treatment"], message: "Included usage must refer directly to a distinct, independently charged category with the same unit and scope." });
    }
  }
}
export const TariffChargeRulesBodyV1 = TariffChargeRulesShapeV1.superRefine(validateTariffChargeRules);
export const TariffChargeRulesV1 = z.strictObject({ ...TariffChargeRulesShapeV1.shape, digest: Digest }).superRefine(validateTariffChargeRules);
export type TariffChargeRule = z.infer<typeof TariffChargeRuleV1>;
export type TariffChargeRules = z.infer<typeof TariffChargeRulesV1>;

const RouteCostUsageSourceV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("input_token_upper") }),
  z.strictObject({ kind: z.literal("output_token_upper") }),
  z.strictObject({ kind: z.literal("one_per_dispatch") }),
  z.strictObject({ kind: z.literal("fixed_per_dispatch_upper"), upper: z.string().regex(/^(0|[1-9][0-9]{0,23})$/) }),
]);
export const RouteCostUsageClassV1 = z.strictObject({
  canonicalCategory: Slug,
  unit: TariffChargeUnitV1,
  scope: Slug,
  source: RouteCostUsageSourceV1,
  evidenceObservationIds: ObservationRef.refine((ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
});
const RouteCostModelShapeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  revision: Slug,
  catalogSnapshotId: Uuid,
  chargeRulesDigest: Digest,
  observedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  tokenizerRevision: Slug.nullable(),
  sourceObservationIds: ObservationRef.refine((ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
  usageClasses: z.array(RouteCostUsageClassV1).min(1).max(64),
});
function validateRouteCostModel(value: z.infer<typeof RouteCostModelShapeV1>, ctx: z.RefinementCtx): void {
  if (Date.parse(value.validUntilUtc) <= Date.parse(value.observedAtUtc)) {
    ctx.addIssue({ code: "custom", path: ["validUntilUtc"], message: "Cost-model validity must be positive." });
  }
  const keys = value.usageClasses.map((entry) => `${entry.canonicalCategory}\u0000${entry.scope}\u0000${entry.unit}`);
  if (new Set(keys).size !== keys.length || keys.some((key, index) => index > 0 && keys[index - 1]! >= key)) {
    ctx.addIssue({ code: "custom", path: ["usageClasses"], message: "Usage classes must be unique and canonically ordered." });
  }
  const sourceIds = new Set(value.sourceObservationIds);
  if (value.usageClasses.some((entry) => entry.evidenceObservationIds.some((id) => !sourceIds.has(id)))) {
    ctx.addIssue({ code: "custom", path: ["usageClasses"], message: "Usage-class evidence must be included in the cost-model source set." });
  }
  if (value.tokenizerRevision === null && value.usageClasses.some((entry) => entry.source.kind === "input_token_upper" || entry.source.kind === "output_token_upper")) {
    ctx.addIssue({ code: "custom", path: ["tokenizerRevision"], message: "Token-derived usage classes require a pinned tokenizer or certified-counter revision." });
  }
  if (value.usageClasses.some((entry) => (entry.source.kind === "input_token_upper"
    && (entry.canonicalCategory !== "input_tokens" || entry.unit !== "token"))
    || (entry.source.kind === "output_token_upper" && (entry.canonicalCategory !== "output_tokens" || entry.unit !== "token"))
    || (entry.source.kind === "one_per_dispatch" && (entry.canonicalCategory !== "request_count" || entry.unit !== "request")))) {
    ctx.addIssue({ code: "custom", path: ["usageClasses"], message: "Token and request sources must use their canonical category and unit." });
  }
}
export const RouteCostModelBodyV1 = RouteCostModelShapeV1.superRefine(validateRouteCostModel);
export const RouteCostModelV1 = z.strictObject({ ...RouteCostModelShapeV1.shape, digest: Digest }).superRefine(validateRouteCostModel);
export type RouteCostModel = z.infer<typeof RouteCostModelV1>;

export const AliasResolutionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, providerId: Uuid, modelIdentityId: Uuid, alias: OpaqueProviderId, modelRequestId: OpaqueProviderId,
  sourceObservationIds: ObservationRef, effectiveTime: EffectiveTimeV1,
  observedAtUtc: z.iso.datetime(), resolutionDigest: Digest,
});
export const AliasResolutionV1 = z.strictObject({ ...AliasResolutionBodyV1.shape, digest: Digest });

export const CredentialEntitlementV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, workspaceId: Uuid, ownerId: Uuid, credentialHandleId: Uuid, credentialEpoch: PositivePostgresBigintTextV1,
  deploymentRevisionId: Uuid, operation: Slug, policyRevisionId: Uuid, result: z.enum(["verified", "denied", "unknown", "expired"]),
  observedAtUtc: z.iso.datetime(), validUntilUtc: z.iso.datetime(), evidenceDigest: Digest,
});

export const StrictPairPinsV1 = z.strictObject({
  deploymentRevisionId: Uuid,
  endpointConfigId: Slug, upstreamRouteId: Slug.nullable(), revisionProofDigest: Digest, effectiveRegionScope: Slug,
  payerRef: Slug, tariffRevisionId: Uuid,
  credentialHandleId: Uuid, credentialEpoch: PositivePostgresBigintTextV1, configDigest: Digest,
});

export const CatalogSnapshotBodyV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, snapshotDigest: Digest, publishedAtUtc: z.iso.datetime(), expiresAtUtc: z.iso.datetime(),
  providerPartitions: z.array(z.strictObject({ providerId: Uuid, partitionId: Uuid, partitionDigest: Digest, sourceScopeDigest: Digest })).max(128)
    .refine((items) => new Set(items.map((item) => item.providerId)).size === items.length),
  policyRevisionId: Uuid, publicationSequence: z.string().regex(/^(0|[1-9][0-9]{0,23})$/),
}).refine((value) => Date.parse(value.expiresAtUtc) > Date.parse(value.publishedAtUtc), "Catalog snapshot expiry must follow publication.");
export const CatalogSnapshotV1 = z.strictObject({ ...CatalogSnapshotBodyV1.shape, digest: Digest });

export const RegistryRouteReasonV1 = z.enum([
  "ACCESS_DENIED", "PIN_UNVERIFIED", "ROUTE_DISABLED", "POLICY_INELIGIBLE", "ENTITLEMENT_UNVERIFIED",
  "CAPABILITY_UNVERIFIED", "CAPABILITY_UNSUPPORTED", "EXPOSURE_UNBOUNDED", "ROUTE_TEMPORARILY_UNAVAILABLE",
]);

export const RegistryRouteDecisionV1 = z.discriminatedUnion("kind", [
  z.strictObject({
    schemaVersion: z.literal(1), kind: z.literal("eligible"), deploymentRevisionId: Uuid, capabilityRevisionId: Uuid,
    tariffRevisionId: Uuid, currentControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), scopedGrantId: Uuid, routeBindingDigest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), kind: z.literal("ineligible"), reasons: z.array(RegistryRouteReasonV1).min(1).max(9),
    publicReason: RegistryRouteReasonV1,
  }).superRefine((decision, ctx) => {
    if (new Set(decision.reasons).size !== decision.reasons.length) {
      ctx.addIssue({ code: "custom", message: "Route ineligibility reasons must be unique." });
    }
    if (decision.publicReason !== decision.reasons[0]) {
      ctx.addIssue({ code: "custom", message: "The public reason must be the first prioritized route ineligibility reason." });
    }
  }),
]);

export const EffectiveRouteBindingV1 = z.strictObject({
  schemaVersion: z.literal(1), id: Uuid, deploymentRevisionId: Uuid, endpointConfigId: Slug, upstreamRouteId: Slug.nullable(),
  effectiveRegionScope: Slug, payerRef: Slug, tariffRevisionId: Uuid, credentialHandleId: Uuid.nullable(),
  credentialEpoch: PostgresBigintTextV1, configDigest: Digest, policyRevisionId: Uuid, dataPolicyDigest: Digest,
}).refine((value) => (value.credentialHandleId === null && value.credentialEpoch === "0")
  || (value.credentialHandleId !== null && value.credentialEpoch !== "0"), "Credential handle and epoch must be pinned together.");

export type RegistryObservation = z.infer<typeof RegistryObservationV1>;
export type ProviderModelIdentity = z.infer<typeof ProviderModelIdentityV1>;
export type CapabilityRevision = z.infer<typeof CapabilityRevisionV1>;
export type DeploymentRevision = z.infer<typeof DeploymentRevisionV1>;
export type TariffRevision = z.infer<typeof TariffRevisionV1>;
export type CredentialEntitlement = z.infer<typeof CredentialEntitlementV1>;
export type StrictPairPins = z.infer<typeof StrictPairPinsV1>;
export type EffectiveRouteBinding = z.infer<typeof EffectiveRouteBindingV1>;
export type CatalogSnapshot = z.infer<typeof CatalogSnapshotV1>;
export type RegistryRouteDecision = z.infer<typeof RegistryRouteDecisionV1>;
