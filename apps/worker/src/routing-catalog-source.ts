import type { Pool } from "pg";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ByokAllowedDataClassesV1,
  CapabilityRevisionV1,
  CredentialEntitlementV1,
  DeploymentRevisionBodyV1,
  DeploymentRevisionV1,
  EffectiveRouteBindingV1,
  ManagedPoolGrantCurrentSourceV1,
  RegistryEndpointConfigV1,
  RoutingJobClaimV1,
  TariffChargeRulesV1,
  TariffRevisionV1,
} from "@noitra/contracts/v1";
import { RouteQualificationV1 } from "@noitra/planning";
import { z } from "zod";
import type { VerifiedRoutingContextV1 } from "./routing-input.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const PositivePgBigint = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);

const RouteHealthSourceV1 = z.strictObject({
  deploymentRevisionId: z.uuid(),
  state: z.enum(["healthy", "degraded", "unavailable", "unknown"]),
  reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  observedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
});

const RouteControlSourceV1 = z.strictObject({
  deploymentRevisionId: z.uuid(),
  enabled: z.boolean(),
  epoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});

const PartitionSourceV1 = z.strictObject({
  providerId: z.uuid(),
  partitionId: z.uuid(),
  partitionDigest: Digest,
  selectionState: z.enum(["eligible", "candidate", "excluded"]),
  exclusionCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
});

const ByokCredentialPermissionSourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  credentialHandleId: z.uuid(),
  credentialEpoch: PositivePgBigint,
  allowedDataClasses: ByokAllowedDataClassesV1,
});

const CatalogSnapshotSourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.uuid(),
  snapshotDigest: Digest,
  publishedAtUtc: z.iso.datetime(),
  expiresAtUtc: z.iso.datetime(),
  providerPartitions: z.array(z.strictObject({
    providerId: z.uuid(),
    partitionId: z.uuid(),
    partitionDigest: Digest,
    sourceScopeDigest: Digest,
  })).max(128),
  policyRevisionId: z.uuid(),
  publicationSequence: z.string().regex(/^(0|[1-9][0-9]{0,23})$/),
});

const CatalogRouteSourceV1 = z.strictObject({
  deployment: DeploymentRevisionV1,
  endpointConfig: RegistryEndpointConfigV1,
  capabilityRevision: CapabilityRevisionV1,
  tariffRevision: TariffRevisionV1,
  chargeRules: TariffChargeRulesV1,
  control: RouteControlSourceV1,
  health: RouteHealthSourceV1.nullable(),
  partition: PartitionSourceV1,
  managedGrants: z.array(ManagedPoolGrantCurrentSourceV1).max(128),
  byokBindings: z.array(EffectiveRouteBindingV1).max(128),
  byokEntitlements: z.array(CredentialEntitlementV1).max(128),
  byokCredentialPermissions: z.array(ByokCredentialPermissionSourceV1).max(1),
  qualifications: z.array(RouteQualificationV1).max(256),
});

const RoutingCatalogSourceResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  routingJobId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  fence: PositivePgBigint,
  leaseUntilUtc: z.iso.datetime(),
  candidateId: z.uuid(),
  candidateDigest: Digest,
  capturedAtUtc: z.iso.datetime(),
  catalogSnapshot: CatalogSnapshotSourceV1,
  routes: z.array(CatalogRouteSourceV1).max(1024),
});

export type VerifiedRoutingCatalogSourceV1 = z.infer<typeof RoutingCatalogSourceResponseV1>;
export type VerifiedByokCredentialRoutePermissionV1 = {
  bindingId: string;
  credentialHandleId: string;
  credentialEpoch: string;
  allowedDataClasses: string[];
};

/**
 * Read only source records for the exact quote-pinned snapshot and selected plan
 * candidate under a current routing lease. This deliberately does not transform
 * records into RouteOption values; route eligibility and cost derivation must
 * validate every source, fit, grant, qualification, and token bound first.
 */
export async function readRoutingCatalogSourcesV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  routing: VerifiedRoutingContextV1;
  candidateId: string;
}): Promise<VerifiedRoutingCatalogSourceV1> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !z.uuid().safeParse(input.candidateId).success) {
    throw new Error("ROUTING_CATALOG_SOURCE_REQUEST_INVALID");
  }
  const candidate = input.routing.candidates.find((item) => item.candidateId === input.candidateId);
  if (!candidate || input.routing.job.routingJobId !== claim.data.routingJobId
    || input.routing.job.runId !== claim.data.runId || input.routing.job.laneId !== claim.data.laneId
    || input.routing.job.stageGeneration !== claim.data.stageGeneration
    || input.routing.job.fence !== claim.data.leaseFence
    || input.routing.quoteAuthority.workspaceId !== claim.data.workspaceId) {
    throw new Error("ROUTING_CATALOG_SOURCE_SCOPE_INVALID");
  }

  const result = await input.pool.query<{ sources: unknown }>(
    "select private.read_routing_catalog_sources($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as sources",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence, candidate.candidateId],
  );
  const rawSources = result.rows[0]?.sources;
  if (rawSources === null || typeof rawSources !== "object" || Array.isArray(rawSources)
    || !Array.isArray((rawSources as Record<string, unknown>).routes)) {
    throw new Error("ROUTING_CATALOG_SOURCE_RESPONSE_INVALID");
  }
  const rawRoutes = (rawSources as Record<string, unknown>).routes as unknown[];
  const deploymentSealedRoutes = rawRoutes.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const route = value as Record<string, unknown>;
    const deployment = DeploymentRevisionBodyV1.safeParse(route.deployment);
    if (!deployment.success) return value;
    return { ...route, deployment: { ...deployment.data, digest: digestJson(deployment.data) } };
  });
  const parsed = RoutingCatalogSourceResponseV1.safeParse({
    ...(rawSources as Record<string, unknown>),
    routes: deploymentSealedRoutes,
  });
  if (!parsed.success) throw new Error("ROUTING_CATALOG_SOURCE_RESPONSE_INVALID");

  const source = parsed.data;
  const profile = input.routing.routeProfile;
  if (source.workerId !== input.workerId || source.workspaceId !== claim.data.workspaceId
    || source.runId !== claim.data.runId || source.laneId !== claim.data.laneId
    || source.routingJobId !== claim.data.routingJobId || source.stageGeneration !== claim.data.stageGeneration
    || source.fence !== claim.data.leaseFence || source.candidateId !== candidate.candidateId
    || source.candidateDigest !== candidate.digest
    || source.catalogSnapshot.id !== profile.catalogSnapshotId
    || source.catalogSnapshot.snapshotDigest !== profile.catalogDigest
    || source.catalogSnapshot.policyRevisionId !== profile.policyRevisionId
    || Date.parse(source.leaseUntilUtc) <= Date.now()
    || Date.parse(source.capturedAtUtc) >= Date.parse(source.leaseUntilUtc)
    || Date.parse(source.catalogSnapshot.publishedAtUtc) > Date.parse(source.capturedAtUtc)
    || Date.parse(source.catalogSnapshot.expiresAtUtc) <= Date.parse(source.capturedAtUtc)
    || Date.parse(source.catalogSnapshot.expiresAtUtc) !== Date.parse(profile.catalogExpiresAtUtc)
    || Date.parse(source.catalogSnapshot.publishedAtUtc) !== Date.parse(profile.catalogPublishedAtUtc)) {
    throw new Error("ROUTING_CATALOG_SOURCE_PIN_MISMATCH");
  }

  const providerIds = source.catalogSnapshot.providerPartitions.map((item) => item.providerId);
  if (new Set(providerIds).size !== providerIds.length
    || source.routes.some((route) => {
      const { digest, ...body } = route.deployment;
      const endpointBody = { ...route.endpointConfig };
      const { configDigest, ...endpointDigestBody } = endpointBody;
      const { digest: capabilityDigest, ...capabilityBody } = route.capabilityRevision;
      const { digest: tariffDigest, ...tariffBody } = route.tariffRevision;
      const { digest: chargeRulesDigest, ...chargeRulesBody } = route.chargeRules;
      const partition = source.catalogSnapshot.providerPartitions.find((item) => item.providerId === route.partition.providerId);
      const qualificationsInvalid = route.qualifications.some((qualification) => {
        const { digest: qualificationDigest, ...qualificationBody } = qualification;
        return digestJson(qualificationBody) !== qualificationDigest
          || qualification.deploymentRevision !== route.deployment.id;
      });
      return digestJson(body) !== digest
        || route.deployment.providerId !== route.endpointConfig.providerId
        || route.deployment.endpointConfigId !== route.endpointConfig.configKey
        || route.deployment.surfaceId !== route.endpointConfig.surfaceId
        || route.deployment.capabilityRevisionId !== route.capabilityRevision.id
        || route.deployment.policyRevisionId !== profile.policyRevisionId
        || route.capabilityRevision.deploymentRevisionId !== route.deployment.id
        || route.capabilityRevision.policyRevisionId !== route.deployment.policyRevisionId
        || route.deployment.id !== route.tariffRevision.deploymentRevisionId
        || route.tariffRevision.chargeRulesDigest !== route.chargeRules.digest
        || route.tariffRevision.regionScope !== route.deployment.effectiveRegionScope
        || route.tariffRevision.id !== route.chargeRules.tariffId
        || route.control.deploymentRevisionId !== route.deployment.id
        || route.partition.providerId !== route.deployment.providerId
        || route.partition.partitionDigest !== partition?.partitionDigest
        || route.managedGrants.some((grant) => grant.workspaceId !== claim.data.workspaceId
          || grant.grant.deploymentRevisionId !== route.deployment.id
          || grant.latestEpoch !== grant.grant.grantEpoch
          || grant.latestState !== "active" || grant.latestEventAction !== "issued")
        || route.byokBindings.some((binding) => binding.deploymentRevisionId !== route.deployment.id)
        || route.byokEntitlements.some((entitlement) => entitlement.deploymentRevisionId !== route.deployment.id)
        || route.byokCredentialPermissions.some((permission) => !route.byokBindings.some((binding) =>
          binding.credentialHandleId === permission.credentialHandleId
          && binding.credentialEpoch === permission.credentialEpoch))
        || route.byokBindings.some((binding) => route.byokCredentialPermissions.filter((permission) =>
          permission.credentialHandleId === binding.credentialHandleId
          && permission.credentialEpoch === binding.credentialEpoch).length !== 1)
        || (route.health !== null && route.health.deploymentRevisionId !== route.deployment.id)
        || qualificationsInvalid
        || digestJson(endpointDigestBody) !== configDigest
        || digestJson(capabilityBody) !== capabilityDigest
        || digestJson(tariffBody) !== tariffDigest
        || digestJson(chargeRulesBody) !== chargeRulesDigest;
    })) {
    throw new Error("ROUTING_CATALOG_SOURCE_INTEGRITY_FAILED");
  }
  const quoteGrantSources = input.routing.quoteAuthority.authoritySource.grantSources;
  if (source.routes.some((route) => route.managedGrants.some((grant) => {
    const pinned = quoteGrantSources.find((candidate) => candidate.grant.grantId === grant.grant.grantId);
    return !pinned || pinned.workspaceId !== grant.workspaceId
      || canonicalJson(pinned.grant) !== canonicalJson(grant.grant);
  }))) {
    throw new Error("ROUTING_CATALOG_GRANT_PIN_MISMATCH");
  }
  return source;
}

/** Join only matching binding, handle, and epoch records from the verified source snapshot. */
export function projectVerifiedByokCredentialRoutePermissionsV1(
  source: VerifiedRoutingCatalogSourceV1,
): VerifiedByokCredentialRoutePermissionV1[] {
  const permissions: VerifiedByokCredentialRoutePermissionV1[] = [];
  for (const route of source.routes) {
    for (const binding of route.byokBindings) {
      if (binding.credentialHandleId === null || binding.credentialEpoch === "0") {
        throw new Error("ROUTING_BYOK_PERMISSION_BINDING_INVALID");
      }
      const matches = route.byokCredentialPermissions.filter((permission) =>
        permission.credentialHandleId === binding.credentialHandleId
        && permission.credentialEpoch === binding.credentialEpoch);
      if (matches.length !== 1) throw new Error("ROUTING_BYOK_PERMISSION_SOURCE_MISMATCH");
      permissions.push({
        bindingId: binding.id,
        credentialHandleId: binding.credentialHandleId,
        credentialEpoch: binding.credentialEpoch,
        allowedDataClasses: matches[0]!.allowedDataClasses,
      });
    }
  }
  permissions.sort((left, right) => left.bindingId < right.bindingId ? -1 : left.bindingId > right.bindingId ? 1 : 0);
  if (new Set(permissions.map((permission) => permission.bindingId)).size !== permissions.length) {
    throw new Error("ROUTING_BYOK_PERMISSION_BINDING_DUPLICATE");
  }
  return permissions;
}
