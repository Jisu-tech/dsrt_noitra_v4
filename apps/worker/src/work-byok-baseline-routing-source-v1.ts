import { Buffer } from "node:buffer";
import { digestJson } from "@noitra/admission";
import { EffectiveRouteBindingV1, RegistryEndpointConfigV1, RouteQuoteAuthoritySourceV1, SealedIntakeV1,
  WorkByokBaselineRoutingJobClaimV1 } from "@noitra/contracts/v1";
import { WarSoulExecutionExposureV2, WorkByokExecutionExposureV2 } from "@noitra/contracts/v2";
import type { Pool } from "pg";
import { z } from "zod";

const ResourceHoldV1 = z.strictObject({
  reservationIdempotencyKey: z.string().min(8).max(180),
  budgetAccountId: z.uuid(),
  payerRef: z.string().min(1).max(128),
  resourceUnit: z.enum(["compute_ms", "provider_exposure_micros", "request", "token"]),
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  reservedUnits: z.string().regex(/^[1-9][0-9]{0,18}$/),
  state: z.literal("held"),
});

const RuntimeV1 = z.strictObject({
  schemaVersion: z.literal(1), deploymentRevisionId: z.uuid(), providerId: z.uuid(),
  modelIdentityId: z.uuid(), requestedModelId: z.string().min(1).max(512),
  surfaceId: z.string().min(1).max(128),
  apiSurface: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1"]),
  routeRevision: z.string().min(1).max(128), adapterRevision: z.string().min(1).max(128),
  endpointConfig: z.unknown(), capabilityRevisionId: z.uuid(),
  capabilityRevisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  contextWindowTokens: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  capabilityValidUntilUtc: z.iso.datetime(), deploymentValidUntilUtc: z.iso.datetime(),
  catalogSnapshotId: z.uuid(), catalogValidUntilUtc: z.iso.datetime(),
  routeControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  routeHealthValidUntilUtc: z.iso.datetime(),
});

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  routingJobId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  capturedAtUtc: z.iso.datetime(),
  ownerId: z.uuid(),
  quoteId: z.uuid(),
  intake: z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/), body: z.unknown() }),
  routeAuthority: z.unknown(),
  executionExposure: z.unknown(),
  routeRuntime: z.unknown(),
  credentialPermissions: z.strictObject({
    schemaVersion: z.literal(1),
    credentialHandleId: z.uuid(),
    credentialEpoch: z.string().regex(/^[1-9][0-9]{0,18}$/),
    allowedDataClasses: z.array(z.string().min(1).max(128)).min(1).max(64),
  }),
  resourceHolds: z.array(ResourceHoldV1).length(4),
});

/** Read and verify the exact, plan-free Work/raw admission source under its active route lease. */
export async function readWorkByokBaselineRoutingSourceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
}) {
  const claim = WorkByokBaselineRoutingJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_SOURCE_REQUEST_INVALID");
  }

  const result = await input.pool.query<{ source?: unknown }>(
    "select private.read_work_byok_baseline_route_source_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence],
  );
  const parsed = SourceV1.safeParse(result.rows[0]?.source);
  if (!parsed.success) throw new Error("WORK_BYOK_BASELINE_ROUTE_SOURCE_RESPONSE_INVALID");
  const source = parsed.data;
  const authority = RouteQuoteAuthoritySourceV1.safeParse(source.routeAuthority);
  const workExposure = WorkByokExecutionExposureV2.safeParse(source.executionExposure);
  const warSoulExposure = WarSoulExecutionExposureV2.safeParse(source.executionExposure);
  const runtime = RuntimeV1.safeParse(source.routeRuntime);
  const intake = SealedIntakeV1.safeParse({ schemaVersion: 1, digest: source.intake.digest, body: source.intake.body });
  const routeMode = authority.success ? authority.data.routePins.mode : null;
  const selection = authority.success ? authority.data.routePins.workRouteSelection : undefined;
  const isWarSoulRaw = routeMode === "war_soul" && selection === undefined;
  const isWorkRaw = routeMode === "work" && selection?.kind === "byok_model";
  const exposureResult = isWarSoulRaw ? warSoulExposure : workExposure;
  if (!authority.success || (!isWarSoulRaw && !isWorkRaw) || !exposureResult.success || !runtime.success || !intake.success
    || source.workerId !== input.workerId || source.workspaceId !== claim.data.workspaceId
    || source.routingJobId !== claim.data.routingJobId || source.runId !== claim.data.runId
    || source.laneId !== claim.data.laneId || source.stageGeneration !== claim.data.stageGeneration
    || source.leaseFence !== claim.data.leaseFence || source.ownerId !== authority.data.ownerId
    || claim.data.routeKind !== (isWarSoulRaw ? "war_soul_byok_baseline" : "work_byok_baseline")
    || authority.data.workspaceId !== source.workspaceId
    || authority.data.byokSources.length !== 1
    || digestJson(intake.data.body) !== intake.data.digest
    || intake.data.body.taskTextSource.kind !== "prompt"
    || intake.data.body.attachments.length !== 0
    || Buffer.byteLength(intake.data.body.originalText, "utf8") > 16_384) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_SOURCE_SCOPE_MISMATCH");
  }

  const byok = authority.data.byokSources[0]!;
  const baselinePin = authority.data.routePins.baseline;
  const exposure = exposureResult.data;
  const endpointConfig = RegistryEndpointConfigV1.safeParse(runtime.data.endpointConfig);
  const effectiveRouteBinding = EffectiveRouteBindingV1.safeParse({
    schemaVersion: 1,
    id: byok.bindingId,
    deploymentRevisionId: byok.routeBinding.deploymentRevisionId,
    endpointConfigId: byok.routeBinding.endpointConfigId,
    upstreamRouteId: byok.routeBinding.upstreamRouteId,
    effectiveRegionScope: byok.routeBinding.effectiveRegionScope,
    payerRef: byok.routeBinding.payerRef,
    tariffRevisionId: byok.routeBinding.tariffRevisionId,
    credentialHandleId: byok.credentialHandle.id,
    credentialEpoch: byok.credentialHandle.epoch,
    configDigest: byok.routeBinding.configDigest,
    policyRevisionId: byok.routeBinding.policyRevisionId,
    dataPolicyDigest: byok.routeBinding.dataPolicyDigest,
  });
  const allowed = source.credentialPermissions.allowedDataClasses;
  const holds = [...source.resourceHolds].sort((a, b) => ascii(a.resourceUnit, b.resourceUnit));
  const expectedResources = ["compute_ms", "provider_exposure_micros", "request", "token"];
  if (!baselinePin || !effectiveRouteBinding.success
    || !endpointConfig.success
    || source.credentialPermissions.credentialHandleId !== baselinePin.credentialHandleId
    || source.credentialPermissions.credentialEpoch !== baselinePin.credentialEpoch
    || !allowed.includes("workspace_private")
    || new Set(allowed).size !== allowed.length
    || allowed.some((item, index) => index > 0 && allowed[index - 1]! >= item)
    || holds.some((hold, index) => hold.resourceUnit !== expectedResources[index]
      || hold.payerRef !== baselinePin.payerRef
      || Date.parse(hold.periodEndUtc) <= Date.parse(source.capturedAtUtc)
      || hold.reservationIdempotencyKey !== `${source.runId}:raw:${hold.resourceUnit}`)
    || (isWorkRaw && (byok.bindingId !== selection!.bindingId
      || byok.credentialHandle.id !== selection!.credentialHandleId
      || byok.credentialHandle.epoch !== selection!.credentialEpoch
      || byok.requestedModelId !== selection!.requestedModelId))
    || byok.routeBinding.deploymentRevisionId !== baselinePin.deploymentRevisionId
    || byok.routeBinding.tariffRevisionId !== baselinePin.tariffRevisionId
    || runtime.data.deploymentRevisionId !== baselinePin.deploymentRevisionId
    || runtime.data.providerId !== byok.providerId || runtime.data.modelIdentityId !== byok.modelIdentityId
    || runtime.data.requestedModelId !== byok.requestedModelId
    || runtime.data.catalogSnapshotId !== authority.data.routeProfile.catalogSnapshotId
    || runtime.data.routeRevision !== endpointConfig.data.configKey
    || runtime.data.surfaceId !== endpointConfig.data.surfaceId
    || runtime.data.apiSurface !== endpointConfig.data.surfaceId
    || endpointConfig.data.providerId !== byok.providerId
    || endpointConfig.data.configKey !== baselinePin.endpointConfigId
    || endpointConfig.data.configDigest !== baselinePin.configDigest
    || endpointConfig.data.approvalState !== "approved"
    || [runtime.data.capabilityValidUntilUtc, runtime.data.deploymentValidUntilUtc,
      runtime.data.catalogValidUntilUtc, runtime.data.routeHealthValidUntilUtc]
      .some((deadline) => Date.parse(deadline) <= Date.parse(source.capturedAtUtc))) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_SOURCE_AUTHORITY_MISMATCH");
  }

  const expectedUnits = new Map<string, string>([
    ["provider_exposure_micros", exposure.rawLaneUsdMicros],
  ]);
  for (const item of exposure.resourceLimits) {
    expectedUnits.set(item.resourceUnit, item.rawLaneUnits);
  }
  if (holds.some((hold) => expectedUnits.get(hold.resourceUnit) !== hold.reservedUnits)) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_SOURCE_HOLD_MISMATCH");
  }

  return {
    schemaVersion: 1 as const,
    capturedAtUtc: source.capturedAtUtc,
    workspaceId: source.workspaceId,
    ownerId: source.ownerId,
    runId: source.runId,
    laneId: source.laneId,
    routingJobId: source.routingJobId,
    stageGeneration: source.stageGeneration,
    leaseFence: source.leaseFence,
    quoteId: source.quoteId,
    intake: intake.data,
    routeAuthority: authority.data,
    routeRuntime: { ...runtime.data, endpointConfig: endpointConfig.data },
    endpointConfig: endpointConfig.data,
    effectiveRouteBinding: effectiveRouteBinding.data,
    executionExposure: exposure,
    credentialAllowedDataClasses: allowed,
    resourceHolds: holds,
  };
}

function ascii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
