import { Buffer } from "node:buffer";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  EffectiveRouteBindingV1,
  RouteBindingBodyV1,
  RouteBoundResourceV1,
} from "@noitra/contracts/v1";
import { ExecutionTokenFitEvidenceV2, TokenCounterProfileV2, WorkByokBaselineCostEnvelopeV1 } from "@noitra/contracts/v2";
import { routeAllocationSetDigestV1, sealRouteBindingV1, verifyRouteBindingV1 } from "./binding.js";
import { verifyWorkByokBaselineEconomicsBindingV1 } from "./work-byok-baseline-economics.js";
import { WorkByokBaselineContractV1, verifyWorkByokBaselineContractV1 } from "./work-byok-baseline.js";
import { validatePinnedRouteProfileV1 } from "./route-profile.js";
import { verifyWorkByokBaselineCostEnvelopeV1 } from "@noitra/execution";
import { z } from "zod";

const Uuid = z.uuid();
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const RouteIdentityV1 = z.strictObject({
  routingJobId: Uuid,
  routeDecisionId: Uuid,
  routeBindingId: Uuid,
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
});

const BaselineDecisionInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["work", "war_soul"]),
  lane: z.literal("raw"),
  runId: Uuid,
  laneId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  quoteId: Uuid,
  baselineContract: WorkByokBaselineContractV1,
  effectiveRouteBinding: EffectiveRouteBindingV1,
  tokenFitEvidence: ExecutionTokenFitEvidenceV2,
  tokenCounterProfile: TokenCounterProfileV2,
  costEnvelope: WorkByokBaselineCostEnvelopeV1,
  intakeDigest: Digest,
  originalTaskDigest: Digest,
  policyRevisionId: Uuid,
  catalogSnapshotId: Uuid,
  catalogDigest: Digest,
  costModelRevisionId: Uuid,
  costModelRevision: z.string().min(1).max(128),
  costModelDigest: Digest,
  baselineContractDigest: Digest,
  routeAdmissionPinsDigest: Digest,
  routeCostEnvelopeDigest: Digest,
  tokenFitEvidenceDigest: Digest,
  effectiveRouteBindingDigest: Digest,
  routeOptionId: z.string().min(1).max(128),
  nodeId: z.string().min(1).max(128),
  allocationSetDigest: Digest,
  evaluatedAtUtc: z.iso.datetime(),
});

const BaselineDecisionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  decisionKind: z.literal("baseline"),
  status: z.literal("selected"),
  reasonCode: z.literal("PINNED_BYOK_BASELINE"),
  selectionBasis: z.literal("pinned_baseline"),
  inputDigest: Digest,
  baselineContractDigest: Digest,
  routeCostEnvelopeDigest: Digest,
  effectiveRouteBindingDigest: Digest,
  routeOptionId: z.string().min(1).max(128),
  nodeId: z.string().min(1).max(128),
  digest: Digest,
});

const PersistWorkByokBaselineRouteCommandV1 = z.strictObject({
  schemaVersion: z.literal(1),
  routingJobId: Uuid,
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  planDecisionId: z.null(),
  planCandidateId: z.null(),
  planDigest: z.null(),
  routeDecisionId: Uuid,
  routeBindingId: Uuid,
  mode: z.enum(["work", "war_soul"]),
  laneKind: z.literal("raw"),
  decisionKind: z.literal("baseline"),
  status: z.literal("selected"),
  selectionBasis: z.literal("pinned_baseline"),
  policyRevisionId: Uuid,
  catalogSnapshotId: Uuid,
  catalogDigest: Digest,
  costModelRevisionId: Uuid,
  costModelRevision: z.string().min(1).max(128),
  baselineContractDigest: Digest,
  routeCostEnvelopeDigest: Digest,
  effectiveRouteBindingDigest: Digest,
  decisionInput: BaselineDecisionInputV1,
  decisionBody: BaselineDecisionBodyV1,
  canonicalInputBase64: z.string().min(4).max(262_144),
  canonicalDecisionBase64: z.string().min(4).max(131_072),
  canonicalDecisionDigestBodyBase64: z.string().min(4).max(131_072),
  inputDigest: Digest,
  decisionDigest: Digest,
  routeDecisionDigest: Digest,
  bindingBody: z.record(z.string(), z.unknown()),
  canonicalBindingBase64: z.string().min(4).max(131_072),
  canonicalAllocationSetBase64: z.string().min(4).max(131_072),
  bindingDigest: Digest,
  allocationSetDigest: Digest,
  allocations: z.array(RouteBoundResourceV1).length(4),
  baselineContract: z.record(z.string(), z.unknown()),
  canonicalBaselineContractBodyBase64: z.string().min(4).max(262_144),
  routeCostEnvelope: WorkByokBaselineCostEnvelopeV1,
  canonicalRouteCostEnvelopeBodyBase64: z.string().min(4).max(131_072),
}).superRefine((command, ctx) => {
  if (command.inputDigest !== digestJson(command.decisionInput)
    || command.decisionBody.inputDigest !== command.inputDigest
    || command.decisionBody.digest !== command.routeDecisionDigest
    || command.decisionInput.runId !== command.runId || command.decisionInput.laneId !== command.laneId
    || command.decisionInput.stageGeneration !== command.stageGeneration
    || command.decisionInput.baselineContractDigest !== command.baselineContractDigest
    || command.decisionInput.routeCostEnvelopeDigest !== command.routeCostEnvelopeDigest
    || command.decisionInput.effectiveRouteBindingDigest !== command.effectiveRouteBindingDigest
    || command.decisionInput.routeCostEnvelopeDigest !== command.routeCostEnvelope.digest
    || command.decisionInput.tokenFitEvidenceDigest !== command.routeCostEnvelope.tokenFitEvidenceDigest
    || command.decisionInput.originalTaskDigest !== command.routeCostEnvelope.originalTaskDigest
    || command.decisionInput.allocationSetDigest !== command.allocationSetDigest
    || command.decisionDigest !== digestJson(command.decisionBody)
    || command.decisionBody.baselineContractDigest !== command.baselineContractDigest
    || command.decisionBody.routeCostEnvelopeDigest !== command.routeCostEnvelopeDigest
    || command.decisionBody.effectiveRouteBindingDigest !== command.effectiveRouteBindingDigest
    || command.routeDecisionDigest !== command.bindingBody.routeDecisionDigest
    || command.bindingDigest !== digestJson(command.bindingBody)
    || command.allocationSetDigest !== command.bindingBody.allocationSetDigest
    || command.allocationSetDigest !== routeAllocationSetDigestV1({ tokensAndCharges: command.allocations })
    || command.canonicalInputBase64 !== base64(command.decisionInput)
    || command.canonicalDecisionBase64 !== base64(command.decisionBody)
    || command.canonicalDecisionDigestBodyBase64 !== base64(withoutDigest(command.decisionBody))
    || command.canonicalBindingBase64 !== base64(command.bindingBody)
    || command.canonicalAllocationSetBase64 !== base64({ schemaVersion: 1, tokensAndCharges: command.allocations })
    || command.canonicalBaselineContractBodyBase64 !== base64(withoutDigest(command.baselineContract as { digest: string }))
    || command.canonicalRouteCostEnvelopeBodyBase64 !== base64(withoutDigest(command.routeCostEnvelope))) {
    ctx.addIssue({ code: "custom", message: "Work/raw publication digests must match their canonical route decision, binding, and internal allocations." });
  }
});

export type WorkByokBaselineRouteCommandResultV1 =
  | { ok: false; reason: "IDENTITY_INVALID" | "BASELINE_INVALID" | "COST_ENVELOPE_INVALID" | "ROUTE_PROFILE_INVALID" | "ROUTE_PROFILE_PIN_MISMATCH" | "EFFECTIVE_BINDING_INVALID" | "EFFECTIVE_BINDING_MISMATCH" | "INTERNAL_HOLDS_INVALID" | "ESTIMATE_EXCEEDS_INTERNAL_EXPOSURE_HOLD" | "BINDING_INVALID" | "COMMAND_INVALID" }
  | { ok: true; command: z.infer<typeof PersistWorkByokBaselineRouteCommandV1>; routeBindingDigest: string; routeDecisionDigest: string };

/** Prepare a plan-free, single-model-node Work/raw publication command. */
export function buildWorkByokBaselineRouteCommandV1(input: {
  identity: unknown;
  baselineContract: unknown;
  originalTaskText: unknown;
  routeCostEnvelope: unknown;
  effectiveRouteBinding: unknown;
  tokenFitEvidence: unknown;
  tokenCounterProfile: unknown;
  routeProfile: unknown;
  internalHolds: unknown;
}): WorkByokBaselineRouteCommandResultV1 {
  const identity = RouteIdentityV1.safeParse(input.identity);
  if (!identity.success) return { ok: false, reason: "IDENTITY_INVALID" };
  const baseline = verifyWorkByokBaselineContractV1(input.baselineContract, input.originalTaskText);
  if (!baseline) return { ok: false, reason: "BASELINE_INVALID" };
  const linkedEconomics = verifyWorkByokBaselineEconomicsBindingV1({
    baselineContract: baseline,
    originalTaskText: input.originalTaskText,
    envelope: input.routeCostEnvelope,
  });
  const costEnvelope = WorkByokBaselineCostEnvelopeV1.safeParse(input.routeCostEnvelope);
  if (!linkedEconomics || !costEnvelope.success
    || !verifyWorkByokBaselineCostEnvelopeV1(costEnvelope.data)) return { ok: false, reason: "COST_ENVELOPE_INVALID" };

  const profile = validatePinnedRouteProfileV1(input.routeProfile);
  if (!profile.ok) return { ok: false, reason: "ROUTE_PROFILE_INVALID" };
  const pins = baseline.routeAdmissionPins;
  const routeAuthority = baseline.routeAuthority;
  const selected = pins.workRouteSelection;
  const modeSelectionMatches = baseline.mode === "work"
    ? pins.mode === "work" && selected?.kind === "byok_model"
    : pins.mode === "war_soul" && selected === undefined;
  if (!modeSelectionMatches
    || profile.profile.policyRevisionId !== pins.routingPolicyRevisionId
    || profile.profile.catalogSnapshotId !== pins.catalogSnapshotId
    || profile.profile.costModelRevisionId !== pins.costModelRevisionId
    || profile.profile.costModelRevision !== costEnvelope.data.costModelRevision
    || profile.profile.costModelDigest !== costEnvelope.data.costModelDigest
    || profile.profile.catalogSnapshotId !== costEnvelope.data.catalogSnapshotId
    || profile.profile.dataPolicyDigest !== routeAuthority.routeBinding.dataPolicyDigest
    || profile.profile.policyRevisionId !== routeAuthority.routeBinding.policyRevisionId
    || Date.parse(profile.profile.catalogPublishedAtUtc) > Date.parse(costEnvelope.data.evaluatedAtUtc)
    || Date.parse(profile.profile.catalogExpiresAtUtc) <= Date.parse(costEnvelope.data.dispatchMustFinishByUtc)) {
    return { ok: false, reason: "ROUTE_PROFILE_PIN_MISMATCH" };
  }

  const effective = EffectiveRouteBindingV1.safeParse(input.effectiveRouteBinding);
  if (!effective.success) return { ok: false, reason: "EFFECTIVE_BINDING_INVALID" };
  const tokenFitEvidence = ExecutionTokenFitEvidenceV2.safeParse(input.tokenFitEvidence);
  const tokenCounterProfile = TokenCounterProfileV2.safeParse(input.tokenCounterProfile);
  if (!tokenFitEvidence.success || !tokenCounterProfile.success
    || tokenFitEvidence.data.digest !== costEnvelope.data.tokenFitEvidenceDigest
    || tokenFitEvidence.data.profileDigest !== digestJson(tokenCounterProfile.data)
    || tokenFitEvidence.data.modalityProfileDigest !== tokenCounterProfile.data.modalityProfileDigest) {
    return { ok: false, reason: "COST_ENVELOPE_INVALID" };
  }
  const bindingDigest = digestJson(effective.data);
  const pin = routeAuthority.routeBinding;
  if (bindingDigest !== costEnvelope.data.effectiveRouteBindingDigest
    || effective.data.deploymentRevisionId !== costEnvelope.data.deploymentRevisionId
    || effective.data.deploymentRevisionId !== pin.deploymentRevisionId
    || effective.data.endpointConfigId !== pin.endpointConfigId
    || effective.data.upstreamRouteId !== pin.upstreamRouteId
    || effective.data.effectiveRegionScope !== pin.effectiveRegionScope
    || effective.data.payerRef !== pin.payerRef
    || effective.data.tariffRevisionId !== pin.tariffRevisionId
    || effective.data.credentialHandleId !== routeAuthority.credentialHandle.id
    || effective.data.credentialEpoch !== routeAuthority.credentialHandle.epoch
    || effective.data.configDigest !== pin.configDigest
    || effective.data.policyRevisionId !== pin.policyRevisionId
    || effective.data.dataPolicyDigest !== pin.dataPolicyDigest) {
    return { ok: false, reason: "EFFECTIVE_BINDING_MISMATCH" };
  }

  const holds = z.array(RouteBoundResourceV1).length(4).safeParse(input.internalHolds);
  if (!holds.success) return { ok: false, reason: "INTERNAL_HOLDS_INVALID" };
  const expected = baseline.heldResourceCeilings;
  const sortedHolds = [...holds.data].sort((a, b) => ascii(`${a.accountRef}\0${a.resource}\0${a.windowRef}`, `${b.accountRef}\0${b.resource}\0${b.windowRef}`));
  const expectedByResource = new Map<string, string>(expected.map((line) => [line.resource, line.upperUnits]));
  if (new Set(sortedHolds.map((line) => line.resource)).size !== 4
    || sortedHolds.some((line) => expectedByResource.get(line.resource) !== line.upper
      || line.nodeAllocations.length !== 1 || line.nodeAllocations[0]!.nodeId !== baseline.boundNode.nodeId
      || line.nodeAllocations[0]!.upper !== line.upper)
    || sortedHolds.some((line, index) => index > 0
      && ascii(`${sortedHolds[index - 1]!.accountRef}\0${sortedHolds[index - 1]!.resource}\0${sortedHolds[index - 1]!.windowRef}`,
        `${line.accountRef}\0${line.resource}\0${line.windowRef}`) >= 0)) {
    return { ok: false, reason: "INTERNAL_HOLDS_INVALID" };
  }
  const internalExposure = expectedByResource.get("provider_exposure_micros");
  if (internalExposure === undefined
    || BigInt(costEnvelope.data.estimatedProviderCostUsdMicros) > BigInt(internalExposure)) {
    return { ok: false, reason: "ESTIMATE_EXCEEDS_INTERNAL_EXPOSURE_HOLD" };
  }

  const allocationSetDigest = routeAllocationSetDigestV1({ tokensAndCharges: sortedHolds });
  const decisionInput = BaselineDecisionInputV1.parse({
    schemaVersion: 1,
    mode: baseline.mode,
    lane: "raw",
    runId: baseline.runId,
    laneId: baseline.laneId,
    stageGeneration: baseline.stageGeneration,
    quoteId: baseline.quoteId,
    baselineContract: baseline,
    effectiveRouteBinding: effective.data,
    tokenFitEvidence: tokenFitEvidence.data,
    tokenCounterProfile: tokenCounterProfile.data,
    costEnvelope: costEnvelope.data,
    intakeDigest: baseline.intakeDigest,
    originalTaskDigest: baseline.originalTaskDigest,
    policyRevisionId: profile.profile.policyRevisionId,
    catalogSnapshotId: profile.profile.catalogSnapshotId,
    catalogDigest: profile.profile.catalogDigest,
    costModelRevisionId: profile.profile.costModelRevisionId,
    costModelRevision: profile.profile.costModelRevision,
    costModelDigest: profile.profile.costModelDigest,
    baselineContractDigest: baseline.digest,
    routeAdmissionPinsDigest: baseline.routeAdmissionPins.digest,
    routeCostEnvelopeDigest: costEnvelope.data.digest,
    tokenFitEvidenceDigest: costEnvelope.data.tokenFitEvidenceDigest,
    effectiveRouteBindingDigest: bindingDigest,
    routeOptionId: baseline.boundNode.routeOptionId,
    nodeId: baseline.boundNode.nodeId,
    allocationSetDigest,
    evaluatedAtUtc: costEnvelope.data.evaluatedAtUtc,
  });
  const inputDigest = digestJson(decisionInput);
  const decisionBodyWithoutDigest = BaselineDecisionBodyV1.omit({ digest: true }).parse({
    schemaVersion: 1,
    decisionKind: "baseline",
    status: "selected",
    reasonCode: "PINNED_BYOK_BASELINE",
    selectionBasis: "pinned_baseline",
    inputDigest,
    baselineContractDigest: baseline.digest,
    routeCostEnvelopeDigest: costEnvelope.data.digest,
    effectiveRouteBindingDigest: bindingDigest,
    routeOptionId: baseline.boundNode.routeOptionId,
    nodeId: baseline.boundNode.nodeId,
  });
  const routeDecisionDigest = digestJson(decisionBodyWithoutDigest);
  const decisionBody = BaselineDecisionBodyV1.parse({ ...decisionBodyWithoutDigest, digest: routeDecisionDigest });
  const bindingBodyWithoutDigest = RouteBindingBodyV1.safeParse({
    schemaVersion: 1,
    mode: baseline.mode,
    lane: "raw",
    intakeDigest: baseline.intakeDigest,
    dataPolicyDigest: baseline.boundNode.dataPolicyDigest,
    dataClassificationDigest: baseline.classificationReceipt.dataClassificationDigest,
    requiredDataClasses: baseline.classificationReceipt.requiredDataClasses,
    baselineContractDigest: baseline.digest,
    catalogDigest: profile.profile.catalogDigest,
    routeDecisionDigest,
    policyRevision: profile.profile.policyRevision,
    costModelRevision: profile.profile.costModelRevision,
    qualityEvidenceRefs: [],
    selectionBasis: "pinned_baseline",
    stageGeneration: baseline.stageGeneration,
    allocationSetDigest,
    tokensAndCharges: sortedHolds,
    nodes: [baseline.boundNode],
  });
  if (!bindingBodyWithoutDigest.success) return { ok: false, reason: "BINDING_INVALID" };
  const binding = sealRouteBindingV1(bindingBodyWithoutDigest.data);
  const verifiedBinding = binding ? verifyRouteBindingV1(binding) : null;
  if (!verifiedBinding) return { ok: false, reason: "BINDING_INVALID" };

  const command = PersistWorkByokBaselineRouteCommandV1.safeParse({
    schemaVersion: 1,
    routingJobId: identity.data.routingJobId,
    leaseFence: identity.data.leaseFence,
    workspaceId: baseline.workspaceId,
    runId: baseline.runId,
    laneId: baseline.laneId,
    stageGeneration: baseline.stageGeneration,
    planDecisionId: null,
    planCandidateId: null,
    planDigest: null,
    routeDecisionId: identity.data.routeDecisionId,
    routeBindingId: identity.data.routeBindingId,
    mode: baseline.mode,
    laneKind: "raw",
    decisionKind: "baseline",
    status: "selected",
    selectionBasis: "pinned_baseline",
    policyRevisionId: profile.profile.policyRevisionId,
    catalogSnapshotId: profile.profile.catalogSnapshotId,
    catalogDigest: profile.profile.catalogDigest,
    costModelRevisionId: profile.profile.costModelRevisionId,
    costModelRevision: profile.profile.costModelRevision,
    baselineContractDigest: baseline.digest,
    routeCostEnvelopeDigest: costEnvelope.data.digest,
    effectiveRouteBindingDigest: bindingDigest,
    decisionInput,
    decisionBody,
    canonicalInputBase64: base64(decisionInput),
    canonicalDecisionBase64: base64(decisionBody),
    canonicalDecisionDigestBodyBase64: base64(withoutDigest(decisionBody)),
    inputDigest,
    decisionDigest: digestJson(decisionBody),
    routeDecisionDigest,
    bindingBody: withoutDigest(verifiedBinding),
    canonicalBindingBase64: base64(withoutDigest(verifiedBinding)),
    canonicalAllocationSetBase64: base64({ schemaVersion: 1, tokensAndCharges: sortedHolds }),
    bindingDigest: verifiedBinding.digest,
    allocationSetDigest,
    allocations: sortedHolds,
    baselineContract: baseline,
    canonicalBaselineContractBodyBase64: base64(withoutDigest(baseline)),
    routeCostEnvelope: costEnvelope.data,
    canonicalRouteCostEnvelopeBodyBase64: base64(withoutDigest(costEnvelope.data)),
  });
  if (!command.success) return { ok: false, reason: "COMMAND_INVALID" };
  return { ok: true, command: command.data, routeBindingDigest: verifiedBinding.digest, routeDecisionDigest };
}

function base64(value: unknown): string {
  return Buffer.from(canonicalJson(value), "utf8").toString("base64");
}

function withoutDigest<T extends { digest: string }>(value: T): Omit<T, "digest"> {
  const { digest: _digest, ...body } = value;
  return body;
}

function ascii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
