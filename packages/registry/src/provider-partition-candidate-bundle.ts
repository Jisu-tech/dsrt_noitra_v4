import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  CapabilityRevisionV1,
  DeploymentRevisionV1,
  ProviderModelIdentityV1,
  RegistryEndpointConfigV1,
  RegistryObservationV1,
  RegistryModelIdentityReviewPageV1,
  RegistryModelIdentityReviewReceiptV1,
  RegistryOpenRouterRouteFactsPageV1,
  RegistryOpenRouterRouteFactsReviewReceiptV1,
  TariffChargeRulesV1,
  TariffRevisionV1,
} from "@noitra/contracts/v1";
import { z } from "zod";
import { RegistryModelInventoryCandidateV1 } from "./source-model-inventory.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/u);

const ProviderPartitionCandidateBundleInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerId: z.uuid(),
  providerKey: z.string().min(1).max(128),
  inventoryScopeDigest: Digest,
  inventoryObservationIds: z.array(z.uuid()).min(1).max(256).refine((ids) => new Set(ids).size === ids.length),
  expectedModelIdentities: z.array(ProviderModelIdentityV1).min(1).max(50_000),
  inventoryCandidates: z.array(z.strictObject({
    modelIdentityId: z.uuid(),
    candidateDigest: Digest,
    candidate: RegistryModelInventoryCandidateV1,
  })).min(1).max(50_000),
  observations: z.array(RegistryObservationV1).min(1).max(10_000),
  routeCandidates: z.array(z.strictObject({
    modelIdentityId: z.uuid(),
    deployment: DeploymentRevisionV1,
    endpointConfig: RegistryEndpointConfigV1,
    capability: CapabilityRevisionV1,
    tariff: TariffRevisionV1,
    chargeRules: TariffChargeRulesV1,
  })).max(50_000),
});

export type RegistryProviderPartitionCandidateBundleFailureCodeV1 =
  | "INPUT_INVALID"
  | "IDENTITY_SET_INVALID"
  | "OBSERVATION_SET_INVALID"
  | "ROUTE_CANDIDATE_DUPLICATE"
  | "ROUTE_CANDIDATE_IDENTITY_MISMATCH"
  | "REVISION_DIGEST_MISMATCH"
  | "REVISION_RELATIONSHIP_MISMATCH"
  | "REVISION_EVIDENCE_UNBOUND";

export type RegistryProviderPartitionCandidateBundleResultV1 =
  | { ok: false; reason: RegistryProviderPartitionCandidateBundleFailureCodeV1 }
  | { ok: true; bundle: {
    schemaVersion: 1;
    providerId: string;
    inventoryScopeDigest: string;
    expectedModelCount: number;
    inventoryCandidateCount: number;
    inventoryInputConsistency: "one_candidate_per_expected_identity";
    routeCandidateCount: number;
    uncoveredProvidedModelIdentityIds: string[];
    providedIdentityRouteCoverage: "complete" | "partial";
    authority: "candidate_only_no_route_authority";
    bundleDigest: string;
    candidates: Array<{
      modelIdentityId: string;
      providerModelId: string;
      sourceCandidateRowDigest: string;
      parsedInventoryCandidateDigest: string;
      deploymentRevisionId: string;
    deploymentDigest: string;
      endpointConfigDigest: string;
      capabilityRevisionId: string;
    capabilityDigest: string;
      tariffRevisionId: string;
    tariffDigest: string;
      chargeRulesDigest: string;
      selectionState: "candidate";
    }>;
  } };

/**
 * Verify a complete-set provider route authoring bundle before an operator
 * prepares a registry partition. This is a structural and evidence-binding
 * check only: it does not review the truth of provider claims, write the
 * registry, approve a route, issue an entitlement, or authorize a send.
 */
export function createRegistryProviderPartitionCandidateBundleV1(
  input: unknown,
): RegistryProviderPartitionCandidateBundleResultV1 {
  const parsed = ProviderPartitionCandidateBundleInputV1.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const bundle = parsed.data;

  const identities = new Map<string, z.infer<typeof ProviderModelIdentityV1>>();
  const providerModelIds = new Set<string>();
  for (const identity of bundle.expectedModelIdentities) {
    if (identity.providerId !== bundle.providerId || identities.has(identity.id)
      || providerModelIds.has(identity.providerModelId)) {
      return { ok: false, reason: "IDENTITY_SET_INVALID" };
    }
    identities.set(identity.id, identity);
    providerModelIds.add(identity.providerModelId);
  }

  const inventoryCandidates = new Map<string, z.infer<typeof RegistryModelInventoryCandidateV1>>();
  const inventoryCandidateDigests = new Map<string, string>();
  for (const item of bundle.inventoryCandidates) {
    const identity = identities.get(item.modelIdentityId);
    const candidate = item.candidate;
    if (!identity || identity.providerModelId !== candidate.modelId || candidate.providerKey !== bundle.providerKey
      || candidate.sourceScopeDigest !== bundle.inventoryScopeDigest || inventoryCandidates.has(item.modelIdentityId)) {
      return { ok: false, reason: "IDENTITY_SET_INVALID" };
    }
    inventoryCandidates.set(item.modelIdentityId, candidate);
    inventoryCandidateDigests.set(item.modelIdentityId, item.candidateDigest);
  }
  if (inventoryCandidates.size !== identities.size) return { ok: false, reason: "IDENTITY_SET_INVALID" };

  const observations = new Map<string, z.infer<typeof RegistryObservationV1>>();
  for (const observation of bundle.observations) {
    if (observation.providerId !== bundle.providerId || observations.has(observation.id)
      || !verifiedDigest(observation)) {
      return { ok: false, reason: "OBSERVATION_SET_INVALID" };
    }
    observations.set(observation.id, observation);
  }
  if (bundle.inventoryObservationIds.some((id) => {
    const observation = observations.get(id);
    return !observation || observation.sourceType !== "inventory" || observation.coverageStatus !== "complete"
      || observation.scopeDigest !== bundle.inventoryScopeDigest;
  })) return { ok: false, reason: "OBSERVATION_SET_INVALID" };
  for (const [identityId, candidate] of inventoryCandidates) {
    if (candidate.evidence.some((evidence) => {
      const observation = observations.get(evidence.observationId);
      return !observation || !bundle.inventoryObservationIds.includes(evidence.observationId)
        || observation.sourceId !== candidate.sourceKey || observation.scopeDigest !== candidate.sourceScopeDigest
        || observation.capturedPayloadDigest !== evidence.responseDigest
        || observation.verifiedUri !== evidence.verifiedUri
        || Date.parse(observation.fetchedAtUtc) !== Date.parse(evidence.fetchedAtUtc);
    }) || !candidate.evidence.some((evidence) => observations.has(evidence.observationId))) {
      return { ok: false, reason: "OBSERVATION_SET_INVALID" };
    }
    if (!identities.has(identityId)) return { ok: false, reason: "IDENTITY_SET_INVALID" };
  }

  const seenIdentityIds = new Set<string>();
  const candidates: NonNullable<Extract<RegistryProviderPartitionCandidateBundleResultV1, { ok: true }>["bundle"]>["candidates"] = [];
  for (const entry of bundle.routeCandidates) {
    if (seenIdentityIds.has(entry.modelIdentityId)) return { ok: false, reason: "ROUTE_CANDIDATE_DUPLICATE" };
    seenIdentityIds.add(entry.modelIdentityId);
    const identity = identities.get(entry.modelIdentityId);
    if (!identity) return { ok: false, reason: "ROUTE_CANDIDATE_IDENTITY_MISMATCH" };

    const { deployment, endpointConfig, capability, tariff, chargeRules } = entry;
    if (!verifiedDigest(deployment) || !verifiedDigest(capability) || !verifiedDigest(tariff)
      || !verifiedEndpointDigest(endpointConfig) || !verifiedDigest(chargeRules)) {
      return { ok: false, reason: "REVISION_DIGEST_MISMATCH" };
    }

    if (deployment.providerId !== bundle.providerId || deployment.modelIdentityId !== identity.id
      || deployment.modelRequestId !== identity.providerModelId
      || deployment.surfaceId !== endpointConfig.surfaceId
      || deployment.endpointConfigId !== endpointConfig.configKey
      || endpointConfig.providerId !== bundle.providerId
      || deployment.capabilityRevisionId !== capability.id
      || capability.deploymentRevisionId !== deployment.id
      || capability.policyRevisionId !== deployment.policyRevisionId
      || tariff.deploymentRevisionId !== deployment.id
      || tariff.chargeRulesDigest !== chargeRules.digest
      || chargeRules.tariffId !== tariff.id) {
      return { ok: false, reason: "REVISION_RELATIONSHIP_MISMATCH" };
    }

    const evidenceIds = new Set<string>([
      ...deployment.sourceObservationIds,
      ...capability.sourceObservationIds,
      ...tariff.sourceObservationIds,
      ...chargeRules.rules.flatMap((rule) => rule.evidenceObservationIds),
      ...(deployment.revisionProof.kind === "versioned_identity" ? deployment.revisionProof.evidenceObservationIds : []),
      ...capability.assertions.flatMap((assertion) => assertion.evidenceObservationIds),
      ...tariff.rates.map((rate) => rate.evidenceObservationId),
    ]);
    if ([...evidenceIds].some((id) => !observations.has(id))) {
      return { ok: false, reason: "REVISION_EVIDENCE_UNBOUND" };
    }

    candidates.push({
      modelIdentityId: identity.id,
      providerModelId: identity.providerModelId,
      sourceCandidateRowDigest: inventoryCandidateDigests.get(identity.id)!,
      parsedInventoryCandidateDigest: digestJson(inventoryCandidates.get(identity.id)),
      deploymentRevisionId: deployment.id,
      deploymentDigest: deployment.digest,
      endpointConfigDigest: endpointConfig.configDigest,
      capabilityRevisionId: capability.id,
      capabilityDigest: capability.digest,
      tariffRevisionId: tariff.id,
      tariffDigest: tariff.digest,
      chargeRulesDigest: chargeRules.digest,
      selectionState: "candidate",
    });
  }

  candidates.sort((a, b) => a.modelIdentityId < b.modelIdentityId ? -1 : a.modelIdentityId > b.modelIdentityId ? 1 : 0);
  const uncoveredProvidedModelIdentityIds = [...identities.keys()].filter((id) => !seenIdentityIds.has(id)).sort();
  const providedIdentityRouteCoverage = uncoveredProvidedModelIdentityIds.length === 0 ? "complete" as const : "partial" as const;
  const candidateBody = {
    schemaVersion: 1 as const,
    providerId: bundle.providerId,
    inventoryScopeDigest: bundle.inventoryScopeDigest,
    expectedModelCount: identities.size,
    inventoryCandidateCount: inventoryCandidates.size,
    inventoryInputConsistency: "one_candidate_per_expected_identity" as const,
    routeCandidateCount: candidates.length,
    uncoveredProvidedModelIdentityIds,
    providedIdentityRouteCoverage,
    authority: "candidate_only_no_route_authority" as const,
    candidates,
  };
  return { ok: true, bundle: { ...candidateBody, bundleDigest: digestJson(candidateBody) } };
}

const ReviewedOpenRouterCandidateBundleInputV1 = z.strictObject({
  ...ProviderPartitionCandidateBundleInputV1.shape,
  identityReview: z.strictObject({
    page: RegistryModelIdentityReviewPageV1,
    receipt: RegistryModelIdentityReviewReceiptV1,
  }),
  routeFactsReview: z.strictObject({
    page: RegistryOpenRouterRouteFactsPageV1,
    receipt: RegistryOpenRouterRouteFactsReviewReceiptV1,
  }),
});

export type ReviewedOpenRouterCandidateBundleResultV1 =
  | { ok: false; reason: RegistryProviderPartitionCandidateBundleFailureCodeV1 | "IDENTITY_REVIEW_SET_MISMATCH" | "ROUTE_FACTS_REVIEW_SET_MISMATCH" | "REVIEW_WORKSPACE_MISMATCH" }
  | { ok: true; bundle: NonNullable<Extract<RegistryProviderPartitionCandidateBundleResultV1, { ok: true }>["bundle"]> & {
    sourceReviews: {
      identity: {
        workspaceId: string;
        syncJobId: string;
        scanFence: string;
        manifestId: string;
        candidateSetDigest: string;
        decisionDigest: string;
      };
      routeFacts: {
        workspaceId: string;
        syncJobId: string;
        scanFence: string;
        manifestId: string;
        candidateSetDigest: string;
        decisionDigest: string;
      };
    };
  } };

/**
 * Add owner-reviewed source-set receipts to the structural candidate checks.
 * It proves that supplied rows match the reviewed page/receipt set; downstream
 * persistence must still re-read the current database rows before writing.
 */
export async function createReviewedOpenRouterProviderPartitionCandidateBundleV1(
  input: unknown,
): Promise<ReviewedOpenRouterCandidateBundleResultV1> {
  const parsed = ReviewedOpenRouterCandidateBundleInputV1.safeParse(input);
  if (!parsed.success || parsed.data.providerKey !== "openrouter") return { ok: false, reason: "INPUT_INVALID" };
  const value = parsed.data;
  const identityPage = value.identityReview.page;
  const identityReceipt = value.identityReview.receipt;
  const routeFactsPage = value.routeFactsReview.page;
  const routeFactsReceipt = value.routeFactsReview.receipt;
  const identityScan = identityPage.scan;
  const routeFactsScan = routeFactsPage.scan;

  if (identityPage.workspaceId !== routeFactsPage.workspaceId) {
    return { ok: false, reason: "REVIEW_WORKSPACE_MISMATCH" };
  }
  if (identityPage.status !== "reviewed" || !identityScan
    || identityScan.sourceKey !== "openrouter.public-models" || identityScan.parserRevision !== "openrouter.models.v1"
    || identityScan.reviewedAtUtc === null || identityScan.identityCount !== identityScan.candidateCount
    || identityReceipt.syncJobId !== identityScan.syncJobId || identityReceipt.scanFence !== identityScan.scanFence
    || identityReceipt.sourceManifestId !== identityScan.manifestId
    || identityReceipt.candidateCount !== identityScan.candidateCount
    || identityReceipt.identityCount !== identityScan.identityCount
    || identityReceipt.candidateSetDigest !== identityScan.candidateSetDigest
    || identityReceipt.routeAuthorityGranted !== false) {
    return { ok: false, reason: "IDENTITY_REVIEW_SET_MISMATCH" };
  }

  if (routeFactsPage.status !== "available" || !routeFactsScan
    || routeFactsScan.sourceKey !== "openrouter.public-route-facts"
    || routeFactsScan.parserRevision !== "openrouter.route-facts.v1"
    || routeFactsScan.reviewStatus !== "reviewed" || routeFactsScan.reviewedAtUtc === null
    || routeFactsReceipt.syncJobId !== routeFactsScan.syncJobId
    || routeFactsReceipt.scanFence !== routeFactsScan.scanFence
    || routeFactsReceipt.sourceManifestId !== routeFactsScan.manifestId
    || routeFactsReceipt.candidateCount !== routeFactsScan.candidateCount
    || routeFactsReceipt.candidateSetDigest !== routeFactsScan.candidateSetDigest
    || routeFactsReceipt.reviewedAtUtc !== routeFactsScan.reviewedAtUtc
    || routeFactsReceipt.routeAuthorityGranted !== false) {
    return { ok: false, reason: "ROUTE_FACTS_REVIEW_SET_MISMATCH" };
  }

  const candidateDigestByModel = new Map(value.inventoryCandidates.map(({ candidateDigest, candidate }) => [candidate.modelId, candidateDigest]));
  if (candidateDigestByModel.size !== value.inventoryCandidates.length
    || new Set(identityPage.entries.map((entry) => entry.modelId)).size !== identityPage.entries.length) {
    return { ok: false, reason: "IDENTITY_REVIEW_SET_MISMATCH" };
  }
  const inputSetDigest = digestCandidateRows(identityPage.entries.map(({ modelId }) => ({
    modelId,
    candidateDigest: candidateDigestByModel.get(modelId) ?? "",
  })));
  const identityPageDigest = digestCandidateRows(identityPage.entries.map(({ candidateDigest, modelId }) => ({
    modelId,
    candidateDigest,
  })));
  if (value.expectedModelIdentities.length !== identityScan.identityCount
    || value.inventoryCandidates.length !== identityScan.candidateCount
    || identityPage.entries.length !== identityScan.candidateCount
    || inputSetDigest !== identityScan.candidateSetDigest
    || identityPageDigest !== identityScan.candidateSetDigest) {
    return { ok: false, reason: "IDENTITY_REVIEW_SET_MISMATCH" };
  }

  const identityRows = new Map(identityPage.entries.map((entry) => [entry.modelId, entry]));
  const identitiesById = new Map(value.expectedModelIdentities.map((identity) => [identity.id, identity]));
  const identityIds = new Set(value.expectedModelIdentities.map((identity) => identity.providerModelId));
  if (identityIds.size !== value.expectedModelIdentities.length
    || identityPage.entries.some((entry) => !identityIds.has(entry.modelId))) {
    return { ok: false, reason: "IDENTITY_REVIEW_SET_MISMATCH" };
  }
  for (const { candidateDigest, candidate } of value.inventoryCandidates) {
    const entry = identityRows.get(candidate.modelId);
    if (!entry || entry.candidateDigest !== candidateDigest || entry.displayName !== candidate.displayName
      || entry.lifecycle !== candidate.lifecycle || !sameInventoryEvidence(entry.evidence, candidate.evidence)
      || candidate.sourceManifestId !== identityScan.manifestId || candidate.sourceKey !== identityScan.sourceKey
      || candidate.parserRevision !== identityScan.parserRevision) {
      return { ok: false, reason: "IDENTITY_REVIEW_SET_MISMATCH" };
    }
  }

  const routeFactsDigest = digestCandidateRows(routeFactsPage.entries.map(({ candidateDigest, modelId }) => ({
    modelId,
    candidateDigest,
  })));
  if (routeFactsPage.entries.length !== routeFactsScan.candidateCount
    || new Set(routeFactsPage.entries.map((entry) => entry.modelId)).size !== routeFactsPage.entries.length
    || routeFactsDigest !== routeFactsScan.candidateSetDigest) {
    return { ok: false, reason: "ROUTE_FACTS_REVIEW_SET_MISMATCH" };
  }
  const routeFactsByModel = new Map(routeFactsPage.entries.map((entry) => [entry.modelId, entry]));
  const observationsById = new Map(value.observations.map((observation) => [observation.id, observation]));
  for (const entry of routeFactsPage.entries) {
    for (const evidence of entry.evidence) {
      const observation = observationsById.get(evidence.observationId);
      if (new Set(entry.evidence.map((item) => item.observationId)).size !== entry.evidence.length
        || !observation || observation.sourceType !== "inventory" || observation.coverageStatus !== "complete"
        || observation.scopeDigest !== value.inventoryScopeDigest
        || observation.sourceId !== routeFactsScan.sourceKey || observation.verifiedUri !== evidence.verifiedUri
        || observation.capturedPayloadDigest !== evidence.responseDigest
        || Date.parse(observation.fetchedAtUtc) !== Date.parse(evidence.fetchedAtUtc)) {
        return { ok: false, reason: "ROUTE_FACTS_REVIEW_SET_MISMATCH" };
      }
    }
  }
  if (value.routeCandidates.some((candidate) => {
    const identity = identitiesById.get(candidate.modelIdentityId);
    const facts = identity ? routeFactsByModel.get(identity.providerModelId) : undefined;
    return !facts || !candidate.deployment.sourceObservationIds.some((id) => facts.evidence.some((evidence) => evidence.observationId === id));
  })) {
    return { ok: false, reason: "ROUTE_FACTS_REVIEW_SET_MISMATCH" };
  }

  const structural = createRegistryProviderPartitionCandidateBundleV1(value);
  if (!structural.ok) return structural;
  const { bundleDigest: _structuralDigest, ...body } = structural.bundle;
  const reviewedBody = {
    ...body,
    sourceReviews: {
      identity: {
        workspaceId: identityPage.workspaceId,
        syncJobId: identityScan.syncJobId,
        scanFence: identityScan.scanFence,
        manifestId: identityScan.manifestId,
        candidateSetDigest: identityScan.candidateSetDigest,
        decisionDigest: identityReceipt.decisionDigest,
      },
      routeFacts: {
        workspaceId: routeFactsPage.workspaceId,
        syncJobId: routeFactsScan.syncJobId,
        scanFence: routeFactsScan.scanFence,
        manifestId: routeFactsScan.manifestId,
        candidateSetDigest: routeFactsScan.candidateSetDigest,
        decisionDigest: routeFactsReceipt.decisionDigest,
      },
    },
  };
  return { ok: true, bundle: { ...reviewedBody, bundleDigest: digestJson(reviewedBody) } };
}

function digestCandidateRows(rows: Array<{ modelId: string; candidateDigest: string }>): string {
  return createHash("sha256").update(rows.map((row) => row.candidateDigest).join("\n"), "utf8").digest("hex");
}

function sameInventoryEvidence(
  page: Array<{ observationId: string; responseDigest: string; verifiedUri: string; fetchedAtUtc: string }>,
  candidate: Array<{ observationId: string; responseDigest: string; verifiedUri: string; fetchedAtUtc: string }>,
): boolean {
  if (page.length !== candidate.length || new Set(page.map((item) => item.observationId)).size !== page.length
    || new Set(candidate.map((item) => item.observationId)).size !== candidate.length) return false;
  const byId = new Map(candidate.map((item) => [item.observationId, item]));
  return page.every((item) => {
    const match = byId.get(item.observationId);
    return match !== undefined && match.responseDigest === item.responseDigest
      && match.verifiedUri === item.verifiedUri
      && Date.parse(match.fetchedAtUtc) === Date.parse(item.fetchedAtUtc);
  });
}

function verifiedDigest<T extends { digest: string }>(value: T): boolean {
  const { digest, ...body } = value;
  return Digest.safeParse(digest).success && digestJson(body) === digest;
}

function verifiedEndpointDigest(value: z.infer<typeof RegistryEndpointConfigV1>): boolean {
  const { configDigest, ...body } = value;
  return Digest.safeParse(configDigest).success && digestJson(body) === configDigest;
}
