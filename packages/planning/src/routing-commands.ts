import { Buffer } from "node:buffer";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  RouteBindingBodyV1,
  RouteBindingV1,
  type RouteBinding,
} from "@noitra/contracts/v1";
import { z } from "zod";
import {
  RouteSearchInputV1,
  validateRouteSearchDecisionV1,
  type RouteSearchDecision,
  type RouteSearchInput,
} from "./route-search.js";
import { verifyRouteBindingAgainstDecisionV1 } from "./binding.js";
import { validatePinnedRouteProfileV1 } from "./route-profile.js";

const Uuid = z.uuid();
const RoutingCommandIdentityV1 = z.strictObject({
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  routingJobId: Uuid,
  planDecisionId: Uuid,
  planCandidateId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
});

export type PersistRouteDecisionCommandV1 = {
  schemaVersion: 1;
  routeDecisionId: string;
  runId: string;
  laneId: string;
  stageGeneration: number;
  planDecisionId: string;
  planCandidateId: string;
  mode: RouteSearchInput["mode"];
  laneKind: RouteSearchInput["lane"];
  planDigest: string;
  policyRevisionId: string;
  catalogSnapshotId: string;
  costModelRevisionId: string;
  decisionKind: "search";
  status: RouteSearchDecision["status"];
  selectionBasis: RouteSearchDecision["selectionBasis"];
  reasonCodes: string[];
  decisionInput: RouteSearchInput;
  decisionBody: RouteSearchDecision;
  canonicalInputBase64: string;
  canonicalDecisionBase64: string;
  inputDigest: string;
  decisionDigest: string;
  routeDecisionDigest: string;
};

export type PersistRouteBindingCommandV1 = {
  schemaVersion: 1;
  routeBindingId: string;
  routeDecisionId: string;
  runId: string;
  laneId: string;
  stageGeneration: number;
  bindingDigest: string;
  allocationSetDigest: string;
  bindingBody: Omit<RouteBinding, "digest">;
  canonicalBodyBase64: string;
  canonicalAllocationSetBase64: string;
};

export type PersistRouteSelectionCommandV1 = {
  schemaVersion: 1;
  decision: PersistRouteDecisionCommandV1;
  binding: PersistRouteBindingCommandV1 | null;
};

function canonicalBase64(value: unknown): string {
  return Buffer.from(canonicalJson(value), "utf8").toString("base64");
}

/** Build the exact canonical payload consumed by private.persist_route_decision. */
export function buildPersistRouteDecisionCommandV1(input: {
  routeDecisionId: string;
  identity: unknown;
  routeProfile: unknown;
  routeInput: unknown;
  routeDecision: unknown;
}): PersistRouteDecisionCommandV1 | null {
  const identity = RoutingCommandIdentityV1.safeParse(input.identity);
  const routeInput = RouteSearchInputV1.safeParse(input.routeInput);
  const routeProfile = validatePinnedRouteProfileV1(input.routeProfile);
  if (!identity.success || !routeInput.success || !routeProfile.ok || !routeInputMatchesProfile(routeInput.data, routeProfile.profile)) return null;
  const routeDecision = validateRouteSearchDecisionV1(input.routeDecision, routeInput.data);
  const routeDecisionId = Uuid.safeParse(input.routeDecisionId);
  if (!routeDecision || !routeDecisionId.success
    || routeDecision.planDigest !== routeInput.data.plan.digest) return null;

  const bodyText = canonicalJson(routeDecision);
  const inputText = canonicalJson(routeInput.data);
  const command: PersistRouteDecisionCommandV1 = {
    schemaVersion: 1,
    routeDecisionId: routeDecisionId.data,
    runId: identity.data.runId,
    laneId: identity.data.laneId,
    stageGeneration: identity.data.stageGeneration,
    planDecisionId: identity.data.planDecisionId,
    planCandidateId: identity.data.planCandidateId,
    mode: routeInput.data.mode,
    laneKind: routeInput.data.lane,
    planDigest: routeInput.data.plan.digest,
    policyRevisionId: routeInput.data.policyRevisionId,
    catalogSnapshotId: routeInput.data.catalogSnapshotId,
    costModelRevisionId: routeInput.data.costModelRevisionId,
    decisionKind: "search",
    status: routeDecision.status,
    selectionBasis: routeDecision.selectionBasis,
    reasonCodes: [routeDecision.reasonCode],
    decisionInput: routeInput.data,
    decisionBody: routeDecision,
    canonicalInputBase64: Buffer.from(inputText, "utf8").toString("base64"),
    canonicalDecisionBase64: Buffer.from(bodyText, "utf8").toString("base64"),
    inputDigest: routeDecision.inputDigest,
    decisionDigest: digestJson(routeDecision),
    routeDecisionDigest: routeDecision.digest,
  };
  return command;
}

/** Build the exact canonical payload consumed by private.persist_route_binding. */
export function buildPersistRouteBindingCommandV1(input: {
  routeBindingId: string;
  routeDecisionId: string;
  identity: unknown;
  routeProfile: unknown;
  routeInput: unknown;
  routeDecision: unknown;
  routeBinding: unknown;
}): PersistRouteBindingCommandV1 | null {
  const identity = RoutingCommandIdentityV1.safeParse(input.identity);
  const routeInput = RouteSearchInputV1.safeParse(input.routeInput);
  const routeProfile = validatePinnedRouteProfileV1(input.routeProfile);
  const routeBindingId = Uuid.safeParse(input.routeBindingId);
  const routeDecisionId = Uuid.safeParse(input.routeDecisionId);
  if (!identity.success || !routeInput.success || !routeProfile.ok || !routeInputMatchesProfile(routeInput.data, routeProfile.profile)
    || !routeBindingId.success || !routeDecisionId.success) return null;
  const routeDecision = validateRouteSearchDecisionV1(input.routeDecision, routeInput.data);
  const routeBinding = RouteBindingV1.safeParse(input.routeBinding);
  if (!routeDecision || routeDecision.status === "blocked" || !routeBinding.success
    || routeBinding.data.stageGeneration !== identity.data.stageGeneration
    || routeBinding.data.routeDecisionDigest !== routeDecision.digest
    || !verifyRouteBindingAgainstDecisionV1(routeBinding.data, routeDecision, routeInput.data)) return null;

  const { digest: bindingDigest, ...bindingBody } = routeBinding.data;
  const bodyCheck = RouteBindingBodyV1.safeParse(bindingBody);
  if (!bodyCheck.success || digestJson(bodyCheck.data) !== bindingDigest) return null;
  const allocationSet = { schemaVersion: 1 as const, tokensAndCharges: bodyCheck.data.tokensAndCharges };
  const allocationSetDigest = digestJson(allocationSet);
  if (allocationSetDigest !== bodyCheck.data.allocationSetDigest) return null;

  return {
    schemaVersion: 1,
    routeBindingId: routeBindingId.data,
    routeDecisionId: routeDecisionId.data,
    runId: identity.data.runId,
    laneId: identity.data.laneId,
    stageGeneration: identity.data.stageGeneration,
    bindingDigest,
    allocationSetDigest,
    bindingBody: bodyCheck.data,
    canonicalBodyBase64: canonicalBase64(bodyCheck.data),
    canonicalAllocationSetBase64: canonicalBase64(allocationSet),
  };
}

/** Build both payloads for the single transaction exposed by persist_route_selection. */
export function buildPersistRouteSelectionCommandV1(input: {
  routeDecisionId: string;
  routeBindingId?: string;
  identity: unknown;
  routeProfile: unknown;
  routeInput: unknown;
  routeDecision: unknown;
  routeBinding?: unknown;
}): PersistRouteSelectionCommandV1 | null {
  const decision = buildPersistRouteDecisionCommandV1({
    routeDecisionId: input.routeDecisionId,
    identity: input.identity,
    routeProfile: input.routeProfile,
    routeInput: input.routeInput,
    routeDecision: input.routeDecision,
  });
  if (!decision) return null;
  if (decision.status === "blocked") {
    if (input.routeBindingId !== undefined || input.routeBinding !== undefined) return null;
    return { schemaVersion: 1, decision, binding: null };
  }
  if (input.routeBindingId === undefined || input.routeBinding === undefined) return null;
  const binding = buildPersistRouteBindingCommandV1({
    routeBindingId: input.routeBindingId,
    routeDecisionId: input.routeDecisionId,
    identity: input.identity,
    routeProfile: input.routeProfile,
    routeInput: input.routeInput,
    routeDecision: input.routeDecision,
    routeBinding: input.routeBinding,
  });
  if (!binding || decision.routeDecisionDigest !== binding.bindingBody.routeDecisionDigest
    || decision.runId !== binding.runId || decision.laneId !== binding.laneId
    || decision.stageGeneration !== binding.stageGeneration) return null;
  return { schemaVersion: 1, decision, binding };
}

function routeInputMatchesProfile(input: RouteSearchInput, profile: {
  policyRevisionId: string;
  catalogSnapshotId: string;
  catalogDigest: string;
  routePolicy: RouteSearchInput["policy"];
  routePolicyDigest: string;
  costModelRevisionId: string;
  costModelRevision: string;
}): boolean {
  return input.policyRevisionId === profile.policyRevisionId
    && input.catalogSnapshotId === profile.catalogSnapshotId
    && input.catalogDigest === profile.catalogDigest
    && input.costModelRevisionId === profile.costModelRevisionId
    && input.costModelRevision === profile.costModelRevision
    && input.policy.revision === profile.routePolicy.revision
    && digestJson(input.policy) === profile.routePolicyDigest;
}
