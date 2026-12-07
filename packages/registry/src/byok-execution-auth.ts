import { canonicalJson, sealRouteAdmissionPinsFromAuthoritySourceV1, verifyRouteAdmissionPinsV1 } from "@noitra/admission";
import { ByokRouteAuthoritySourceV1, ExecutionRequestProofV1, RouteQuoteAuthoritySourceV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const ContextV1 = z.strictObject({
  workspaceId: z.uuid(),
  ownerId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  attemptId: z.uuid(),
  nodeId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  bindingGeneration: z.number().int().min(1).max(2_147_483_647),
  adapterRevision: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  authorizationRef: z.uuid(),
  routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  checkedAtUtc: z.iso.datetime(),
});

export type ByokExecutionAuthorizationFailureV1 =
  | "AUTHORIZATION_CONTEXT_INVALID"
  | "ADMISSION_PINS_INVALID"
  | "BYOK_SOURCE_INVALID"
  | "BYOK_SOURCE_SCOPE_MISMATCH"
  | "BYOK_SOURCE_NOT_CURRENT"
  | "BYOK_QUOTE_PIN_MISMATCH"
  | "BYOK_REQUEST_MISMATCH"
  | "BYOK_AUTHORIZATION_EXPIRED";

export type ByokExecutionAuthorizationResultV1 =
  | { ok: false; reason: ByokExecutionAuthorizationFailureV1 }
  | { ok: true; authorizationRef: string; credentialHandleId: string; credentialEpoch: string };

/**
 * Bind a fresh database BYOK authorization read to the admitted quote, sealed
 * request and exact route node. The source reader must recheck handle, route,
 * endpoint, policy, entitlement, health and control state at checkedAtUtc.
 * This pure verifier does not issue or consume a send permit.
 */
export function verifyByokExecutionAuthorizationV1(input: {
  admissionPins: unknown;
  quoteAuthoritySource: unknown;
  currentSource: unknown;
  requestProof: unknown;
  context: unknown;
}): ByokExecutionAuthorizationResultV1 {
  const context = ContextV1.safeParse(input.context);
  if (!context.success) return { ok: false, reason: "AUTHORIZATION_CONTEXT_INVALID" };
  const pins = verifyRouteAdmissionPinsV1(input.admissionPins);
  if (!pins) return { ok: false, reason: "ADMISSION_PINS_INVALID" };
  const quoteAuthorityResult = RouteQuoteAuthoritySourceV1.safeParse(input.quoteAuthoritySource);
  if (!quoteAuthorityResult.success) return { ok: false, reason: "BYOK_QUOTE_PIN_MISMATCH" };
  const sourceResult = ByokRouteAuthoritySourceV1.safeParse(input.currentSource);
  if (!sourceResult.success) return { ok: false, reason: "BYOK_SOURCE_INVALID" };
  const proofResult = ExecutionRequestProofV1.safeParse(input.requestProof);
  if (!proofResult.success) return { ok: false, reason: "BYOK_REQUEST_MISMATCH" };

  const current = context.data;
  const source = sourceResult.data;
  const quoteAuthority = quoteAuthorityResult.data;
  const proof = proofResult.data;
  const workSelection = quoteAuthority.routePins.mode === "work"
    && quoteAuthority.routePins.workRouteSelection?.kind === "byok_model"
    ? quoteAuthority.routePins.workRouteSelection : null;
  const pinned = pins.baseline;
  const sealedQuotePins = sealRouteAdmissionPinsFromAuthoritySourceV1(quoteAuthority);
  const pinnedSource = quoteAuthority.byokSources[0];
  if (!sealedQuotePins || sealedQuotePins.workspaceId !== current.workspaceId
    || quoteAuthority.ownerId !== current.ownerId
    || sealedQuotePins.pins.digest !== pins.digest
    || quoteAuthority.routePins.mode !== current.mode
    || current.mode === "work" && (!workSelection || workSelection.bindingId !== current.authorizationRef
      || workSelection.credentialHandleId !== source.credentialHandle.id
      || workSelection.credentialEpoch !== source.credentialHandle.epoch
      || workSelection.requestedModelId !== source.requestedModelId)
    || !pinnedSource || pins.mode !== current.mode || !pinned || source.workspaceId !== current.workspaceId
    || source.ownerId !== current.ownerId || source.operation !== current.operation
    || source.bindingId !== current.authorizationRef) {
    return { ok: false, reason: "BYOK_SOURCE_SCOPE_MISMATCH" };
  }
  if (source.capturedAtUtc !== current.checkedAtUtc
    || source.credentialHandle.capturedAtUtc !== current.checkedAtUtc) {
    return { ok: false, reason: "BYOK_SOURCE_NOT_CURRENT" };
  }
  if (proof.dataPolicyDigest !== pinned.dataPolicyDigest) {
    return { ok: false, reason: "BYOK_REQUEST_MISMATCH" };
  }

  const { credentialEntitlementId, entitlementEvidenceDigest, ...pinnedRoute } = pinned;
  if (canonicalJson(pinnedRoute) !== canonicalJson(source.routeBinding)
    || source.entitlement.id !== credentialEntitlementId
    || source.entitlement.evidenceDigest !== entitlementEvidenceDigest) {
    return { ok: false, reason: "BYOK_QUOTE_PIN_MISMATCH" };
  }
  const stableSource = (value: typeof source) => ({
    schemaVersion: value.schemaVersion,
    workspaceId: value.workspaceId,
    ownerId: value.ownerId,
    bindingId: value.bindingId,
    operation: value.operation,
    providerId: value.providerId,
    modelIdentityId: value.modelIdentityId,
    requestedModelId: value.requestedModelId,
    credentialHandle: {
      id: value.credentialHandle.id,
      providerKey: value.credentialHandle.providerKey,
      epoch: value.credentialHandle.epoch,
      state: value.credentialHandle.state,
    },
    routeBinding: value.routeBinding,
    entitlement: value.entitlement,
  });
  if (canonicalJson(stableSource(pinnedSource)) !== canonicalJson(stableSource(source))) {
    return { ok: false, reason: "BYOK_QUOTE_PIN_MISMATCH" };
  }

  const checkedAt = Date.parse(current.checkedAtUtc);
  const createdAt = Date.parse(proof.createdAtUtc);
  const deadline = Date.parse(proof.deadlineUtc);
  const entitlementExpiry = Date.parse(source.entitlement.validUntilUtc);
  if (![checkedAt, createdAt, deadline, entitlementExpiry].every(Number.isFinite)
    || checkedAt < createdAt || checkedAt >= deadline || deadline >= entitlementExpiry) {
    return { ok: false, reason: "BYOK_AUTHORIZATION_EXPIRED" };
  }
  if (proof.credentialSourceKind !== "byok_entitlement"
    || proof.workspaceId !== current.workspaceId
    || proof.runId !== current.runId
    || proof.laneId !== current.laneId
    || proof.attemptId !== current.attemptId
    || proof.nodeId !== current.nodeId
    || proof.bindingGeneration !== current.bindingGeneration
    || proof.adapterRevision !== current.adapterRevision
    || proof.providerId !== source.providerId
    || proof.modelIdentityId !== source.modelIdentityId
    || proof.requestedModelId !== source.requestedModelId
    || proof.operation !== source.operation
    || proof.deploymentRevisionId !== source.routeBinding.deploymentRevisionId
    || proof.endpointConfigDigest !== source.routeBinding.configDigest
    || proof.credentialEpoch !== source.credentialHandle.epoch
    || proof.routeBindingDigest !== current.routeBindingDigest) {
    return { ok: false, reason: "BYOK_REQUEST_MISMATCH" };
  }
  return {
    ok: true,
    authorizationRef: source.bindingId,
    credentialHandleId: source.credentialHandle.id,
    credentialEpoch: source.credentialHandle.epoch,
  };
}
