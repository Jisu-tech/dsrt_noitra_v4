import { Buffer } from "node:buffer";
import { RouteAdmissionPinsBodyV1, RouteAdmissionPinsV1, RouteQuoteAuthoritySourceV1, UuidV1 } from "@noitra/contracts/v1";
import type { RouteQuoteAuthoritySource } from "@noitra/contracts/v1";
import { z } from "zod";
import { canonicalJson, digestJson } from "./canonical.js";

export type RouteAdmissionPins = z.infer<typeof RouteAdmissionPinsV1>;

const PersistedRouteQuotePinsV1 = z.looseObject({
  policyRevisionId: UuidV1,
  routingPolicyRevisionId: UuidV1,
  catalogSnapshotId: UuidV1,
  costModelRevisionId: UuidV1,
  routeAdmissionPins: RouteAdmissionPinsBodyV1,
  routeAuthoritySource: RouteQuoteAuthoritySourceV1,
  routeProfile: z.record(z.string(), z.unknown()),
});

export type VerifiedPersistedRouteAuthorityV1 = {
  pins: RouteAdmissionPins;
  authoritySource: RouteQuoteAuthoritySource;
  workspaceId: string;
  ownerId: string;
};

/** Re-verify quote-row projections before a worker uses the frozen authority source. */
export function verifyPersistedRouteQuoteAuthorityV1(input: {
  quotePins: unknown;
  expectedWorkspaceId: string;
  expectedOwnerId: string;
  expectedMode: RouteAdmissionPins["mode"];
}): VerifiedPersistedRouteAuthorityV1 | null {
  const quotePins = PersistedRouteQuotePinsV1.safeParse(input.quotePins);
  const workspaceId = UuidV1.safeParse(input.expectedWorkspaceId);
  const ownerId = UuidV1.safeParse(input.expectedOwnerId);
  if (!quotePins.success || !workspaceId.success || !ownerId.success) return null;

  const { routeAdmissionPins, routeAuthoritySource, routeProfile } = quotePins.data;
  const sealed = sealRouteAdmissionPinsFromAuthoritySourceV1(routeAuthoritySource);
  if (!sealed
    || sealed.workspaceId !== workspaceId.data
    || routeAuthoritySource.ownerId !== ownerId.data
    || routeAuthoritySource.routePins.mode !== input.expectedMode
    || sealed.pins.mode !== input.expectedMode
    || digestJson(routeAdmissionPins) !== digestJson(routeAuthoritySource.routePins)
    || sealed.pins.digest !== digestJson(routeAuthoritySource.routePins)
    || quotePins.data.routingPolicyRevisionId !== routeAuthoritySource.routePins.routingPolicyRevisionId
    || quotePins.data.catalogSnapshotId !== routeAuthoritySource.routePins.catalogSnapshotId
    || quotePins.data.costModelRevisionId !== routeAuthoritySource.routePins.costModelRevisionId
    || quotePins.data.policyRevisionId !== routeAuthoritySource.routeProfile.policyRevisionId
    || digestJson(routeProfile) !== digestJson(routeAuthoritySource.routeProfile)) return null;

  return {
    pins: sealed.pins,
    authoritySource: routeAuthoritySource,
    workspaceId: sealed.workspaceId,
    ownerId: routeAuthoritySource.ownerId,
  };
}

/** Seal the exact route authority that must be frozen into an admitted quote. */
export function sealRouteAdmissionPinsV1(value: unknown): RouteAdmissionPins | null {
  const parsed = RouteAdmissionPinsBodyV1.safeParse(value);
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

/** Verify a persisted quote pin before using its route pool or BYOK baseline. */
export function verifyRouteAdmissionPinsV1(value: unknown): RouteAdmissionPins | null {
  const parsed = RouteAdmissionPinsV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

/** Validate database-returned canonical profile evidence before sealing quote pins. */
export function sealRouteAdmissionPinsFromAuthoritySourceV1(value: unknown): {
  pins: RouteAdmissionPins;
  byokSources: RouteQuoteAuthoritySource["byokSources"];
  grantSources: RouteQuoteAuthoritySource["grantSources"];
  routeProfile: RouteQuoteAuthoritySource["routeProfile"];
  workspaceId: string;
  capturedAt: string;
} | null {
  const parsed = RouteQuoteAuthoritySourceV1.safeParse(value);
  if (!parsed.success) return null;
  const { routePins, routeProfile, byokSources, grantSources, workspaceId, capturedAt } = parsed.data;
  const routePolicyBytes = decodeCanonicalBase64(routeProfile.canonicalRoutePolicyBase64);
  const costModelBytes = decodeCanonicalBase64(routeProfile.canonicalCostModelBase64);
  if (!routePolicyBytes || !costModelBytes
    || routePolicyBytes.toString("utf8") !== canonicalJson(routeProfile.routePolicy)
    || costModelBytes.toString("utf8") !== canonicalJson(routeProfile.costModel)
    || digestJson(routeProfile.routePolicy) !== routeProfile.routePolicyDigest
    || digestJson(routeProfile.costModel) !== routeProfile.costModelDigest) return null;
  const pins = sealRouteAdmissionPinsV1(routePins);
  return pins ? { pins, byokSources, grantSources, routeProfile, workspaceId, capturedAt } : null;
}

function decodeCanonicalBase64(value: string): Buffer | null {
  const compact = value.replace(/[\r\n\t ]/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) return null;
  const decoded = Buffer.from(compact, "base64");
  return decoded.toString("base64") === compact ? decoded : null;
}
