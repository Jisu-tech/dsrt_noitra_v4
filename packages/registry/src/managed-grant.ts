import { canonicalJson, verifyRouteAdmissionPinsV1 } from "@noitra/admission";
import { ManagedPoolGrantCurrentSourceV1, RouteAdmissionManagedGrantPinV1 } from "@noitra/contracts/v1";
import { z } from "zod";

/** Server-only projection from the current-grant reader, including the latest immutable event. */
export type ManagedPoolGrantScopeFailureV1 =
  | "ADMISSION_PINS_INVALID"
  | "GRANT_SOURCE_INVALID"
  | "GRANT_NOT_IN_ADMITTED_POOL"
  | "GRANT_VERSION_MISMATCH"
  | "GRANT_NOT_CURRENT"
  | "GRANT_NOT_ACTIVE"
  | "GRANT_EXPIRED"
  | "GRANT_SCOPE_MISMATCH"
  | "GRANT_OPERATION_DENIED"
  | "GRANT_DATA_CLASS_DENIED"
  | "GRANT_TIME_INVALID";

export type ManagedPoolGrantScopeResultV1 =
  | { ok: false; reason: ManagedPoolGrantScopeFailureV1 }
  | { ok: true; grant: z.infer<typeof RouteAdmissionManagedGrantPinV1> };

/**
 * Verify the exact current grant revision against quote authority before treating
 * a managed route as authorized. The reader must return the latest DB revision;
 * this function independently binds that result to the quote, task scope and deadline.
 */
export function verifyManagedPoolGrantScopeV1(input: {
  admissionPins: unknown;
  source: unknown;
  workspaceId: string;
  mode: "work" | "war_noitra";
  deploymentRevisionId: string;
  payerRef: string;
  effectiveRegionScope: string;
  operation: string;
  requiredDataClasses: readonly string[];
  nowUtc: string;
  dispatchMustFinishByUtc: string;
}): ManagedPoolGrantScopeResultV1 {
  const pins = verifyRouteAdmissionPinsV1(input.admissionPins);
  if (!pins) return { ok: false, reason: "ADMISSION_PINS_INVALID" };
  const sourceResult = ManagedPoolGrantCurrentSourceV1.safeParse(input.source);
  if (!sourceResult.success) return { ok: false, reason: "GRANT_SOURCE_INVALID" };
  const source = sourceResult.data;
  const grant = source.grant;
  const pinned = pins.managedPoolGrantPins.find((item) => item.grantId === grant.grantId);
  if (!pinned || !pins.managedPoolDeploymentIds.includes(grant.deploymentRevisionId)) {
    return { ok: false, reason: "GRANT_NOT_IN_ADMITTED_POOL" };
  }
  if (grant.grantEpoch !== pinned.grantEpoch) return { ok: false, reason: "GRANT_VERSION_MISMATCH" };
  if (canonicalJson(pinned) !== canonicalJson(grant)
    || source.workspaceId !== input.workspaceId
    || grant.deploymentRevisionId !== input.deploymentRevisionId
    || grant.payerRef !== input.payerRef
    || grant.regionScope !== input.effectiveRegionScope
    || grant.policyRevisionId !== pins.routingPolicyRevisionId
    || grant.mode !== input.mode || pins.mode !== input.mode) {
    return { ok: false, reason: "GRANT_SCOPE_MISMATCH" };
  }
  if (source.latestEpoch !== grant.grantEpoch) return { ok: false, reason: "GRANT_NOT_CURRENT" };
  if (source.latestState !== "active" || source.latestEventAction !== "issued") {
    return { ok: false, reason: "GRANT_NOT_ACTIVE" };
  }

  const now = Date.parse(input.nowUtc);
  const finish = Date.parse(input.dispatchMustFinishByUtc);
  const captured = Date.parse(source.capturedAtUtc);
  const from = Date.parse(grant.validFromUtc);
  const until = Date.parse(grant.validUntilUtc);
  if (![now, finish, captured, from, until].every(Number.isFinite)
    || finish < now || source.capturedAtUtc !== input.nowUtc) return { ok: false, reason: "GRANT_TIME_INVALID" };
  if (now < from || now >= until || finish >= until) return { ok: false, reason: "GRANT_EXPIRED" };
  if (!input.operation || !grant.allowedOperations.includes(input.operation)) {
    return { ok: false, reason: "GRANT_OPERATION_DENIED" };
  }
  if (input.requiredDataClasses.some((item) => !grant.allowedDataClasses.includes(item))) {
    return { ok: false, reason: "GRANT_DATA_CLASS_DENIED" };
  }
  return { ok: true, grant };
}
