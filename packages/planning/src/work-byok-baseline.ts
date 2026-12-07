import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { digestJson } from "@noitra/admission";
import {
  ByokRouteAuthoritySourceV1,
  ByokAllowedDataClassesV1,
  RouteAdmissionPinsV1,
  RouteNodeBindingV1,
  type RouteAdmissionPins,
  type RouteNodeBinding,
} from "@noitra/contracts/v1";
import {
  classifyProviderTextPromptV1,
  DataClassificationReceiptV1,
  ProviderTextPromptV1,
} from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const PositiveUnits = z.string().regex(/^[1-9][0-9]{0,23}$/);
const ResourceCeilingsV1 = z.array(z.strictObject({
  resource: z.enum(["provider_exposure_micros", "token", "request", "compute_ms"]),
  upperUnits: PositiveUnits,
})).length(4).refine((items) => {
  const expected = ["compute_ms", "provider_exposure_micros", "request", "token"];
  return items.every((item, index) => item.resource === expected[index]);
}, "All four held resource ceilings must appear exactly once in canonical order.");
const BaselineIdentityV1 = z.strictObject({
  workspaceId: z.uuid(),
  ownerId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  quoteId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
});

/**
 * A Work or War Soul BYOK raw arm is pinned to the submitted text and admitted provider route.
 * It intentionally contains no rendered amplification prompt and no credential.
 */
export const WorkByokBaselineContractBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["work", "war_soul"]),
  lane: z.literal("raw"),
  ...BaselineIdentityV1.shape,
  intakeDigest: Digest,
  originalTaskDigest: Digest,
  originalTaskBytes: z.number().int().min(1).max(16_384),
  routeAdmissionPins: RouteAdmissionPinsV1,
  routeAuthority: ByokRouteAuthoritySourceV1,
  credentialAllowedDataClasses: ByokAllowedDataClassesV1,
  classificationReceipt: DataClassificationReceiptV1,
  boundNode: RouteNodeBindingV1,
  tokenFitEvidenceDigest: Digest,
  routeCostEvidenceDigest: Digest,
  heldResourceCeilings: ResourceCeilingsV1,
  evaluatedAtUtc: z.iso.datetime(),
  dispatchMustFinishByUtc: z.iso.datetime(),
}).superRefine((contract, ctx) => {
  const pins = contract.routeAdmissionPins;
  const selection = pins.workRouteSelection;
  const baseline = pins.baseline;
  const authority = contract.routeAuthority;
  const node = contract.boundNode;
  const { digest: pinDigest, ...pinBody } = pins;
  const workSelectionMatches = contract.mode === "work" && pins.mode === "work"
    && selection?.kind === "byok_model" && authority.bindingId === selection.bindingId
    && authority.credentialHandle.id === selection.credentialHandleId
    && authority.credentialHandle.epoch === selection.credentialEpoch
    && authority.requestedModelId === selection.requestedModelId;
  const warSoulSelectionMatches = contract.mode === "war_soul" && pins.mode === "war_soul"
    && selection === undefined && authority.routeBinding.deploymentRevisionId === baseline?.deploymentRevisionId
    && authority.routeBinding.credentialHandleId === baseline?.credentialHandleId
    && authority.routeBinding.credentialEpoch === baseline?.credentialEpoch;
  if ((!workSelectionMatches && !warSoulSelectionMatches) || !baseline
    || digestJson(pinBody) !== pinDigest
    || authority.workspaceId !== contract.workspaceId || authority.ownerId !== contract.ownerId
    || authority.routeBinding.deploymentRevisionId !== baseline.deploymentRevisionId
    || authority.routeBinding.endpointConfigId !== baseline.endpointConfigId
    || authority.routeBinding.upstreamRouteId !== baseline.upstreamRouteId
    || authority.routeBinding.revisionProofDigest !== baseline.revisionProofDigest
    || authority.routeBinding.effectiveRegionScope !== baseline.effectiveRegionScope
    || authority.routeBinding.payerRef !== baseline.payerRef
    || authority.routeBinding.tariffRevisionId !== baseline.tariffRevisionId
    || authority.routeBinding.credentialHandleId !== baseline.credentialHandleId
    || authority.routeBinding.credentialEpoch !== baseline.credentialEpoch
    || authority.routeBinding.configDigest !== baseline.configDigest
    || authority.routeBinding.policyRevisionId !== baseline.policyRevisionId
    || authority.routeBinding.dataPolicyDigest !== baseline.dataPolicyDigest
    || authority.entitlement.id !== baseline.credentialEntitlementId
    || authority.entitlement.evidenceDigest !== baseline.entitlementEvidenceDigest) {
    ctx.addIssue({ code: "custom", path: ["routeAdmissionPins"], message: "The raw route must exactly match the quote's selected BYOK authority and credential epoch." });
  }
  if (node.executionKind !== "model" || node.credentialSourceKind !== "byok_entitlement"
    || node.grantRef !== authority.bindingId
    || node.operation !== authority.operation
    || node.credentialEpoch !== authority.credentialHandle.epoch
    || node.deploymentRevisionId !== authority.routeBinding.deploymentRevisionId
    || node.tariffRevisionId !== authority.routeBinding.tariffRevisionId
    || node.dataPolicyDigest !== authority.routeBinding.dataPolicyDigest
    || node.requiredDataClasses?.some((item) => !node.allowedDataClasses.includes(item))) {
    ctx.addIssue({ code: "custom", path: ["boundNode"], message: "The single raw model node must be authorized by the admitted BYOK route and classification." });
  }
  const consentedClasses = new Set<string>(contract.credentialAllowedDataClasses);
  if (node.allowedDataClasses.some((item) => !consentedClasses.has(item))
    || node.requiredDataClasses?.some((item) => !consentedClasses.has(item))) {
    ctx.addIssue({ code: "custom", path: ["credentialAllowedDataClasses"], message: "The raw route may send only data classes explicitly consented for this credential." });
  }
  if (contract.classificationReceipt.dataClassificationDigest !== node.dataClassificationDigest
    || contract.classificationReceipt.requiredDataClasses.some((item) => !node.requiredDataClasses?.includes(item))) {
    ctx.addIssue({ code: "custom", path: ["classificationReceipt"], message: "The baseline node must bind the complete task classification receipt." });
  }
  const start = Date.parse(contract.evaluatedAtUtc);
  const deadline = Date.parse(contract.dispatchMustFinishByUtc);
  if (!Number.isFinite(start) || !Number.isFinite(deadline) || deadline <= start) {
    ctx.addIssue({ code: "custom", path: ["dispatchMustFinishByUtc"], message: "The baseline dispatch deadline must follow evaluation time." });
  }
  if (Date.parse(authority.capturedAtUtc) > start) {
    ctx.addIssue({ code: "custom", path: ["routeAuthority"], message: "The route authority snapshot must be captured no later than route evaluation." });
  }
  if (Date.parse(authority.entitlement.validUntilUtc) <= deadline
    || Date.parse(node.deadlineUtc) !== deadline) {
    ctx.addIssue({ code: "custom", path: ["dispatchMustFinishByUtc"], message: "The pinned entitlement and single model node must remain valid through the complete dispatch deadline." });
  }
  const tokenCeiling = BigInt(contract.heldResourceCeilings.find((item) => item.resource === "token")!.upperUnits);
  if (tokenCeiling < BigInt(node.inputUpper ?? "0") + BigInt(node.outputUpper ?? "0")) {
    ctx.addIssue({ code: "custom", path: ["heldResourceCeilings"], message: "The held token ceiling must cover the pinned input and output upper bounds." });
  }
  if (contract.heldResourceCeilings.find((item) => item.resource === "request")!.upperUnits !== "1") {
    ctx.addIssue({ code: "custom", path: ["heldResourceCeilings"], message: "A raw baseline contract authorizes exactly one provider request." });
  }
});

export const WorkByokBaselineContractV1 = z.strictObject({
  ...WorkByokBaselineContractBodyV1.shape,
  digest: Digest,
});
export type WorkByokBaselineContract = z.infer<typeof WorkByokBaselineContractV1>;

/**
 * Seal a baseline only when the exact original task reproduces its digest and classification.
 * Evidence digests are references, not proofs; the routing source and fenced DB publication
 * must independently verify their full records and the currently held resource rows.
 */
export function sealWorkByokBaselineContractV1(value: unknown, originalTaskText: unknown): WorkByokBaselineContract | null {
  const parsed = WorkByokBaselineContractBodyV1.safeParse(value);
  if (!parsed.success || typeof originalTaskText !== "string") return null;
  const bytes = Buffer.from(originalTaskText, "utf8");
  if (bytes.byteLength !== parsed.data.originalTaskBytes || bytes.byteLength > 16_384
    || createHash("sha256").update(bytes).digest("hex") !== parsed.data.originalTaskDigest) return null;
  const classification = classifyProviderTextPromptV1({
    systemText: null,
    messages: [{ role: "user", content: originalTaskText }],
  });
  if (!classification.ok || classification.apiSurface !== null
    || digestJson(classification.receipt) !== digestJson(parsed.data.classificationReceipt)) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

/** Verify this handoff against the stored task; this alone never authorizes provider dispatch. */
export function verifyWorkByokBaselineContractV1(value: unknown, originalTaskText: unknown): WorkByokBaselineContract | null {
  const parsed = WorkByokBaselineContractV1.safeParse(value);
  if (!parsed.success || typeof originalTaskText !== "string") return null;
  const { digest, ...body } = parsed.data;
  if (digestJson(body) !== digest) return null;
  return sealWorkByokBaselineContractV1(body, originalTaskText);
}

/**
 * Build the only permitted raw Work request prompt: the exact submitted task as one
 * user message, with no planner, context pack, system prompt, or amplification steps.
 */
export function buildWorkByokBaselinePromptV1(input: {
  contract: unknown;
  originalTaskText: unknown;
}): z.infer<typeof ProviderTextPromptV1> | null {
  const contract = verifyWorkByokBaselineContractV1(input.contract, input.originalTaskText);
  if (!contract || typeof input.originalTaskText !== "string") return null;
  const prompt = ProviderTextPromptV1.safeParse({
    systemText: null,
    messages: [{ role: "user", content: input.originalTaskText }],
  });
  if (!prompt.success) return null;
  const classification = classifyProviderTextPromptV1(prompt.data);
  if (!classification.ok || classification.apiSurface !== null
    || digestJson(classification.receipt) !== digestJson(contract.classificationReceipt)) return null;
  return prompt.data;
}

export type WorkByokBaselineIdentity = z.infer<typeof BaselineIdentityV1>;
export type WorkByokBaselineRoutePins = RouteAdmissionPins;
export type WorkByokBaselineNodeBinding = RouteNodeBinding;
