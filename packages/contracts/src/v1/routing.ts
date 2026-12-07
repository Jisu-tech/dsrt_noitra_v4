import { z } from "zod";
import { EXECUTION_MAX_ATTEMPTS_V1 } from "./execution.js";
import { PositivePostgresBigintTextV1 } from "./registry.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const PositiveUint = z.string().regex(/^[1-9][0-9]{0,23}$/);
const CanonicalUuidV1 = z.uuid().refine((value) => value === value.toLowerCase(), "UUIDs must use canonical lowercase text.");
const Resource = z.enum(["usd_micros", "provider_exposure_micros", "token", "request", "credit_unit", "concurrency", "compute_ms"]);
const DataClassIdsV1 = z.array(Id).min(1).max(64)
  .refine((ids) => new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id),
    "Data class identifiers must be unique and in stable ASCII order.");
export const CredentialSourceKindV1 = z.enum(["byok_entitlement", "managed_pool_grant"]);
export type CredentialSourceKind = z.infer<typeof CredentialSourceKindV1>;

const RouteAdmissionBaselinePinV1 = z.strictObject({
  deploymentRevisionId: CanonicalUuidV1,
  endpointConfigId: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  upstreamRouteId: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/).nullable(),
  revisionProofDigest: z.string().regex(/^[0-9a-f]{64}$/),
  effectiveRegionScope: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  payerRef: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  tariffRevisionId: CanonicalUuidV1,
  credentialHandleId: CanonicalUuidV1,
  credentialEpoch: PositivePostgresBigintTextV1,
  credentialEntitlementId: CanonicalUuidV1,
  entitlementEvidenceDigest: Digest,
  configDigest: z.string().regex(/^[0-9a-f]{64}$/),
  policyRevisionId: CanonicalUuidV1,
  dataPolicyDigest: z.string().regex(/^[0-9a-f]{64}$/),
});
export const RouteAdmissionManagedGrantPinV1 = z.strictObject({
  grantId: CanonicalUuidV1,
  deploymentRevisionId: CanonicalUuidV1,
  grantEpoch: PositivePostgresBigintTextV1,
  payerRef: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  policyRevisionId: CanonicalUuidV1,
  mode: z.enum(["work", "war_noitra"]),
  regionScope: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  allowedOperations: z.array(z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/)).min(1).max(64)
    .refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  allowedDataClasses: z.array(z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/)).min(1).max(64)
    .refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  validFromUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
}).superRefine((grant, ctx) => {
  if (Date.parse(grant.validUntilUtc) <= Date.parse(grant.validFromUtc)) {
    ctx.addIssue({ code: "custom", path: ["validUntilUtc"], message: "Managed grant validity must be a positive interval." });
  }
});
export type RouteAdmissionManagedGrantPin = z.infer<typeof RouteAdmissionManagedGrantPinV1>;

/** Optional on legacy quote pins; new Work quotes must record the route source explicitly. */
export const WorkRouteSelectionPinV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("managed_auto") }),
  z.strictObject({
    kind: z.literal("byok_model"),
    credentialHandleId: CanonicalUuidV1,
    credentialEpoch: PositivePostgresBigintTextV1,
    bindingId: CanonicalUuidV1,
    requestedModelId: z.string().min(1).max(256)
      .refine((value) => !/[\u0000-\u0020\u007f]/u.test(value)),
  }),
]);
export type WorkRouteSelectionPin = z.infer<typeof WorkRouteSelectionPinV1>;

/** Immutable route-pool authority copied into an admitted quote. */
export const RouteAdmissionPinsBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  routingPolicyRevisionId: CanonicalUuidV1,
  catalogSnapshotId: CanonicalUuidV1,
  costModelRevisionId: CanonicalUuidV1,
  managedPoolDeploymentIds: z.array(CanonicalUuidV1).max(128)
    .refine((ids) => new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
  managedPoolGrantPins: z.array(RouteAdmissionManagedGrantPinV1).max(128)
    .refine((grants) => new Set(grants.map((grant) => grant.grantId)).size === grants.length
      && grants.every((grant, index) => index === 0 || grants[index - 1]!.grantId < grant.grantId)),
  workRouteSelection: WorkRouteSelectionPinV1.optional(),
  baseline: RouteAdmissionBaselinePinV1.nullable(),
}).superRefine((pins, ctx) => {
  const workByok = pins.mode === "work" && pins.workRouteSelection?.kind === "byok_model";
  const poolRequired = (pins.mode === "work" && !workByok) || pins.mode === "war_noitra";
  const baselineRequired = pins.mode === "war_soul" || pins.mode === "war_noitra" || workByok;
  const grantDeploymentIds = [...new Set(pins.managedPoolGrantPins.map((grant) => grant.deploymentRevisionId))].sort();
  if (poolRequired !== (pins.managedPoolDeploymentIds.length > 0)
    || poolRequired !== (pins.managedPoolGrantPins.length > 0)
    || grantDeploymentIds.length !== pins.managedPoolDeploymentIds.length
    || grantDeploymentIds.some((id, index) => pins.managedPoolDeploymentIds[index] !== id)) {
    ctx.addIssue({ code: "custom", path: ["managedPoolGrantPins"], message: "The admitted deployment pool must equal the deployment set covered by exact managed grant pins." });
  }
  if (pins.managedPoolGrantPins.some((grant) => grant.mode !== pins.mode)) {
    ctx.addIssue({ code: "custom", path: ["managedPoolGrantPins"], message: "Each pinned managed grant must authorize the admitted mode." });
  }
  if (pins.mode !== "work" && pins.workRouteSelection !== undefined) {
    ctx.addIssue({ code: "custom", path: ["workRouteSelection"], message: "Only Work quotes may select a Work route source." });
  }
  if (baselineRequired !== (pins.baseline !== null)) {
    ctx.addIssue({ code: "custom", path: ["baseline"], message: "A selected BYOK route requires its exact admitted baseline pins." });
  }
  if (pins.baseline && pins.managedPoolDeploymentIds.includes(pins.baseline.deploymentRevisionId)) {
    ctx.addIssue({ code: "custom", path: ["managedPoolDeploymentIds"], message: "The BYOK baseline cannot be smuggled into the separately authorized managed pool." });
  }
  if (workByok && pins.baseline && pins.workRouteSelection?.kind === "byok_model"
    && (pins.baseline.credentialHandleId !== pins.workRouteSelection.credentialHandleId
      || pins.baseline.credentialEpoch !== pins.workRouteSelection.credentialEpoch)) {
    ctx.addIssue({ code: "custom", path: ["baseline"], message: "A Work BYOK baseline must match its selected credential handle and epoch." });
  }
});

export const RouteAdmissionPinsV1 = z.strictObject({ ...RouteAdmissionPinsBodyV1.shape, digest: z.string().regex(/^[0-9a-f]{64}$/) });
export type RouteAdmissionPinsBody = z.infer<typeof RouteAdmissionPinsBodyV1>;
export type RouteAdmissionPins = z.infer<typeof RouteAdmissionPinsV1>;

/** Exact server-only database projection for a managed grant's current version. */
export const ManagedPoolGrantCurrentSourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: CanonicalUuidV1,
  capturedAtUtc: z.iso.datetime(),
  grant: RouteAdmissionManagedGrantPinV1,
  latestEpoch: PositivePostgresBigintTextV1,
  latestState: z.enum(["proposed", "active", "revoked", "expired"]),
  latestEventAction: z.enum(["issued", "revoked"]),
});
export type ManagedPoolGrantCurrentSource = z.infer<typeof ManagedPoolGrantCurrentSourceV1>;

/** Server-only BYOK quote evidence. It deliberately has no secret or secret-store reference. */
export const ByokRouteAuthoritySourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: CanonicalUuidV1,
  ownerId: CanonicalUuidV1,
  bindingId: CanonicalUuidV1,
  capturedAtUtc: z.iso.datetime(),
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  providerId: CanonicalUuidV1,
  modelIdentityId: CanonicalUuidV1,
  requestedModelId: z.string().min(1).max(512),
  credentialHandle: z.strictObject({
    id: CanonicalUuidV1,
    providerKey: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
    epoch: PositivePostgresBigintTextV1,
    state: z.literal("active"),
    capturedAtUtc: z.iso.datetime(),
  }),
  routeBinding: z.strictObject({
    deploymentRevisionId: CanonicalUuidV1,
    endpointConfigId: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
    upstreamRouteId: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/).nullable(),
    revisionProofDigest: Digest,
    effectiveRegionScope: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
    payerRef: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
    tariffRevisionId: CanonicalUuidV1,
    credentialHandleId: CanonicalUuidV1,
    credentialEpoch: PositivePostgresBigintTextV1,
    configDigest: Digest,
    policyRevisionId: CanonicalUuidV1,
    dataPolicyDigest: Digest,
  }),
  entitlement: z.strictObject({
    id: CanonicalUuidV1,
    workspaceId: CanonicalUuidV1,
    ownerId: CanonicalUuidV1,
    credentialHandleId: CanonicalUuidV1,
    credentialEpoch: PositivePostgresBigintTextV1,
    deploymentRevisionId: CanonicalUuidV1,
    operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
    policyRevisionId: CanonicalUuidV1,
    result: z.literal("verified"),
    observedAtUtc: z.iso.datetime(),
    validUntilUtc: z.iso.datetime(),
    evidenceDigest: Digest,
  }),
}).superRefine((source, ctx) => {
  const binding = source.routeBinding;
  const entitlement = source.entitlement;
  const capturedAt = Date.parse(source.capturedAtUtc);
  if (!Number.isFinite(capturedAt)
    || source.entitlement.workspaceId !== source.workspaceId
    || source.entitlement.ownerId !== source.ownerId
    || source.entitlement.credentialHandleId !== source.credentialHandle.id
    || source.credentialHandle.capturedAtUtc !== source.capturedAtUtc
    || binding.credentialHandleId !== source.credentialHandle.id
    || binding.credentialEpoch !== source.credentialHandle.epoch
    || entitlement.credentialEpoch !== binding.credentialEpoch
    || entitlement.deploymentRevisionId !== binding.deploymentRevisionId
    || entitlement.operation !== source.operation
    || entitlement.policyRevisionId !== binding.policyRevisionId
    || Date.parse(entitlement.observedAtUtc) > capturedAt || Date.parse(entitlement.validUntilUtc) <= capturedAt) {
    ctx.addIssue({ code: "custom", message: "BYOK route, active handle epoch and positive operation entitlement must agree at the authority capture time." });
  }
});
export type ByokRouteAuthoritySource = z.infer<typeof ByokRouteAuthoritySourceV1>;

const RouteQuoteAuthorityProfileV1 = z.strictObject({
  policyRevisionId: CanonicalUuidV1,
  policyRevision: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  dataPolicyDigest: Digest,
  catalogSnapshotId: CanonicalUuidV1,
  catalogDigest: Digest,
  catalogPublishedAtUtc: z.iso.datetime(),
  catalogExpiresAtUtc: z.iso.datetime(),
  routePolicy: z.record(z.string(), z.unknown()),
  routePolicyDigest: Digest,
  canonicalRoutePolicyBase64: z.string().min(1).max(131_072),
  costModelRevisionId: CanonicalUuidV1,
  costModelRevision: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  costModelDigest: Digest,
  costModel: z.record(z.string(), z.unknown()),
  canonicalCostModelBase64: z.string().min(1).max(131_072),
});

/** Source response of the server-only quote authority reader. */
export const RouteQuoteAuthoritySourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: CanonicalUuidV1,
  ownerId: CanonicalUuidV1,
  capturedAt: z.iso.datetime(),
  routePins: RouteAdmissionPinsBodyV1,
  byokSources: z.array(ByokRouteAuthoritySourceV1).max(1),
  grantSources: z.array(ManagedPoolGrantCurrentSourceV1).max(128)
    .refine((sources) => sources.every((source, index) => index === 0 || sources[index - 1]!.grant.grantId < source.grant.grantId)),
  routeProfile: RouteQuoteAuthorityProfileV1,
}).superRefine((source, ctx) => {
  const workByok = source.routePins.mode === "work" && source.routePins.workRouteSelection?.kind === "byok_model";
  const byokRequired = source.routePins.mode === "war_soul" || source.routePins.mode === "war_noitra" || workByok;
  if (byokRequired !== (source.byokSources.length === 1)) {
    ctx.addIssue({ code: "custom", path: ["byokSources"], message: "A BYOK route choice requires exactly one current BYOK route and entitlement source." });
  }
  if (source.routePins.routingPolicyRevisionId !== source.routeProfile.policyRevisionId
    || source.routePins.catalogSnapshotId !== source.routeProfile.catalogSnapshotId
    || source.routePins.costModelRevisionId !== source.routeProfile.costModelRevisionId
    || source.routeProfile.routePolicy.revision !== source.routeProfile.policyRevision
    || source.routeProfile.costModel.revision !== source.routeProfile.costModelRevision
    || source.routeProfile.costModel.catalogSnapshotId !== source.routeProfile.catalogSnapshotId
    || (source.routePins.baseline !== null && (source.routePins.baseline.policyRevisionId !== source.routeProfile.policyRevisionId
      || source.routePins.baseline.dataPolicyDigest !== source.routeProfile.dataPolicyDigest))) {
    ctx.addIssue({ code: "custom", path: ["routeProfile"], message: "The quote authority profile does not match its exact pins." });
  }
  const capturedAt = Date.parse(source.capturedAt);
  if (source.routePins.managedPoolGrantPins.some((grant) => grant.policyRevisionId !== source.routeProfile.policyRevisionId
    || capturedAt < Date.parse(grant.validFromUtc) || capturedAt >= Date.parse(grant.validUntilUtc))) {
    ctx.addIssue({ code: "custom", path: ["routePins", "managedPoolGrantPins"], message: "Every admitted grant must match the pinned policy and be active at the source capture time." });
  }
  if (source.grantSources.length !== source.routePins.managedPoolGrantPins.length
    || source.grantSources.some((grantSource, index) => {
      const pin = source.routePins.managedPoolGrantPins[index];
      return grantSource.workspaceId !== source.workspaceId
        || grantSource.capturedAtUtc !== source.capturedAt
        || grantSource.latestEpoch !== grantSource.grant.grantEpoch
        || grantSource.latestState !== "active" || grantSource.latestEventAction !== "issued"
        || !pin || JSON.stringify(grantSource.grant) !== JSON.stringify(pin);
    })) {
    ctx.addIssue({ code: "custom", path: ["grantSources"], message: "Every quote pool pin must match one current, audited workspace grant source." });
  }
  const baseline = source.routePins.baseline;
  const byok = source.byokSources[0];
  const workSelection = source.routePins.mode === "work" && source.routePins.workRouteSelection?.kind === "byok_model"
    ? source.routePins.workRouteSelection : null;
  if (Boolean(baseline) !== Boolean(byok) || (baseline && byok && (
    byok.workspaceId !== source.workspaceId
    || byok.ownerId !== source.ownerId
    || byok.capturedAtUtc !== source.capturedAt
    || byok.routeBinding.deploymentRevisionId !== baseline.deploymentRevisionId
    || byok.routeBinding.endpointConfigId !== baseline.endpointConfigId
    || byok.routeBinding.upstreamRouteId !== baseline.upstreamRouteId
    || byok.routeBinding.revisionProofDigest !== baseline.revisionProofDigest
    || byok.routeBinding.effectiveRegionScope !== baseline.effectiveRegionScope
    || byok.routeBinding.payerRef !== baseline.payerRef
    || byok.routeBinding.tariffRevisionId !== baseline.tariffRevisionId
    || byok.routeBinding.credentialHandleId !== baseline.credentialHandleId
    || byok.routeBinding.credentialEpoch !== baseline.credentialEpoch
    || byok.routeBinding.configDigest !== baseline.configDigest
    || byok.routeBinding.policyRevisionId !== baseline.policyRevisionId
    || byok.routeBinding.dataPolicyDigest !== baseline.dataPolicyDigest
    || byok.entitlement.id !== baseline.credentialEntitlementId
    || byok.entitlement.evidenceDigest !== baseline.entitlementEvidenceDigest
  )) || (workSelection && byok && (
    byok.bindingId !== workSelection.bindingId
    || byok.requestedModelId !== workSelection.requestedModelId
    || byok.credentialHandle.id !== workSelection.credentialHandleId
    || byok.credentialHandle.epoch !== workSelection.credentialEpoch
  ))) {
    ctx.addIssue({ code: "custom", path: ["byokSources"], message: "The BYOK baseline pin must exactly match the captured route, handle epoch, policy and entitlement evidence." });
  }
});
export type RouteQuoteAuthoritySource = z.infer<typeof RouteQuoteAuthoritySourceV1>;

export const RoutingJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  routingJobId: z.uuid(),
  planOutboxId: z.uuid(),
  planDecisionId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  leaseFence: PositivePostgresBigintTextV1,
  attempt: z.number().int().min(1).max(2),
});
export type RoutingJobClaim = z.infer<typeof RoutingJobClaimV1>;

/** A plan-free routing lease for a live Work or War Soul raw BYOK baseline. */
export const WorkByokBaselineRoutingJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  routeKind: z.enum(["work_byok_baseline", "war_soul_byok_baseline"]),
  workspaceId: z.uuid(),
  routingJobId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  leaseFence: PositivePostgresBigintTextV1,
  attempt: z.number().int().min(1).max(2),
});
export type WorkByokBaselineRoutingJobClaim = z.infer<typeof WorkByokBaselineRoutingJobClaimV1>;

export const RoutingJobReadStateV1 = z.strictObject({
  routingJobId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  fence: PositivePostgresBigintTextV1,
  attempt: z.number().int().min(1).max(2),
  leaseUntil: z.iso.datetime(),
});
export type RoutingJobReadState = z.infer<typeof RoutingJobReadStateV1>;

export const RouteBoundResourceV1 = z.strictObject({
  allocationId: z.uuid(), accountRef: Id, resource: Resource, windowRef: Id, upper: PositiveUint,
  evidenceIds: z.array(Id).min(1).max(16).refine((ids) => new Set(ids).size === ids.length),
  nodeAllocations: z.array(z.strictObject({ nodeId: Id, upper: PositiveUint })).min(1).max(16),
}).superRefine((line, ctx) => {
  const nodeIds = line.nodeAllocations.map((allocation) => allocation.nodeId);
  if (new Set(nodeIds).size !== nodeIds.length) {
    ctx.addIssue({ code: "custom", message: "A resource line can allocate to a node only once." });
  }
  if (line.evidenceIds.some((evidenceId, index) => index > 0 && line.evidenceIds[index - 1]! >= evidenceId)) {
    ctx.addIssue({ code: "custom", message: "Resource evidence IDs must use canonical order." });
  }
  if (nodeIds.some((nodeId, index) => index > 0 && nodeIds[index - 1]! >= nodeId)) {
    ctx.addIssue({ code: "custom", message: "Node allocations must use canonical node-ID order." });
  }
  if (line.nodeAllocations.reduce((sum, allocation) => sum + BigInt(allocation.upper), 0n) !== BigInt(line.upper)) {
    ctx.addIssue({ code: "custom", message: "Positive per-node resource ceilings must sum exactly to the resource-line ceiling." });
  }
});

export const RouteNodeBindingV1 = z.strictObject({
  nodeId: Id,
  executionKind: z.enum(["model", "local"]),
  dataPolicyDigest: Digest,
  dataClassificationDigest: Digest.optional(),
  requiredDataClasses: DataClassIdsV1.optional(),
  allowedDataClasses: DataClassIdsV1,
  routeOptionId: Id,
  adapterRevision: Id,
  routeRevision: Id,
  deploymentRevisionId: Id.optional(),
  capabilityRevisionId: Id.optional(),
  tariffRevisionId: Id.optional(),
  routeControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  credentialSourceKind: CredentialSourceKindV1.optional(),
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/).optional(),
  grantRef: Id.optional(),
  credentialEpoch: PositivePostgresBigintTextV1.optional(),
  localAdapterProofRef: Id.optional(),
  localControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  inputUpper: Uint.optional(),
  outputUpper: Uint.optional(),
  attemptMax: z.number().int().min(1).max(100),
  deadlineUtc: z.iso.datetime(),
  requiredGateIds: z.array(Id).max(32).refine((ids) => new Set(ids).size === ids.length),
}).superRefine((node, ctx) => {
  if (node.requiredDataClasses?.some((classId) => !node.allowedDataClasses.includes(classId))) {
    ctx.addIssue({ code: "custom", path: ["allowedDataClasses"], message: "A route node must authorize every classified input data class." });
  }
  if (node.executionKind === "model" && (!node.deploymentRevisionId || !node.capabilityRevisionId || !node.tariffRevisionId
    || node.routeControlEpoch === undefined || node.localControlEpoch !== undefined || !node.credentialSourceKind || !node.grantRef || node.credentialEpoch === undefined
    || node.inputUpper === undefined || node.outputUpper === undefined || node.localAdapterProofRef || !node.operation
    || !node.dataClassificationDigest || !node.requiredDataClasses)) {
    ctx.addIssue({ code: "custom", message: "Model bindings require exact deployment, capability, tariff, route-control, operation, credential and token-bound pins." });
  }
  if ((node.dataClassificationDigest === undefined) !== (node.requiredDataClasses === undefined)) {
    ctx.addIssue({ code: "custom", message: "Per-node classification digest and class set must be pinned together." });
  }
  if (node.executionKind === "model" && node.attemptMax > EXECUTION_MAX_ATTEMPTS_V1) {
    ctx.addIssue({ code: "custom", path: ["attemptMax"], message: `Model bindings cannot exceed the ${EXECUTION_MAX_ATTEMPTS_V1}-attempt execution contract.` });
  }
  if (node.executionKind === "local" && (node.deploymentRevisionId || node.capabilityRevisionId || node.tariffRevisionId
    || node.routeControlEpoch !== undefined || node.credentialSourceKind !== undefined || node.grantRef || node.credentialEpoch !== undefined || !node.localAdapterProofRef
    || node.localControlEpoch === undefined)) {
    ctx.addIssue({ code: "custom", message: "Local bindings require a qualified local adapter proof and cannot claim a provider route." });
  }
});

const RouteTokenBoundEvidenceShapeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  planDigest: Digest,
  nodeId: Id,
  routeRevision: Id,
  adapterRevision: Id,
  deploymentRevisionId: z.uuid(),
  method: z.enum(["exact_tokenizer", "certified_upper_bound"]),
  counterRevision: Id,
  inputTokenUpper: z.number().int().min(0).max(2_147_483_647),
  outputTokenUpper: z.number().int().min(0).max(2_147_483_647),
  contextTokenLimit: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  observedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  evidenceObservationIds: z.array(z.uuid()).min(1).max(256).refine((ids) => new Set(ids).size === ids.length
    && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
}).superRefine((value, ctx) => {
  if (Date.parse(value.observedAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", path: ["validUntilUtc"], message: "Token-bound evidence must have a positive validity interval." });
  }
  if (value.inputTokenUpper + value.outputTokenUpper > value.contextTokenLimit || value.outputTokenUpper > value.maxOutputTokens) {
    ctx.addIssue({ code: "custom", path: ["inputTokenUpper"], message: "Token ceilings must fit the pinned context and output limits." });
  }
});
export const RouteTokenBoundEvidenceBodyV1 = RouteTokenBoundEvidenceShapeV1;
export const RouteTokenBoundEvidenceV1 = z.strictObject({ ...RouteTokenBoundEvidenceShapeV1.shape, digest: Digest }).superRefine((value, ctx) => {
  if (Date.parse(value.observedAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", path: ["validUntilUtc"], message: "Token-bound evidence must have a positive validity interval." });
  }
  if (value.inputTokenUpper + value.outputTokenUpper > value.contextTokenLimit || value.outputTokenUpper > value.maxOutputTokens) {
    ctx.addIssue({ code: "custom", path: ["inputTokenUpper"], message: "Token ceilings must fit the pinned context and output limits." });
  }
});
export type RouteTokenBoundEvidence = z.infer<typeof RouteTokenBoundEvidenceV1>;

const RouteCostComponentV1 = z.strictObject({
  canonicalCategory: Id,
  usageUnit: z.enum(["input_token", "output_token", "cached_input_token", "reasoning_token", "image", "audio_second", "request", "tool_call", "compute_second"]),
  sku: Id.nullable(),
  scope: Id,
  treatment: z.enum(["independently_charged", "included_in"]),
  includedInCategory: Id.nullable(),
  unitsPerDispatchUpper: Uint,
  upperMicrosPerDispatch: Uint,
  upperMicrosAcrossAllDispatches: Uint,
  evidenceObservationIds: z.array(z.uuid()).min(1).max(256).refine((ids) => new Set(ids).size === ids.length
    && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
}).superRefine((component, ctx) => {
  if (component.treatment === "independently_charged"
    ? component.sku === null || component.includedInCategory !== null
    : component.sku !== null || component.includedInCategory === null
      || component.upperMicrosPerDispatch !== "0" || component.upperMicrosAcrossAllDispatches !== "0") {
    ctx.addIssue({ code: "custom", message: "Route cost component treatment and charged amount disagree." });
  }
});

export const RouteCostEnvelopeBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.literal("conservative_cost_bound"),
  planDigest: Digest,
  nodeId: Id,
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  deploymentRevisionId: z.uuid(),
  capabilityRevisionId: z.uuid(),
  currentControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  scopedGrantId: z.uuid(),
  routeRevision: Id,
  adapterRevision: Id,
  routeBindingDigest: Digest,
  evaluatedAtUtc: z.iso.datetime(),
  dispatchMustFinishByUtc: z.iso.datetime(),
  tariffRevisionId: z.uuid(),
  tariffDigest: Digest,
  billingRouteDigest: Digest,
  chargeRulesDigest: Digest,
  catalogSnapshotId: z.uuid(),
  costModelRevision: Id,
  costModelDigest: Digest,
  tokenEvidenceDigest: Digest,
  usageBoundsDigest: Digest,
  attemptMax: z.number().int().min(1).max(100),
  dispatchesPerAttempt: z.number().int().min(1).max(100),
  maximumChargedDispatches: z.number().int().min(1).max(10_000),
  currency: z.literal("USD"),
  upperBoundUsdMicros: Uint,
  components: z.array(RouteCostComponentV1).min(1).max(64),
}).superRefine((envelope, ctx) => {
  const expectedLane = envelope.mode === "war_soul" ? "soul" : "noitra";
  if (envelope.lane !== expectedLane) {
    ctx.addIssue({ code: "custom", path: ["lane"], message: "Route cost envelope mode and lane disagree." });
  }
  if (Date.parse(envelope.dispatchMustFinishByUtc) < Date.parse(envelope.evaluatedAtUtc)
    || envelope.maximumChargedDispatches !== envelope.attemptMax * envelope.dispatchesPerAttempt) {
    ctx.addIssue({ code: "custom", path: ["maximumChargedDispatches"], message: "Route cost envelope deadline or dispatch total is invalid." });
  }
  const keys = envelope.components.map((component) => `${component.canonicalCategory}\u0000${component.scope}\u0000${component.usageUnit}`);
  if (new Set(keys).size !== keys.length || keys.some((key, index) => index > 0 && keys[index - 1]! >= key)) {
    ctx.addIssue({ code: "custom", path: ["components"], message: "Route cost components must be unique and canonically ordered." });
  }
  let total = 0n;
  for (const [index, component] of envelope.components.entries()) {
    if (BigInt(component.upperMicrosPerDispatch) * BigInt(envelope.maximumChargedDispatches)
      !== BigInt(component.upperMicrosAcrossAllDispatches)) {
      ctx.addIssue({ code: "custom", path: ["components", index, "upperMicrosAcrossAllDispatches"], message: "Route component does not cover all possible dispatches." });
    }
    if (component.treatment === "independently_charged") total += BigInt(component.upperMicrosAcrossAllDispatches);
    else {
      const parent = envelope.components.find((candidate) => candidate.canonicalCategory === component.includedInCategory
        && candidate.scope === component.scope && candidate.usageUnit === component.usageUnit
        && candidate.treatment === "independently_charged");
      if (!parent || BigInt(component.unitsPerDispatchUpper) > BigInt(parent.unitsPerDispatchUpper)) {
        ctx.addIssue({ code: "custom", path: ["components", index, "includedInCategory"], message: "Included route cost must fit its independently charged parent." });
      }
    }
  }
  if (total !== BigInt(envelope.upperBoundUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["upperBoundUsdMicros"], message: "Route cost total must equal its independently charged components." });
  }
});

export const RouteCostEnvelopeV1 = z.strictObject({ ...RouteCostEnvelopeBodyV1.shape, digest: Digest });
export type RouteCostEnvelope = z.infer<typeof RouteCostEnvelopeV1>;

export const RouteBindingBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["raw", "soul", "noitra"]),
  intakeDigest: Digest,
  dataPolicyDigest: Digest,
  dataClassificationDigest: Digest,
  requiredDataClasses: DataClassIdsV1,
  planDigest: Digest.optional(),
  baselineContractDigest: Digest.optional(),
  catalogDigest: Digest,
  routeDecisionDigest: Digest,
  policyRevision: Id,
  costModelRevision: Id,
  /** Sorted digests of the selected nodes' sealed quality qualification/proof objects. */
  qualityEvidenceRefs: z.array(Digest).max(16).refine((ids) => new Set(ids).size === ids.length
    && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
  selectionBasis: z.enum(["expected", "upper_bound", "pinned_baseline"]),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  allocationSetDigest: Digest,
  tokensAndCharges: z.array(RouteBoundResourceV1).max(256),
  nodes: z.array(RouteNodeBindingV1).max(16),
  predecessorBindingDigest: Digest.optional(),
}).superRefine((binding, ctx) => {
  const raw = binding.lane === "raw";
  if ((binding.mode === "work" && binding.lane !== "noitra" && binding.lane !== "raw")
    || (binding.mode === "war_soul" && binding.lane !== "raw" && binding.lane !== "soul")
    || (binding.mode === "war_noitra" && binding.lane !== "raw" && binding.lane !== "noitra")) {
    ctx.addIssue({ code: "custom", message: "The binding lane does not belong to this mode." });
  }
  if (raw !== (binding.baselineContractDigest !== undefined) || raw === (binding.planDigest !== undefined)
    || (raw && binding.selectionBasis !== "pinned_baseline") || (!raw && binding.selectionBasis === "pinned_baseline")) {
    ctx.addIssue({ code: "custom", message: "Raw baseline and amplified plan bindings must be mutually exclusive and use the correct selection basis." });
  }
  if (new Set(binding.nodes.map((node) => node.nodeId)).size !== binding.nodes.length) {
    ctx.addIssue({ code: "custom", message: "Bound node identifiers must be unique." });
  }
  if (binding.nodes.some((node) => node.dataPolicyDigest !== binding.dataPolicyDigest
    || node.requiredDataClasses?.some((classId) => !binding.requiredDataClasses.includes(classId)))) {
    ctx.addIssue({ code: "custom", path: ["nodes"], message: "Every node must bind the exact data policy and a subset of the route-level classification summary." });
  }
  const keys = binding.tokensAndCharges.map((item) => `${item.accountRef}\u0000${item.resource}\u0000${item.windowRef}`);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "Resource allocation lines must be unique by account, resource and window." });
  const sorted = [...keys].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (keys.some((key, index) => key !== sorted[index])) ctx.addIssue({ code: "custom", message: "Resource allocation lines must use canonical ordering." });
  const allocationIds = binding.tokensAndCharges.map((item) => item.allocationId);
  if (new Set(allocationIds).size !== allocationIds.length) ctx.addIssue({ code: "custom", message: "Resource allocation IDs must be unique." });
  const nodeIds = new Set(binding.nodes.map((node) => node.nodeId));
  const referencedNodes = new Set(binding.tokensAndCharges.flatMap((line) => line.nodeAllocations.map((allocation) => allocation.nodeId)));
  if (binding.tokensAndCharges.some((line) => line.nodeAllocations.some((allocation) => !nodeIds.has(allocation.nodeId)))
    || binding.nodes.some((node) => !referencedNodes.has(node.nodeId))) {
    ctx.addIssue({ code: "custom", message: "Every allocation must target a bound node and every bound node must have a resource ceiling." });
  }
});

export const RouteBindingV1 = z.strictObject({ ...RouteBindingBodyV1.shape, digest: Digest });
export type RouteBoundResource = z.infer<typeof RouteBoundResourceV1>;
export type RouteNodeBinding = z.infer<typeof RouteNodeBindingV1>;
export type RouteBindingBody = z.infer<typeof RouteBindingBodyV1>;
export type RouteBinding = z.infer<typeof RouteBindingV1>;
