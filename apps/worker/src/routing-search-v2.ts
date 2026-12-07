import { EXECUTION_MAX_ATTEMPTS_V1, PlanCandidateV1, RoutingJobClaimV1 } from "@noitra/contracts/v1";
import { FutureInputPromptByteBoundV1 } from "@noitra/contracts/v2";
import type { FutureInputTokenFitEvidence, RouteTokenFitEvidenceV2 } from "@noitra/contracts/v2";
import { digestJson } from "@noitra/admission";
import {
  buildCalibratedRouteOptionV2,
  deriveCalibratedRouteOptionIdV2,
  deriveCalibratedRouteCostEnvelopeV2,
  projectVerifiedRouteCandidatesV1,
  sealRouteCatalogProjectionV1,
  buildVerifiedRouteSearchInputV1,
  searchCalibratedRouteAssignmentsV2,
} from "@noitra/planning";
import type { PreparedRouteCandidateRequestV2, RouteCandidateProjectionV1, RouteOption } from "@noitra/planning";
import type { Pool } from "pg";
import { z } from "zod";
import {
  deriveRoutingCandidateFitV2,
} from "./routing-candidate-fit-v2.js";
import { deriveRoutingFutureInputFitV1 } from "./routing-future-input-fit-v1.js";
import {
  projectVerifiedByokCredentialRoutePermissionsV1,
  type VerifiedRoutingCatalogSourceV1,
} from "./routing-catalog-source.js";
import type { VerifiedRoutingContextV1 } from "./routing-input.js";
import { renderVerifiedRoutingPlanPromptsV1 } from "./routing-prompts.js";
import type { VerifiedRoutingTaskEvidenceV1 } from "./routing-task-evidence.js";

const PlanCandidate = PlanCandidateV1;
const RouteExclusionV1 = z.strictObject({
  nodeId: z.string().min(1).max(128),
  deploymentRevisionId: z.uuid(),
  authorizationRef: z.string().min(1).max(128),
  reason: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
});

export type RoutingSearchV2Result =
  | { ok: false; reason: "IDENTITY_INVALID" | "PLAN_CANDIDATE_INVALID"
      | "TASK_STRATUM_UNAVAILABLE" | "PROMPT_RENDER_FAILED" | "SOURCE_PROJECTION_FAILED"
      | "ROUTE_INPUT_FAILED" | "CALIBRATED_SEARCH_FAILED" | "LEASE_LOST"
      | "FUTURE_INPUT_SCHEMA_UNAVAILABLE" | "FUTURE_INPUT_BOUND_UNAVAILABLE" }
  | { ok: true; planCandidateId: string; planCandidateDigest: string;
      catalogProjection: unknown; routeInput: unknown; calibratedSearchInput: unknown;
      decision: unknown; exclusions: Array<z.infer<typeof RouteExclusionV1>> };

/** Build and search a complete V2 route set from one fenced source candidate. */
export async function buildRoutingSearchV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  routing: VerifiedRoutingContextV1;
  evidence: VerifiedRoutingTaskEvidenceV1;
  source: VerifiedRoutingCatalogSourceV1;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
  signal: AbortSignal;
}): Promise<RoutingSearchV2Result> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || input.routing.job.routingJobId !== claim.data.routingJobId
    || input.routing.job.fence !== claim.data.leaseFence
    || input.evidence.routingJobId !== claim.data.routingJobId
    || input.evidence.fence !== claim.data.leaseFence
    || input.source.routingJobId !== claim.data.routingJobId
    || input.source.fence !== claim.data.leaseFence) return { ok: false, reason: "IDENTITY_INVALID" };
  const planned = input.routing.candidates.find((candidate) => candidate.candidateId === input.source.candidateId);
  if (!planned) return { ok: false, reason: "PLAN_CANDIDATE_INVALID" };
  const plan = PlanCandidate.safeParse({ schemaVersion: 1, digest: planned.digest,
    body: planned.body, resourceUpperBound: planned.resourceUpperBound });
  if (!plan.success || input.source.candidateId !== planned.candidateId
    || input.source.candidateDigest !== planned.digest) return { ok: false, reason: "PLAN_CANDIDATE_INVALID" };
  if (input.signal.aborted) return { ok: false, reason: "LEASE_LOST" };
  if (plan.data.body.nodes.some((node) => node.inputs.some((item) => item.kind === "edge"))) {
    const schemaSnapshot = input.evidence.outputSchemaSnapshots.find((item) => item.candidateId === planned.candidateId
      && item.planDigest === planned.digest)?.snapshot;
    if (!schemaSnapshot || schemaSnapshot.candidateId !== planned.candidateId
      || schemaSnapshot.candidateDigest !== plan.data.digest
      || digestJson({ schemaVersion: schemaSnapshot.schemaVersion, candidateId: schemaSnapshot.candidateId,
        candidateDigest: schemaSnapshot.candidateDigest, outputs: schemaSnapshot.outputs }) !== schemaSnapshot.digest) {
      return { ok: false, reason: "FUTURE_INPUT_SCHEMA_UNAVAILABLE" };
    }
  }
  const dependentModelNodes = plan.data.body.nodes.filter((node) => node.kind === "generate"
    && node.inputs.some((item) => item.kind === "edge"));
  if (dependentModelNodes.length > 0) {
    const schemaSnapshot = input.evidence.outputSchemaSnapshots.find((item) => item.candidateId === planned.candidateId
      && item.planDigest === planned.digest)?.snapshot;
    for (const node of dependentModelNodes) {
      const item = input.evidence.futureInputPromptBounds.find((row) => row.candidateId === planned.candidateId
        && row.planDigest === planned.digest && row.nodeId === node.id);
      const bound = item && FutureInputPromptByteBoundV1.safeParse(item.bound);
      if (!schemaSnapshot || !bound?.success) return { ok: false, reason: "FUTURE_INPUT_BOUND_UNAVAILABLE" };
      const { digest, ...boundBody } = bound.data;
      const edgeKeys = node.inputs.filter((entry) => entry.kind === "edge")
        .map((entry) => `${entry.producerId}\0${entry.port}`).sort();
      const boundKeys = bound.data.outputs.map((output) => `${output.producerNodeId}\0${output.port}`);
      if (!item || digestJson(boundBody) !== digest
        || bound.data.candidateId !== planned.candidateId || bound.data.candidateDigest !== plan.data.digest
        || bound.data.nodeId !== node.id || bound.data.schemaSnapshotDigest !== schemaSnapshot.digest
        || JSON.stringify([...new Set(edgeKeys)]) !== JSON.stringify(boundKeys)
        || bound.data.outputs.some((output) => {
          const producer = plan.data.body.nodes.find((candidate) => candidate.id === output.producerNodeId);
          const port = producer?.outputs.find((candidate) => candidate.port === output.port);
          const schema = schemaSnapshot.outputs.find((candidate) => candidate.producerNodeId === output.producerNodeId
            && candidate.port === output.port);
          return !producer || !port || port.schemaRef !== output.schemaRef
            || producer.limits.maxMaterializedBytes !== output.maxMaterializedBytes
            || !schema || schema.schemaRef !== output.schemaRef
            || schema.schemaRevisionId !== output.schemaRevisionId || schema.schemaRevision !== output.schemaRevision
            || schema.schemaDigest !== output.schemaDigest || schema.maxMaterializedBytes !== output.maxMaterializedBytes;
        })) return { ok: false, reason: "FUTURE_INPUT_BOUND_UNAVAILABLE" };
    }
  }

  const taskStratum = input.evidence.taskStrata.find((item) => item.candidateId === planned.candidateId
    && item.planDigest === planned.digest);
  if (!taskStratum) return { ok: false, reason: "TASK_STRATUM_UNAVAILABLE" };
  const rendered = await renderVerifiedRoutingPlanPromptsV1({
    pool: input.pool, workerId: input.workerId, evidence: input.evidence,
    candidateId: planned.candidateId,
    plan: plan.data, signal: input.signal,
  });
  if (!rendered.ok || input.signal.aborted) return { ok: false, reason: input.signal.aborted ? "LEASE_LOST" : "PROMPT_RENDER_FAILED" };

  const authoritySource = input.routing.quoteAuthority.authoritySource;
  const projected = projectVerifiedRouteCandidatesV1({
    source: input.source.routes,
    plan: plan.data,
    costModel: input.routing.routeProfile.costModel,
    byokAuthority: authoritySource.byokSources[0] ?? null,
    admissionPins: authoritySource.routePins,
    workspaceId: claim.data.workspaceId,
    nodePrompts: rendered.nodePrompts.map((row) => ({ nodeId: row.nodeId, prompt: row.prompt })),
    futureInputBounds: rendered.futureInputBounds,
    mode: input.routing.run.kind,
    lane: input.routing.lane.kind,
    dataPolicyDigest: input.routing.routeProfile.dataPolicyDigest,
    taskStratumDigest: taskStratum.value.digest,
    evaluatedAtUtc: input.evaluatedAtUtc,
    dispatchDeadlineUtc: input.dispatchDeadlineUtc,
  });
  if (!projected.ok) return { ok: false, reason: "SOURCE_PROJECTION_FAILED" };

  const exclusions: Array<z.infer<typeof RouteExclusionV1>> = [];
  const options: RouteOption[] = [];
  const requestBindings: unknown[] = [];
  const fitEvidence: unknown[] = [];
  const costEnvelopes: unknown[] = [];
  const validUntil: string[] = [input.source.catalogSnapshot.expiresAtUtc];

  for (const candidate of projected.candidates) {
    if (input.signal.aborted) return { ok: false, reason: "LEASE_LOST" };
    const auth = candidate.authorization[0];
    const exclusion = (reason: string) => exclusions.push({
      nodeId: candidate.nodeId,
      deploymentRevisionId: candidate.deploymentRevisionId,
      authorizationRef: auth?.reference ?? "unavailable",
      reason: reason.replace(/[^A-Z0-9_]/g, "_").toUpperCase().slice(0, 64) || "ROUTE_CANDIDATE_UNAVAILABLE",
    });
    if (candidate.status !== "source_candidate") {
      candidate.reasonCodes.forEach(exclusion);
      continue;
    }
    const sourceRoute = input.source.routes.find((route) => route.deployment.id === candidate.deploymentRevisionId
      && route.endpointConfig.configKey === candidate.routeRevision);
    const node = plan.data.body.nodes.find((item) => item.id === candidate.nodeId);
    if (!sourceRoute || !node || node.kind !== "generate") {
      exclusion("ROUTE_SOURCE_FACTS_UNAVAILABLE");
      continue;
    }
    const prompt = rendered.nodePrompts.find((item) => item.nodeId === candidate.nodeId)?.prompt;
    const futureInputBound = rendered.futureInputBounds.find((item) => item.nodeId === candidate.nodeId)?.bound;
    let request: PreparedRouteCandidateRequestV2 | null = null;
    let tokenCounterProfile: Record<string, unknown>;
    let profileDigest: string;
    let requestOrBoundDigest: string;
    let inputTokenUpper: number;
    let outputTokenUpper: number;
    let selectedFitEvidence: RouteTokenFitEvidenceV2 | FutureInputTokenFitEvidence;
    if (prompt) {
      const fit = await deriveRoutingCandidateFitV2({
        pool: input.pool, workerId: input.workerId, claim: claim.data,
        candidate, plan: plan.data, prompt,
        evaluatedAtUtc: input.evaluatedAtUtc, dispatchDeadlineUtc: input.dispatchDeadlineUtc,
      });
      if (input.signal.aborted) return { ok: false, reason: "LEASE_LOST" };
      if (!fit.ok) { exclusion(fit.reason); continue; }
      request = fit.request;
      tokenCounterProfile = fit.request.tokenCounterProfile;
      profileDigest = fit.request.tokenCounterProfileDigest;
      requestOrBoundDigest = fit.request.requestPayloadDigest;
      inputTokenUpper = fit.fitEvidence.inputTokenUpper;
      outputTokenUpper = fit.request.reservedOutputTokens;
      selectedFitEvidence = fit.fitEvidence;
    } else if (futureInputBound) {
      const fit = await deriveRoutingFutureInputFitV1({
        pool: input.pool, workerId: input.workerId, claim: claim.data,
        candidate, plan: plan.data, futureInputBound,
        evaluatedAtUtc: input.evaluatedAtUtc,
      });
      if (input.signal.aborted) return { ok: false, reason: "LEASE_LOST" };
      if (!fit.ok) { exclusion(fit.reason); continue; }
      tokenCounterProfile = fit.tokenCounterProfile;
      profileDigest = fit.tokenCounterProfileDigest;
      requestOrBoundDigest = futureInputBound.digest;
      inputTokenUpper = fit.fitEvidence.inputTokenUpperBound;
      outputTokenUpper = fit.fitEvidence.reservedOutputTokens;
      selectedFitEvidence = fit.fitEvidence;
    } else {
      exclusion("VERIFIED_PROMPT_OR_FUTURE_BOUND_UNAVAILABLE");
      continue;
    }
    if (input.signal.aborted) return { ok: false, reason: "LEASE_LOST" };
    const optionId = deriveCalibratedRouteOptionIdV2(candidate);
    if (!optionId) { exclusion("ROUTE_OPTION_ID_UNAVAILABLE"); continue; }
    if (input.routing.routeProfile.routePolicy.maxTariffAgeMs === undefined) {
      exclusion("TARIFF_FRESHNESS_POLICY_REQUIRED");
      continue;
    }
    const attempts = Math.min(node.limits.maxAttempts, EXECUTION_MAX_ATTEMPTS_V1);
    const cost = deriveCalibratedRouteCostEnvelopeV2({
      plan: plan.data,
      optionId,
      nodeId: node.id,
      mode: input.routing.run.kind,
      lane: input.routing.lane.kind,
      effectiveRouteBinding: candidate.effectiveRouteBinding,
      usage: {
        costModel: input.routing.routeProfile.costModel,
        expectedCostModelRevision: input.routing.routeProfile.costModelRevision,
        expectedCostModelDigest: input.routing.routeProfile.costModelDigest,
        expectedCatalogSnapshotId: input.routing.routeProfile.catalogSnapshotId,
        chargeRules: sourceRoute.chargeRules,
        expectedChargeRulesDigest: sourceRoute.chargeRules.digest,
        tokenFitEvidence: selectedFitEvidence,
        expectedTokenFitEvidenceDigest: selectedFitEvidence.digest,
        ...(futureInputBound && !request
          ? { futureInputBound, futureInputBoundDigest: requestOrBoundDigest, tokenCounterProfile }
          : { requestPayloadDigest: requestOrBoundDigest }),
        planDigest: plan.data.digest,
        nodeId: node.id,
        routeRevision: candidate.routeRevision,
        adapterRevision: candidate.adapterRevision!,
        deploymentRevisionId: candidate.deploymentRevisionId,
        profileDigest,
        tokenCounterProfile,
        inputTokenUpper,
        outputTokenUpper,
        contextTokenLimit: candidate.contextWindowTokens,
        maxOutputTokens: candidate.maxOutputTokens,
        nowUtc: input.evaluatedAtUtc,
        dispatchMustFinishByUtc: input.dispatchDeadlineUtc,
      },
      catalogValidUntilUtc: input.routing.routeProfile.catalogExpiresAtUtc,
      tariff: sourceRoute.tariffRevision,
      chargeRules: sourceRoute.chargeRules,
      pricing: {
        expectedTariffId: sourceRoute.tariffRevision.id,
        expectedDeploymentRevisionId: candidate.deploymentRevisionId,
        expectedBillingRouteDigest: sourceRoute.tariffRevision.billingRouteDigest,
        nowUtc: input.evaluatedAtUtc,
        dispatchMustFinishByUtc: input.dispatchDeadlineUtc,
        maxTariffAgeMs: input.routing.routeProfile.routePolicy.maxTariffAgeMs,
      },
      attemptMax: attempts,
      dispatchesPerAttempt: node.limits.maxDispatches,
    });
    if (!cost.ok) { exclusion(`COST_${cost.stage}_${cost.reason}`); continue; }
    const built = buildCalibratedRouteOptionV2({
      candidate, plan: plan.data, request,
      ...(futureInputBound && !request ? { futureInputBound, tokenCounterProfile } : {}),
      fitEvidence: selectedFitEvidence, costEnvelope: cost.envelope,
      policy: input.routing.routeProfile.routePolicy,
      budgetBuckets: input.routing.budgetBuckets,
      evaluatedAtUtc: input.evaluatedAtUtc,
      dispatchDeadlineUtc: input.dispatchDeadlineUtc,
    });
    if (!built.ok) { exclusion(built.reason); continue; }
    options.push(built.option);
    requestBindings.push(built.requestBinding);
    fitEvidence.push(built.fitEvidence);
    costEnvelopes.push(built.costEnvelope);
    validUntil.push(auth!.validUntilUtc, built.option.qualification!.validUntilUtc,
      built.fitEvidence.validUntilUtc, built.costEnvelope.validUntilUtc);
  }

  const projection = sealRouteCatalogProjectionV1({
    schemaVersion: 1,
    catalogSnapshotId: input.source.catalogSnapshot.id,
    catalogDigest: input.source.catalogSnapshot.snapshotDigest,
    catalogPublishedAtUtc: input.source.catalogSnapshot.publishedAtUtc,
    catalogExpiresAtUtc: input.source.catalogSnapshot.expiresAtUtc,
    policyRevisionId: input.routing.routeProfile.policyRevisionId,
    costModelRevisionId: input.routing.routeProfile.costModelRevisionId,
    costModelRevision: input.routing.routeProfile.costModelRevision,
    projectedAtUtc: input.evaluatedAtUtc,
    validUntilUtc: earliestIso(validUntil),
    routes: options.sort((left, right) => left.optionId < right.optionId ? -1 : left.optionId > right.optionId ? 1 : 0),
  });
  if (!projection) return { ok: false, reason: "ROUTE_INPUT_FAILED" };

  const builtInput = buildVerifiedRouteSearchInputV1({
    profile: input.routing.routeProfile,
    projection,
    quoteAuthority: input.routing.quoteAuthority,
    plan: plan.data,
    nodePrompts: rendered.nodePrompts,
    futureInputBounds: rendered.futureInputBounds,
    taskStratumDigest: taskStratum.value.digest,
    byokCredentialPermissions: projectVerifiedByokCredentialRoutePermissionsV1(input.source),
    evaluatedAtUtc: input.evaluatedAtUtc,
    dispatchDeadlineUtc: input.dispatchDeadlineUtc,
    budgetBuckets: input.routing.budgetBuckets,
  });
  if (!builtInput.ok) return { ok: false, reason: "ROUTE_INPUT_FAILED" };
  const calibratedSearchInput = {
    schemaVersion: 2,
    routeInput: builtInput.routeInput,
    requestBindings: requestBindings.sort(byOptionId),
    tokenFitEvidence: fitEvidence.sort(byEvidenceDigest),
    costEnvelopes: costEnvelopes.sort(byOptionId),
    evaluatedAtUtc: input.evaluatedAtUtc,
    dispatchDeadlineUtc: input.dispatchDeadlineUtc,
  };
  const decision = searchCalibratedRouteAssignmentsV2(calibratedSearchInput);
  if (!decision.ok) return { ok: false, reason: "CALIBRATED_SEARCH_FAILED" };
  return { ok: true, planCandidateId: planned.candidateId, planCandidateDigest: planned.digest,
    catalogProjection: projection, routeInput: builtInput.routeInput,
    calibratedSearchInput, decision, exclusions: exclusions.map((item) => RouteExclusionV1.parse(item))
      .sort((left, right) => {
        const a = `${left.nodeId}\0${left.deploymentRevisionId}\0${left.authorizationRef}\0${left.reason}`;
        const b = `${right.nodeId}\0${right.deploymentRevisionId}\0${right.authorizationRef}\0${right.reason}`;
        return a < b ? -1 : a > b ? 1 : 0;
      }) };
}

function earliestIso(values: string[]): string {
  const timestamps = values.map(Date.parse);
  if (timestamps.length === 0 || timestamps.some((timestamp) => !Number.isFinite(timestamp))) return "";
  return new Date(Math.min(...timestamps)).toISOString();
}

function byOptionId(left: unknown, right: unknown): number {
  const optionId = (value: unknown) => value && typeof value === "object" && "optionId" in value
    && typeof value.optionId === "string" ? value.optionId : "";
  const a = optionId(left); const b = optionId(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function byEvidenceDigest(left: unknown, right: unknown): number {
  const digest = (value: unknown) => value && typeof value === "object" && "digest" in value
    && typeof value.digest === "string" ? value.digest : "";
  const a = digest(left); const b = digest(right);
  return a < b ? -1 : a > b ? 1 : 0;
}
