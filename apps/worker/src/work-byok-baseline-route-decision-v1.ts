import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { digestJson } from "@noitra/admission";
import { RouteBoundResourceV1, RouteQuoteAuthoritySourceV1, SealedIntakeV1,
  WorkByokBaselineRoutingJobClaimV1 } from "@noitra/contracts/v1";
import { buildWorkByokBaselineRouteCommandV1, deriveWorkByokBaselineCostEnvelopeV1,
  sealWorkByokBaselineContractV1, validatePinnedRouteProfileV1 } from "@noitra/planning";
import type { readWorkByokBaselineRoutingSourceV1 } from "./work-byok-baseline-routing-source-v1.js";
import type { prepareWorkByokBaselineRouteRequestV1 } from "./work-byok-baseline-route-request-v1.js";
import type { readWorkByokBaselineEconomicsSourceV1 } from "./work-byok-baseline-economics-source-v1.js";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Positive = z.string().regex(/^[1-9][0-9]{0,23}$/);

/** Build and verify the one-option plan-free BYOK decision from exact fenced sources. */
export function buildWorkByokBaselineRouteDecisionV1(input: {
  workerId: string;
  claim: unknown;
  source: Awaited<ReturnType<typeof readWorkByokBaselineRoutingSourceV1>>;
  request: Awaited<ReturnType<typeof prepareWorkByokBaselineRouteRequestV1>>;
  economicsSource: Awaited<ReturnType<typeof readWorkByokBaselineEconomicsSourceV1>>;
  nowUtc?: string;
}) {
  const claim = WorkByokBaselineRoutingJobClaimV1.safeParse(input.claim);
  const authority = RouteQuoteAuthoritySourceV1.safeParse(input.source.routeAuthority);
  const intake = SealedIntakeV1.safeParse(input.source.intake);
  const nowUtc = input.nowUtc ?? new Date().toISOString();
  if (!claim.success || !authority.success || !intake.success || !z.uuid().safeParse(input.workerId).success
    || claim.data.workspaceId !== input.source.workspaceId || claim.data.runId !== input.source.runId
    || claim.data.laneId !== input.source.laneId || claim.data.routingJobId !== input.source.routingJobId
    || claim.data.leaseFence !== input.source.leaseFence || !z.iso.datetime().safeParse(nowUtc).success
    || digestJson(intake.data.body) !== intake.data.digest || intake.data.body.attachments.length !== 0) {
    throw new Error("WORK_BYOK_BASELINE_DECISION_SOURCE_INVALID");
  }
  const baselinePin = authority.data.routePins.baseline;
  const byok = authority.data.byokSources[0];
  const runtime = input.source.routeRuntime;
  const selection = authority.data.routePins.workRouteSelection;
  const baselineMode = authority.data.routePins.mode;
  if (baselineMode !== "work" && baselineMode !== "war_soul") {
    throw new Error("WORK_BYOK_BASELINE_UNSUPPORTED_MODE");
  }
  const modeSelectionMatches = baselineMode === "work"
    ? selection?.kind === "byok_model"
    : baselineMode === "war_soul" && selection === undefined;
  if (!baselinePin || !byok || !modeSelectionMatches
    || input.request.tokenFitEvidence.requestPayloadDigest !== input.request.requestPayloadDigest
    || input.request.tokenFitEvidence.profileDigest !== input.request.tokenCounterProfileDigest
    || runtime.deploymentRevisionId !== baselinePin.deploymentRevisionId
    || input.economicsSource.tariff.id !== baselinePin.tariffRevisionId
    || input.economicsSource.tariff.billingRouteDigest.length !== 64) {
    throw new Error("WORK_BYOK_BASELINE_DECISION_PINS_MISMATCH");
  }

  const profileResult = validatePinnedRouteProfileV1(authority.data.routeProfile);
  if (!profileResult.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_PROFILE_${profileResult.reason}`);
  const profile = profileResult.profile;
  const evaluationMs = Date.parse(nowUtc);
  const policy = profile.routePolicy;
  const maxWallMs = policy.maxWallMs;
  const maxTariffAgeMs = policy.maxTariffAgeMs;
  if (typeof maxWallMs !== "number" || !Number.isSafeInteger(maxWallMs) || maxWallMs < 1
    || typeof maxTariffAgeMs !== "number" || !Number.isSafeInteger(maxTariffAgeMs) || maxTariffAgeMs < 1) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_DEADLINE_POLICY_INVALID");
  }
  const deadlineCandidates = [
    evaluationMs + maxWallMs,
    Date.parse(byok.entitlement.validUntilUtc),
    Date.parse(runtime.capabilityValidUntilUtc),
    Date.parse(runtime.deploymentValidUntilUtc),
    Date.parse(runtime.catalogValidUntilUtc),
    Date.parse(runtime.routeHealthValidUntilUtc),
    Date.parse(input.request.tokenFitEvidence.validUntilUtc),
    Date.parse(input.economicsSource.tariff.validUntilUtc),
    Date.parse(input.economicsSource.tariff.observedAtUtc) + maxTariffAgeMs,
    Date.parse(profile.costModel.validUntilUtc),
  ];
  const evidenceDeadlineMs = Math.min(...deadlineCandidates.slice(1));
  const deadlineMs = Math.min(evaluationMs + maxWallMs, evidenceDeadlineMs - 1_000);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= evaluationMs) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_EVIDENCE_EXPIRED");
  }
  const dispatchMustFinishByUtc = new Date(deadlineMs).toISOString();
  const routeOptionId = `byok-${runtime.deploymentRevisionId}`;
  const nodeId = "raw_byok_model";
  const holds = input.source.resourceHolds.map((hold) => {
    if (!Positive.safeParse(hold.reservedUnits).success) throw new Error("WORK_BYOK_BASELINE_HOLD_INVALID");
    return RouteBoundResourceV1.parse({
      allocationId: randomUUID(), accountRef: hold.payerRef,
      resource: hold.resourceUnit, windowRef: new Date(Date.parse(hold.periodStartUtc)).toISOString(),
      upper: hold.reservedUnits, evidenceIds: [hold.reservationIdempotencyKey],
      nodeAllocations: [{ nodeId, upper: hold.reservedUnits }],
    });
  }).sort((left, right) => ascii(`${left.accountRef}\0${left.resource}\0${left.windowRef}`,
    `${right.accountRef}\0${right.resource}\0${right.windowRef}`));
  const heldResourceCeilings = ["compute_ms", "provider_exposure_micros", "request", "token"].map((resource) => {
    const hold = input.source.resourceHolds.find((item) => item.resourceUnit === resource);
    if (!hold) throw new Error("WORK_BYOK_BASELINE_HOLD_SET_INVALID");
    return { resource, upperUnits: hold.reservedUnits };
  });
  const node = {
    nodeId, executionKind: "model" as const,
    dataPolicyDigest: byok.routeBinding.dataPolicyDigest,
    dataClassificationDigest: input.request.classification.dataClassificationDigest,
    requiredDataClasses: input.request.classification.requiredDataClasses,
    allowedDataClasses: input.source.credentialAllowedDataClasses,
    routeOptionId, adapterRevision: runtime.adapterRevision, routeRevision: runtime.routeRevision,
    deploymentRevisionId: runtime.deploymentRevisionId, capabilityRevisionId: runtime.capabilityRevisionId,
    tariffRevisionId: byok.routeBinding.tariffRevisionId, routeControlEpoch: runtime.routeControlEpoch,
    credentialSourceKind: "byok_entitlement" as const, operation: byok.operation,
    grantRef: byok.bindingId, credentialEpoch: byok.credentialHandle.epoch,
    inputUpper: String(input.request.tokenFitEvidence.inputTokenUpperBound),
    outputUpper: String(input.request.tokenFitEvidence.reservedOutputTokens),
    attemptMax: 1, deadlineUtc: dispatchMustFinishByUtc, requiredGateIds: [],
  };
  const contractBase = {
    schemaVersion: 1 as const, mode: baselineMode, lane: "raw" as const,
    workspaceId: input.source.workspaceId, ownerId: input.source.ownerId,
    runId: input.source.runId, laneId: input.source.laneId, quoteId: input.source.quoteId,
    stageGeneration: input.source.stageGeneration, intakeDigest: intake.data.digest,
    originalTaskDigest: createHash("sha256").update(intake.data.body.originalText, "utf8").digest("hex"),
    originalTaskBytes: Buffer.byteLength(intake.data.body.originalText, "utf8"),
    routeAdmissionPins: { ...authority.data.routePins, digest: digestJson(authority.data.routePins) },
    routeAuthority: byok,
    credentialAllowedDataClasses: input.source.credentialAllowedDataClasses,
    classificationReceipt: input.request.classification, boundNode: node,
    tokenFitEvidenceDigest: input.request.tokenFitEvidence.digest,
    routeCostEvidenceDigest: "0".repeat(64), heldResourceCeilings,
    evaluatedAtUtc: nowUtc, dispatchMustFinishByUtc,
  };
  const firstContract = sealWorkByokBaselineContractV1(contractBase, intake.data.body.originalText);
  if (!firstContract) throw new Error("WORK_BYOK_BASELINE_CONTRACT_SEAL_FAILED");
  const economicsInput = {
    baselineContract: firstContract, originalTaskText: intake.data.body.originalText,
    optionId: routeOptionId, tokenFitEvidence: input.request.tokenFitEvidence,
    tokenCounterProfile: input.request.tokenCounterProfile,
    effectiveRouteBinding: input.source.effectiveRouteBinding,
    catalogValidUntilUtc: runtime.catalogValidUntilUtc,
    costModel: { ...profile.costModel, digest: profile.costModelDigest },
    expectedCostModelDigest: profile.costModelDigest,
    expectedCostModelRevision: profile.costModelRevision,
    expectedCatalogSnapshotId: profile.catalogSnapshotId,
    tariff: input.economicsSource.tariff,
    chargeRules: input.economicsSource.chargeRules,
    expectedBillingRouteDigest: input.economicsSource.tariff.billingRouteDigest,
    pricing: { nowUtc, dispatchMustFinishByUtc, maxTariffAgeMs,
      expectedBillingRouteDigest: input.economicsSource.tariff.billingRouteDigest },
  };
  const firstEconomics = deriveWorkByokBaselineCostEnvelopeV1(economicsInput);
  if (!firstEconomics.ok) throw new Error(`WORK_BYOK_BASELINE_ECONOMICS_${firstEconomics.stage}_${firstEconomics.reason}`);
  const baselineContract = sealWorkByokBaselineContractV1({
    ...contractBase, routeCostEvidenceDigest: firstEconomics.envelope.digest,
  }, intake.data.body.originalText);
  if (!baselineContract) throw new Error("WORK_BYOK_BASELINE_CONTRACT_ECONOMICS_BINDING_FAILED");
  const economics = deriveWorkByokBaselineCostEnvelopeV1({ ...economicsInput, baselineContract });
  if (!economics.ok || economics.envelope.digest !== firstEconomics.envelope.digest) {
    throw new Error("WORK_BYOK_BASELINE_ECONOMICS_REBIND_FAILED");
  }
  const command = buildWorkByokBaselineRouteCommandV1({
    identity: { routingJobId: claim.data.routingJobId, routeDecisionId: randomUUID(),
      routeBindingId: randomUUID(), leaseFence: claim.data.leaseFence },
    baselineContract, originalTaskText: intake.data.body.originalText,
    routeCostEnvelope: economics.envelope,
    effectiveRouteBinding: input.source.effectiveRouteBinding,
    tokenFitEvidence: input.request.tokenFitEvidence,
    tokenCounterProfile: input.request.tokenCounterProfile,
    routeProfile: authority.data.routeProfile,
    internalHolds: holds,
  });
  if (!command.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_COMMAND_${command.reason}`);
  return { baselineContract, costEnvelope: economics.envelope, command: command.command,
    routeBindingDigest: command.routeBindingDigest, routeDecisionDigest: command.routeDecisionDigest,
    dispatchMustFinishByUtc };
}

function ascii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
