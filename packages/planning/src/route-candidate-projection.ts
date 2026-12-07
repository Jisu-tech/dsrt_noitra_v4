import { digestJson } from "@noitra/admission";
import {
  ByokRouteAuthoritySourceV1,
  RouteAdmissionPinsBodyV1,
  EffectiveRouteBindingV1,
  ManagedPoolGrantCurrentSourceV1,
  CredentialEntitlementV1,
  RegistryEndpointConfigV1,
  TariffChargeRulesV1,
  TariffRevisionV1,
  DeploymentRevisionV1,
  CapabilityRevisionV1,
  PlanCandidateV1,
  MODEL_GENERATE_OPERATION_V1,
} from "@noitra/contracts/v1";
import { RouteQualificationV1 } from "./route-search.js";
import { resolveModelRouteLimitsV1 } from "./model-route-limits.js";
import { RouteCostModelV1 } from "@noitra/contracts/v1";
import { FutureInputPromptByteBoundV1 } from "@noitra/contracts/v2";
import { ProviderTextPromptV1, buildFutureInputClassificationEnvelopeV1, classifyProviderTextPromptV1 } from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/);
const Mode = z.enum(["work", "war_soul", "war_noitra"]);
const Lane = z.enum(["soul", "noitra"]);

export function managedPoolGrantAuthorizationAllowedV1(input: {
  mode: "work" | "war_soul" | "war_noitra";
  workRouteSelectionKind: "byok_model" | null;
}): boolean {
  return input.mode !== "work" || input.workRouteSelectionKind !== "byok_model";
}
const RouteSourceV1 = z.strictObject({
  deployment: DeploymentRevisionV1,
  endpointConfig: RegistryEndpointConfigV1,
  capabilityRevision: CapabilityRevisionV1,
  tariffRevision: TariffRevisionV1,
  chargeRules: TariffChargeRulesV1,
  control: z.strictObject({ deploymentRevisionId: z.uuid(), enabled: z.boolean(), epoch: z.number().int().min(1) }),
  health: z.strictObject({ deploymentRevisionId: z.uuid(), state: z.enum(["healthy", "degraded", "unavailable", "unknown"]),
    reasonCode: z.string().nullable(), observedAtUtc: z.iso.datetime(), validUntilUtc: z.iso.datetime() }).nullable(),
  partition: z.strictObject({ providerId: z.uuid(), partitionId: z.uuid(), partitionDigest: Digest,
    selectionState: z.enum(["eligible", "candidate", "excluded"]), exclusionCode: z.string().nullable() }),
  managedGrants: z.array(ManagedPoolGrantCurrentSourceV1).max(128),
  byokBindings: z.array(EffectiveRouteBindingV1).max(128),
  byokEntitlements: z.array(CredentialEntitlementV1).max(128),
  byokCredentialPermissions: z.array(z.strictObject({ schemaVersion: z.literal(1), credentialHandleId: z.uuid(),
    credentialEpoch: z.string(), allowedDataClasses: z.array(z.string()) })).max(1),
  qualifications: z.array(RouteQualificationV1).max(256),
});

export type RouteCandidateProjectionV1 = {
  nodeId: string;
  promptDigest: string;
  dataClassificationDigest: string;
  futureInputBoundDigest: string | null;
  deploymentRevisionId: string;
  providerId: string;
  modelRequestId: string;
  routeRevision: string;
  adapterRevision: string | null;
  endpointConfigId: string;
  endpointOrigin: string;
  allowedPathPrefixes: string[];
  routeControlEpoch: number;
  capabilityRevisionId: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  operation: string | null;
  effectiveRouteBinding: z.infer<typeof EffectiveRouteBindingV1> | null;
  effectiveRouteBindingDigest: string | null;
  authorization: Array<{ kind: "byok_entitlement" | "managed_pool_grant"; reference: string; epoch: string;
    payerRef: string; allowedDataClasses: string[]; validUntilUtc: string }>;
  qualifications: Array<z.infer<typeof RouteQualificationV1>>;
  status: "source_candidate" | "excluded";
  reasonCodes: string[];
};

export type RouteCandidateProjectionResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "SOURCE_INVALID" | "PROFILE_INVALID" | "PLAN_PIN_MISMATCH" | "TIME_WINDOW_INVALID" }
  | { ok: true; candidates: RouteCandidateProjectionV1[] };

/**
 * Resolve source-backed route facts for each model node. These candidates are deliberately
 * not RouteOption values: calibrated request-fit receipts and complete tariff envelopes are
 * still required before V2 route search can grant eligibility.
 */
export function projectVerifiedRouteCandidatesV1(input: {
  source: unknown;
  plan: unknown;
  costModel: unknown;
  byokAuthority: unknown;
  admissionPins: unknown;
  workspaceId: string;
  nodePrompts: Array<{ nodeId: string; prompt: unknown }>;
  futureInputBounds?: Array<{ nodeId: string; bound: unknown }>;
  mode: "work" | "war_soul" | "war_noitra";
  lane: "soul" | "noitra";
  dataPolicyDigest: string;
  taskStratumDigest: string;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
}): RouteCandidateProjectionResultV1 {
  const plan = PlanCandidateV1.safeParse(input.plan);
  const costModel = RouteCostModelV1.safeParse(input.costModel);
  const byok = ByokRouteAuthoritySourceV1.safeParse(input.byokAuthority);
  const admissionPins = RouteAdmissionPinsBodyV1.safeParse(input.admissionPins);
  const routes = z.array(RouteSourceV1).max(1024).safeParse(input.source);
  const prompts = z.array(z.strictObject({ nodeId: Identifier, prompt: ProviderTextPromptV1 })).max(16).safeParse(input.nodePrompts);
  const futureBounds = z.array(z.strictObject({ nodeId: Identifier, bound: FutureInputPromptByteBoundV1 })).max(16)
    .safeParse(input.futureInputBounds ?? []);
  if (!plan.success || !costModel.success || !admissionPins.success || !prompts.success || !futureBounds.success
    || !Digest.safeParse(input.dataPolicyDigest).success
    || !Digest.safeParse(input.taskStratumDigest).success || !z.uuid().safeParse(input.workspaceId).success
    || !Mode.safeParse(input.mode).success || !Lane.safeParse(input.lane).success
    || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !z.iso.datetime().safeParse(input.dispatchDeadlineUtc).success) return { ok: false, reason: "INPUT_INVALID" };
  if (!routes.success) return { ok: false, reason: "SOURCE_INVALID" };
  const { digest: costModelDigest, ...costModelBody } = costModel.data;
  if (digestJson(costModelBody) !== costModelDigest
    || Date.parse(costModel.data.observedAtUtc) > Date.parse(input.evaluatedAtUtc)
    || Date.parse(costModel.data.validUntilUtc) <= Date.parse(input.dispatchDeadlineUtc)) {
    return { ok: false, reason: "PROFILE_INVALID" };
  }
  if (plan.data.body.mode !== input.mode || plan.data.body.lane !== input.lane
    || costModel.data.catalogSnapshotId !== admissionPins.data.catalogSnapshotId
    || admissionPins.data.mode !== input.mode
    || Date.parse(input.dispatchDeadlineUtc) < Date.parse(input.evaluatedAtUtc)) {
    return { ok: false, reason: "PLAN_PIN_MISMATCH" };
  }
  const workByokSelection = admissionPins.data.mode === "work"
    && admissionPins.data.workRouteSelection?.kind === "byok_model"
    ? admissionPins.data.workRouteSelection : null;
  const byokRequired = input.mode === "war_soul" || input.mode === "war_noitra" || workByokSelection !== null;
  if (byokRequired) {
    if (!byok.success || byok.data.routeBinding.dataPolicyDigest !== input.dataPolicyDigest) {
      return { ok: false, reason: "PROFILE_INVALID" };
    }
    if (workByokSelection && (byok.data.bindingId !== workByokSelection.bindingId
      || byok.data.requestedModelId !== workByokSelection.requestedModelId
      || byok.data.credentialHandle.id !== workByokSelection.credentialHandleId
      || byok.data.credentialHandle.epoch !== workByokSelection.credentialEpoch)) {
      return { ok: false, reason: "PROFILE_INVALID" };
    }
  } else if (input.byokAuthority !== null) return { ok: false, reason: "PROFILE_INVALID" };
  if (byok.success && (byok.data.routeBinding.deploymentRevisionId !== admissionPins.data.baseline?.deploymentRevisionId
    || byok.data.routeBinding.configDigest !== admissionPins.data.baseline?.configDigest
    || byok.data.routeBinding.tariffRevisionId !== admissionPins.data.baseline?.tariffRevisionId
    || byok.data.routeBinding.payerRef !== admissionPins.data.baseline?.payerRef
    || byok.data.routeBinding.revisionProofDigest !== admissionPins.data.baseline?.revisionProofDigest
    || byok.data.credentialHandle.id !== admissionPins.data.baseline?.credentialHandleId
    || byok.data.credentialHandle.epoch !== admissionPins.data.baseline?.credentialEpoch)) {
    return { ok: false, reason: "PROFILE_INVALID" };
  }

  const candidates: RouteCandidateProjectionV1[] = [];
  const modelNodeIds = plan.data.body.nodes.filter((item) => item.kind === "generate").map((item) => item.id).sort();
  const promptNodeIds = prompts.data.map((item) => item.nodeId).sort();
  const futureNodeIds = futureBounds.data.map((item) => item.nodeId).sort();
  if (new Set(promptNodeIds).size !== promptNodeIds.length || new Set(futureNodeIds).size !== futureNodeIds.length
    || new Set([...promptNodeIds, ...futureNodeIds]).size !== modelNodeIds.length
    || JSON.stringify([...promptNodeIds, ...futureNodeIds].sort()) !== JSON.stringify(modelNodeIds)
    || promptNodeIds.some((id) => futureNodeIds.includes(id))) return { ok: false, reason: "PROFILE_INVALID" };
  const classifications = new Map<string, {
    digest: string; requiredDataClasses: string[]; futureInputBoundDigest: string | null; promptDigest: string;
  }>();
  for (const { nodeId, prompt } of prompts.data) {
    const node = plan.data.body.nodes.find((item) => item.id === nodeId);
    const classification = classifyProviderTextPromptV1(prompt);
    if (!node || node.inputs.some((item) => item.kind === "edge") || !classification.ok || classification.apiSurface !== null) {
      return { ok: false, reason: "PROFILE_INVALID" };
    }
    classifications.set(nodeId, { digest: classification.receipt.dataClassificationDigest,
      requiredDataClasses: classification.receipt.requiredDataClasses, futureInputBoundDigest: null,
      promptDigest: digestJson(prompt) });
  }
  for (const { nodeId, bound } of futureBounds.data) {
    const node = plan.data.body.nodes.find((item) => item.id === nodeId);
    const envelope = buildFutureInputClassificationEnvelopeV1(bound);
    if (!node || node.kind !== "generate" || !node.inputs.some((item) => item.kind === "edge")
      || bound.candidateDigest !== plan.data.digest || bound.nodeId !== nodeId || !envelope) {
      return { ok: false, reason: "PROFILE_INVALID" };
    }
    classifications.set(nodeId, { digest: envelope.digest, requiredDataClasses: envelope.requiredDataClasses,
      futureInputBoundDigest: bound.digest, promptDigest: bound.fixedInputPromptDigest });
  }
  for (const node of plan.data.body.nodes.filter((item) => item.kind === "generate")) {
    const classification = classifications.get(node.id);
    if (!classification) return { ok: false, reason: "PROFILE_INVALID" };
    const requiredOperation = MODEL_GENERATE_OPERATION_V1;
    const requiredDataClasses = classification.requiredDataClasses;
    for (const route of routes.data) {
      const deployment = route.deployment;
      const reasons = new Set<string>();
      const end = Date.parse(input.dispatchDeadlineUtc);
      if (deployment.lifecycleState !== "active" || Date.parse(deployment.observedAtUtc) > Date.parse(input.evaluatedAtUtc)
        || Date.parse(deployment.validUntilUtc) <= end) reasons.add("DEPLOYMENT_NOT_CURRENT");
      if (route.endpointConfig.approvalState !== "approved" || route.endpointConfig.providerId !== deployment.providerId
        || route.endpointConfig.configKey !== deployment.endpointConfigId || route.endpointConfig.surfaceId !== deployment.surfaceId) reasons.add("ENDPOINT_NOT_APPROVED");
      if (!route.control.enabled || route.control.deploymentRevisionId !== deployment.id) reasons.add("ROUTE_DISABLED");
      if (route.partition.selectionState !== "eligible") reasons.add(route.partition.exclusionCode ?? "PARTITION_NOT_ELIGIBLE");
      if (route.health === null || route.health.state !== "healthy" || Date.parse(route.health.observedAtUtc) > Date.parse(input.evaluatedAtUtc)
        || Date.parse(route.health.validUntilUtc) <= end) reasons.add("ROUTE_HEALTH_NOT_CURRENT");
      if (deployment.policyRevisionId !== admissionPins.data.routingPolicyRevisionId
        || route.capabilityRevision.deploymentRevisionId !== deployment.id
        || route.capabilityRevision.policyRevisionId !== deployment.policyRevisionId
        || node.capabilityRequirementIds.some((required) => !route.capabilityRevision.assertions.some((assertion) =>
          assertion.capabilityId === required && assertion.status === "supported"))) reasons.add("CAPABILITY_PIN_MISMATCH");
      const limits = resolveModelRouteLimitsV1({ capabilityRevision: route.capabilityRevision, expectedDeploymentRevisionId: deployment.id,
        evaluatedAtUtc: input.evaluatedAtUtc, dispatchDeadlineUtc: input.dispatchDeadlineUtc });
      if (!limits.ok) reasons.add(limits.reason);
      if (route.tariffRevision.deploymentRevisionId !== deployment.id || route.tariffRevision.state !== "active"
        || route.tariffRevision.certainty === "unknown" || route.tariffRevision.chargeRulesDigest !== route.chargeRules.digest
        || route.tariffRevision.regionScope !== deployment.effectiveRegionScope
        || route.tariffRevision.validUntilUtc <= input.dispatchDeadlineUtc
        || route.chargeRules.tariffId !== route.tariffRevision.id) reasons.add("TARIFF_NOT_USABLE");
      if (digestJson(route.capabilityRevision) !== route.capabilityRevision.digest
        || digestJson(route.tariffRevision) !== route.tariffRevision.digest
        || digestJson(route.chargeRules) !== route.chargeRules.digest) reasons.add("SOURCE_DIGEST_INVALID");

      const authorization: RouteCandidateProjectionV1["authorization"] = [];
      const pinnedGrantIds = new Set(admissionPins.data.managedPoolGrantPins
        .filter((grant) => grant.deploymentRevisionId === deployment.id).map((grant) => grant.grantId));
      const pinnedGrantsById = new Map(admissionPins.data.managedPoolGrantPins.map((grant) => [grant.grantId, grant]));
      const grants = route.managedGrants.filter((source) => source.grant.deploymentRevisionId === deployment.id
        && source.workspaceId === input.workspaceId);
      // An explicit Work BYOK choice is a model pin for both the raw baseline and
      // the amplified lane. Do not let a workspace managed-pool grant authorize
      // a different model into the amplified candidate set.
      const currentGrants = managedPoolGrantAuthorizationAllowedV1({ mode: input.mode,
        workRouteSelectionKind: workByokSelection?.kind ?? null }) ? grants.filter((source) => pinnedGrantIds.has(source.grant.grantId)
        && digestJson(source.grant) === digestJson(pinnedGrantsById.get(source.grant.grantId))
        && source.latestEpoch === source.grant.grantEpoch
        && source.latestState === "active" && source.latestEventAction === "issued"
        && source.grant.mode === input.mode && source.grant.policyRevisionId === deployment.policyRevisionId
        && source.grant.regionScope === deployment.effectiveRegionScope
        && source.grant.allowedOperations.includes(requiredOperation)
        && Date.parse(source.grant.validFromUtc) <= Date.parse(input.evaluatedAtUtc)
        && Date.parse(source.grant.validUntilUtc) > end) : [];
      for (const grant of currentGrants) authorization.push({ kind: "managed_pool_grant", reference: grant.grant.grantId,
        epoch: grant.grant.grantEpoch, payerRef: grant.grant.payerRef, allowedDataClasses: grant.grant.allowedDataClasses,
        validUntilUtc: grant.grant.validUntilUtc });

      if (byok.success && (input.mode === "war_soul" || input.mode === "war_noitra" || workByokSelection !== null)
        && byok.data.routeBinding.deploymentRevisionId === deployment.id
        && route.byokBindings.some((binding) => binding.id === byok.data.bindingId
          && binding.deploymentRevisionId === deployment.id
          && binding.credentialHandleId === byok.data.credentialHandle.id
          && binding.credentialEpoch === byok.data.credentialHandle.epoch
          && binding.tariffRevisionId === route.tariffRevision.id
          && binding.configDigest === route.endpointConfig.configDigest
          && binding.dataPolicyDigest === input.dataPolicyDigest)
        && route.byokEntitlements.some((entitlement) => entitlement.id === byok.data.entitlement.id
          && entitlement.credentialHandleId === byok.data.credentialHandle.id
          && entitlement.credentialEpoch === byok.data.credentialHandle.epoch
          && entitlement.result === "verified" && entitlement.validUntilUtc === byok.data.entitlement.validUntilUtc)
        && byok.data.routeBinding.policyRevisionId === deployment.policyRevisionId
        && byok.data.routeBinding.dataPolicyDigest === input.dataPolicyDigest
        && admissionPins.data.baseline?.credentialEntitlementId === byok.data.entitlement.id
        && admissionPins.data.baseline?.entitlementEvidenceDigest === byok.data.entitlement.evidenceDigest
        && byok.data.routeBinding.tariffRevisionId === route.tariffRevision.id
        && byok.data.routeBinding.endpointConfigId === route.endpointConfig.configKey
        && byok.data.routeBinding.effectiveRegionScope === deployment.effectiveRegionScope
        && byok.data.routeBinding.upstreamRouteId === deployment.upstreamRouteId
        && byok.data.routeBinding.revisionProofDigest === digestJson(deployment.revisionProof)
        && byok.data.routeBinding.credentialEpoch === byok.data.credentialHandle.epoch
        && byok.data.routeBinding.configDigest === route.endpointConfig.configDigest
        && byok.data.providerId === deployment.providerId && byok.data.modelIdentityId === deployment.modelIdentityId
        && byok.data.requestedModelId === deployment.modelRequestId
        && byok.data.routeBinding.credentialHandleId === byok.data.credentialHandle.id
        && byok.data.entitlement.credentialHandleId === byok.data.credentialHandle.id
        && byok.data.entitlement.credentialEpoch === byok.data.credentialHandle.epoch
        && byok.data.entitlement.deploymentRevisionId === deployment.id
        && byok.data.entitlement.operation === byok.data.operation && byok.data.operation === requiredOperation
        && byok.data.entitlement.result === "verified"
        && Date.parse(byok.data.entitlement.validUntilUtc) > end) {
        authorization.push({ kind: "byok_entitlement", reference: byok.data.bindingId,
          epoch: byok.data.credentialHandle.epoch, payerRef: byok.data.routeBinding.payerRef,
          allowedDataClasses: route.byokCredentialPermissions.find((permission) =>
            permission.credentialHandleId === byok.data.credentialHandle.id
              && permission.credentialEpoch === byok.data.credentialHandle.epoch)?.allowedDataClasses ?? [],
          validUntilUtc: byok.data.entitlement.validUntilUtc });
      }
      if (authorization.length === 0) reasons.add("AUTHORIZATION_NOT_CURRENT");
      const qualified = route.qualifications.filter((qualification) => qualification.deploymentRevision === deployment.id
        && qualification.routeRevision === route.endpointConfig.configKey
        && qualification.recipeRevision === plan.data.body.recipeRevision
        && qualification.taskStratumDigest === input.taskStratumDigest && Date.parse(qualification.evaluatedAtUtc) <= Date.parse(input.evaluatedAtUtc)
        && Date.parse(qualification.validUntilUtc) > end);
      if (qualified.length === 0) reasons.add("ROUTE_QUALITY_UNQUALIFIED");
      const adapterRevision = route.endpointConfig.surfaceId === "openai_chat_completions_sse_v1" ? "noitra.openai.chat-completions-sse.v1"
        : route.endpointConfig.surfaceId === "fireworks_chat_completions_sse_v1" ? "noitra.fireworks.chat-completions-sse.v1"
          : route.endpointConfig.surfaceId === "anthropic_messages_sse_v1" ? "noitra.anthropic.messages-sse.v1"
            : route.endpointConfig.surfaceId === "xai_responses_sse_v1" ? "noitra.xai.responses-sse.v1"
              : route.endpointConfig.surfaceId === "cohere_chat_v2_sse_v1" ? "noitra.cohere.chat-v2-sse.v1"
                : route.endpointConfig.surfaceId === "mistral_chat_completions_sse_v1" ? "noitra.mistral.chat-completions-sse.v1"
                  : route.endpointConfig.surfaceId === "openrouter_chat_completions_sse_v1" ? "noitra.openrouter.chat-completions-sse.v1" : null;
      if (adapterRevision === null) reasons.add("ADAPTER_UNSUPPORTED");

      for (const auth of authorization.length ? authorization : [null]) {
        const operation = requiredOperation;
        const operationAuthorized = auth === null ? false : auth.kind === "byok_entitlement" ? byok.success && operation === byok.data.operation
          : route.managedGrants.some((grant) => grant.grant.grantId === auth.reference && grant.grant.allowedOperations.includes(operation));
        const allowedClasses = auth === null ? [] : auth.kind === "byok_entitlement"
          ? route.byokCredentialPermissions.find((permission) => permission.credentialHandleId === byok.data?.credentialHandle.id
            && permission.credentialEpoch === auth.epoch)?.allowedDataClasses ?? []
          : auth.allowedDataClasses;
        const allowed = requiredDataClasses.every((classId) => allowedClasses.includes(classId));
        const effectiveRouteBinding = auth?.kind === "byok_entitlement"
          ? route.byokBindings.find((binding) => binding.id === auth.reference) ?? null
          : auth?.kind === "managed_pool_grant"
            ? managedGrantBinding({ deployment, endpointConfig: route.endpointConfig, tariffId: route.tariffRevision.id,
              payerRef: auth.payerRef, policyRevisionId: deployment.policyRevisionId, dataPolicyDigest: input.dataPolicyDigest,
              grantId: auth.reference, grantEpoch: auth.epoch })
            : null;
        if (effectiveRouteBinding === null) reasons.add("EFFECTIVE_ROUTE_BINDING_UNAVAILABLE");
        candidates.push({
          nodeId: node.id, promptDigest: classification.promptDigest,
          dataClassificationDigest: classification.digest,
          futureInputBoundDigest: classification.futureInputBoundDigest,
          deploymentRevisionId: deployment.id, providerId: deployment.providerId, modelRequestId: deployment.modelRequestId,
          routeRevision: route.endpointConfig.configKey,
          adapterRevision,
          endpointConfigId: route.endpointConfig.configKey, endpointOrigin: route.endpointConfig.endpointOrigin,
          allowedPathPrefixes: route.endpointConfig.allowedPathPrefixes, routeControlEpoch: route.control.epoch,
          capabilityRevisionId: limits.ok ? limits.limits.capabilityRevisionId : route.capabilityRevision.id,
          contextWindowTokens: limits.ok ? limits.limits.contextWindowTokens : 0,
          maxOutputTokens: limits.ok ? limits.limits.maxOutputTokens : 0,
          operation, authorization: auth ? [auth] : [],
          effectiveRouteBinding,
          effectiveRouteBindingDigest: effectiveRouteBinding ? digestJson(effectiveRouteBinding) : null,
          qualifications: qualified,
          status: reasons.size === 0 && allowed && operationAuthorized ? "source_candidate" : "excluded",
          reasonCodes: [...reasons, ...(!allowed ? ["DATA_CLASS_NOT_AUTHORIZED"] : []), ...(!operationAuthorized ? ["OPERATION_NOT_AUTHORIZED"] : [])].sort(),
        });
      }
    }
  }
  candidates.sort((a, b) => {
    const left = `${a.nodeId}\0${a.deploymentRevisionId}\0${a.routeRevision}\0${a.authorization[0]?.reference ?? ""}`;
    const right = `${b.nodeId}\0${b.deploymentRevisionId}\0${b.routeRevision}\0${b.authorization[0]?.reference ?? ""}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return { ok: true, candidates };
}

function managedGrantBinding(input: {
  deployment: z.infer<typeof DeploymentRevisionV1>;
  endpointConfig: z.infer<typeof RegistryEndpointConfigV1>;
  tariffId: string;
  payerRef: string;
  policyRevisionId: string;
  dataPolicyDigest: string;
  grantId: string;
  grantEpoch: string;
}): z.infer<typeof EffectiveRouteBindingV1> | null {
  const routeIdentity = {
    schemaVersion: 1 as const,
    deploymentRevisionId: input.deployment.id,
    endpointConfigId: input.endpointConfig.configKey,
    upstreamRouteId: input.deployment.upstreamRouteId,
    effectiveRegionScope: input.deployment.effectiveRegionScope,
    payerRef: input.payerRef,
    tariffRevisionId: input.tariffId,
    credentialHandleId: null,
    credentialEpoch: "0" as const,
    configDigest: input.endpointConfig.configDigest,
    policyRevisionId: input.policyRevisionId,
    dataPolicyDigest: input.dataPolicyDigest,
  };
  const digest = digestJson({ schemaVersion: 1, grantId: input.grantId, grantEpoch: input.grantEpoch, routeIdentity });
  const hex = `${digest.slice(0, 12)}5${digest.slice(13, 16)}${((Number.parseInt(digest[16]!, 16) & 3) | 8).toString(16)}${digest.slice(17, 32)}`;
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  const parsed = EffectiveRouteBindingV1.safeParse({ ...routeIdentity, id });
  return parsed.success ? parsed.data : null;
}

