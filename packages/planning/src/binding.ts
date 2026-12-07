import { digestJson } from "@noitra/admission";
import { RouteBindingBodyV1, RouteBindingV1, type RouteBinding, type RouteBindingBody } from "@noitra/contracts/v1";
import { RouteSearchInputV1, validateRouteSearchDecisionV1, type RouteSearchDecision, type RouteSearchInput } from "./route-search.js";
import { z } from "zod";

type BindingBody = RouteBindingBody;

const RouteBindingConstructionV1 = z.strictObject({
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  allocationIds: z.array(z.strictObject({
    accountRef: z.string().min(1).max(128),
    resource: z.enum(["usd_micros", "provider_exposure_micros", "token", "request", "credit_unit", "concurrency", "compute_ms"]),
    windowRef: z.string().min(1).max(128),
    allocationId: z.uuid(),
  })).max(256),
  nodeDeadlines: z.array(z.strictObject({ nodeId: z.string().min(1).max(128), deadlineUtc: z.iso.datetime() })).max(16),
  predecessorBindingDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

/**
 * Construct a sealed binding only from a recomputed, non-blocked route decision.
 * Allocation IDs and node deadlines are caller-supplied pins; this helper does
 * not reserve money, authenticate those pins, or authorize provider dispatch.
 */
export function createRouteBindingV1(
  inputValue: unknown,
  decisionValue: unknown,
  constructionValue: unknown,
): RouteBinding | null {
  const input = RouteSearchInputV1.safeParse(inputValue);
  const construction = RouteBindingConstructionV1.safeParse(constructionValue);
  if (!input.success || !construction.success) return null;
  const decision = validateRouteSearchDecisionV1(decisionValue, input.data);
  if (!decision || decision.status === "blocked" || decision.selectionBasis === "none") return null;

  const expectedResources = aggregateSelectedResourcesV1(input.data, decision.assignments);
  if (!expectedResources) return null;
  const allocationByKey = new Map<string, string>();
  for (const allocation of construction.data.allocationIds) {
    const key = `${allocation.accountRef}\0${allocation.resource}\0${allocation.windowRef}`;
    if (allocationByKey.has(key)) return null;
    allocationByKey.set(key, allocation.allocationId);
  }
  if (allocationByKey.size !== expectedResources.length) return null;
  const allocationIds = new Set<string>();
  const tokensAndCharges: BindingBody["tokensAndCharges"] = [];
  for (const resource of expectedResources) {
    const key = `${resource.accountRef}\0${resource.resource}\0${resource.windowRef}`;
    const allocationId = allocationByKey.get(key);
    if (!allocationId || allocationIds.has(allocationId)) return null;
    allocationIds.add(allocationId);
    tokensAndCharges.push({ ...resource, allocationId });
  }
  if (allocationByKey.size !== tokensAndCharges.length) return null;

  const deadlineByNode = new Map<string, string>();
  for (const deadline of construction.data.nodeDeadlines) {
    if (deadlineByNode.has(deadline.nodeId)) return null;
    deadlineByNode.set(deadline.nodeId, deadline.deadlineUtc);
  }
  if (deadlineByNode.size !== decision.assignments.length) return null;

  const nodes: BindingBody["nodes"] = [];
  const qualityEvidenceRefs = new Set<string>();
  for (const assignment of decision.assignments) {
    const option = input.data.routes.find((item) => item.optionId === assignment.optionId);
    const planNode = input.data.plan.body.nodes.find((item) => item.id === assignment.nodeId);
    const classification = input.data.classificationReceipts.find((item) => item.nodeId === assignment.nodeId)?.receipt;
    const deadlineUtc = deadlineByNode.get(assignment.nodeId);
    if (!option || !planNode || !deadlineUtc || option.executionKind === "model" && !classification) return null;
    const proofDigest = option.executionKind === "model" ? option.qualification?.digest : option.localProof?.digest;
    if (!proofDigest) return null;
    qualityEvidenceRefs.add(proofDigest);
    nodes.push({
      nodeId: assignment.nodeId,
      executionKind: option.executionKind,
      dataPolicyDigest: input.data.dataPolicyDigest,
      ...(classification ? {
        dataClassificationDigest: "dataClassificationDigest" in classification
          ? classification.dataClassificationDigest : classification.digest,
        requiredDataClasses: classification.requiredDataClasses,
      } : {}),
      allowedDataClasses: option.allowedDataClasses,
      routeOptionId: option.optionId,
      adapterRevision: option.adapterRevision,
      routeRevision: option.routeRevision,
      ...(option.deploymentRevision === null ? {} : { deploymentRevisionId: option.deploymentRevision }),
      ...(option.capabilityRevision === null ? {} : { capabilityRevisionId: option.capabilityRevision }),
      ...(option.tariffRevision === null ? {} : { tariffRevisionId: option.tariffRevision }),
      ...(option.routeControlEpoch === null ? {} : { routeControlEpoch: option.routeControlEpoch }),
      ...(option.credentialSourceKind === null ? {} : { credentialSourceKind: option.credentialSourceKind }),
      ...(option.operation === null ? {} : { operation: option.operation }),
      ...(option.grantRef === null ? {} : { grantRef: option.grantRef }),
      ...(option.credentialEpoch === null ? {} : { credentialEpoch: option.credentialEpoch }),
      ...(option.localControlEpoch === null ? {} : { localControlEpoch: option.localControlEpoch }),
      ...(option.executionKind === "local" ? { localAdapterProofRef: proofDigest } : {}),
      inputUpper: String(option.inputTokenUpper),
      outputUpper: String(option.outputTokenUpper),
      attemptMax: option.attemptMax,
      deadlineUtc,
      requiredGateIds: planNode.requiredGateIds,
    });
  }

  const { stageGeneration, predecessorBindingDigest } = construction.data;
  const body: BindingBody = {
    schemaVersion: 1,
    mode: input.data.mode,
    lane: input.data.lane,
    intakeDigest: input.data.plan.body.intakeDigest,
    dataPolicyDigest: input.data.dataPolicyDigest,
    dataClassificationDigest: input.data.dataClassificationDigest,
    requiredDataClasses: input.data.requiredDataClasses,
    planDigest: input.data.plan.digest,
    catalogDigest: input.data.catalogDigest,
    routeDecisionDigest: decision.digest,
    policyRevision: input.data.policy.revision,
    costModelRevision: input.data.costModelRevision,
    qualityEvidenceRefs: [...qualityEvidenceRefs].sort(),
    selectionBasis: decision.selectionBasis,
    stageGeneration,
    allocationSetDigest: routeAllocationSetDigestV1({ tokensAndCharges }),
    tokensAndCharges,
    nodes,
    ...(predecessorBindingDigest ? { predecessorBindingDigest } : {}),
  };
  const sealed = sealRouteBindingV1(body);
  return sealed ? verifyRouteBindingAgainstDecisionV1(sealed, decision, input.data) : null;
}

/** Hash the exact per-resource bounds, allocation IDs, and per-node ceilings. */
export function routeAllocationSetDigestV1(value: Pick<BindingBody, "tokensAndCharges">): string {
  return digestJson({
    schemaVersion: 1,
    tokensAndCharges: value.tokensAndCharges,
  });
}

/** Canonically seal a binding. A digest provides integrity, not authorization or proof of allocated funds. */
export function sealRouteBindingV1(value: unknown): RouteBinding | null {
  const parsed = RouteBindingBodyV1.safeParse(value);
  if (!parsed.success || routeAllocationSetDigestV1(parsed.data) !== parsed.data.allocationSetDigest) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

export function verifyRouteBindingV1(value: unknown): RouteBinding | null {
  const parsed = RouteBindingV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest && routeAllocationSetDigestV1(body) === body.allocationSetDigest ? parsed.data : null;
}

/** Recompute the exact resource ceilings implied by the selected node options. */
function aggregateSelectedResourcesV1(
  input: RouteSearchInput,
  assignments: RouteSearchDecision["assignments"],
): Array<Omit<BindingBody["tokensAndCharges"][number], "allocationId">> | null {
  const totals = new Map<string, {
    accountRef: string;
    resource: BindingBody["tokensAndCharges"][number]["resource"];
    windowRef: string;
    upper: bigint;
    evidenceIds: Set<string>;
    nodeAllocations: Array<{ nodeId: string; upper: string }>;
  }>();
  for (const assignment of assignments) {
    const option = input.routes.find((item) => item.optionId === assignment.optionId);
    if (!option) return null;
    for (const line of option.costLines) {
      const upper = BigInt(line.upper);
      if (upper === 0n) continue;
      const key = `${line.accountRef}\0${line.resource}\0${line.windowRef}`;
      const aggregate = totals.get(key) ?? {
        accountRef: line.accountRef,
        resource: line.resource,
        windowRef: line.windowRef,
        upper: 0n,
        evidenceIds: new Set<string>(),
        nodeAllocations: [],
      };
      aggregate.upper += upper;
      if (aggregate.upper.toString().length > 24) return null;
      for (const evidenceId of line.evidenceIds) aggregate.evidenceIds.add(evidenceId);
      aggregate.nodeAllocations.push({ nodeId: assignment.nodeId, upper: line.upper });
      totals.set(key, aggregate);
    }
  }
  return [...totals.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, item]) => ({
      accountRef: item.accountRef,
      resource: item.resource,
      windowRef: item.windowRef,
      upper: item.upper.toString(),
      evidenceIds: [...item.evidenceIds].sort(),
      nodeAllocations: item.nodeAllocations.sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0),
    }));
}

/** Verify that each sealed node pins the exact option selected by a digest-valid routing decision. */
export function verifyRouteBindingAgainstDecisionV1(bindingValue: unknown, decisionValue: unknown, inputValue: unknown): RouteBinding | null {
  const binding = verifyRouteBindingV1(bindingValue);
  const input = RouteSearchInputV1.safeParse(inputValue);
  const decision = input.success ? validateRouteSearchDecisionV1(decisionValue, input.data) : null;
  if (!binding || !input.success || !decision || decision.status === "blocked"
    || binding.routeDecisionDigest !== decision.digest
    || binding.planDigest !== decision.planDigest
    || binding.intakeDigest !== input.data.plan.body.intakeDigest
    || binding.mode !== input.data.mode || binding.lane !== input.data.lane
    || binding.policyRevision !== input.data.policy.revision
    || binding.catalogDigest !== input.data.catalogDigest
    || binding.dataClassificationDigest !== input.data.dataClassificationDigest
    || digestJson(binding.requiredDataClasses) !== digestJson(input.data.requiredDataClasses)
    || binding.costModelRevision !== input.data.costModelRevision
    || binding.selectionBasis !== decision.selectionBasis
    || binding.nodes.length !== decision.assignments.length) return null;

  const expectedResources = aggregateSelectedResourcesV1(input.data, decision.assignments);
  const receivedResources = binding.tokensAndCharges.map(({ allocationId: _allocationId, ...line }) => line);
  if (!expectedResources || digestJson(expectedResources) !== digestJson(receivedResources)) return null;

  const qualityRefs: string[] = [];
  for (const assignment of decision.assignments) {
    const option = input.data.routes.find((item) => item.optionId === assignment.optionId);
    const evidenceDigest = option?.executionKind === "model"
      ? option.qualification?.digest
      : option?.localProof?.digest;
    if (!evidenceDigest) return null;
    qualityRefs.push(evidenceDigest);
  }
  const expectedQualityRefs = [...new Set(qualityRefs)].sort();
  if (digestJson(binding.qualityEvidenceRefs) !== digestJson(expectedQualityRefs)) return null;

  const bindings = new Map(binding.nodes.map((node) => [node.nodeId, node]));
  if (bindings.size !== decision.assignments.length) return null;
  for (const assignment of decision.assignments) {
    const node = bindings.get(assignment.nodeId);
    const planNode = input.data.plan.body.nodes.find((item) => item.id === assignment.nodeId);
    const option = input.data.routes.find((item) => item.optionId === assignment.optionId);
    const classification = input.data.classificationReceipts.find((item) => item.nodeId === assignment.nodeId)?.receipt;
    const evaluatedAtMs = Date.parse(input.data.evaluatedAtUtc);
    const deadlineMs = node ? Date.parse(node.deadlineUtc) : Number.NaN;
    const maximumDeadlineMs = option
      ? BigInt(evaluatedAtMs) + BigInt(option.maxWallMsPerAttempt) * BigInt(option.attemptMax)
      : null;
    if (!node || !planNode || !option || node.routeOptionId !== assignment.optionId
      || node.routeRevision !== assignment.routeRevision || node.deploymentRevisionId !== (assignment.deploymentRevision ?? undefined)
      || node.adapterRevision !== option.adapterRevision || node.executionKind !== option.executionKind
      || digestJson(node.requiredGateIds) !== digestJson(planNode.requiredGateIds)
      || (classification === undefined
        ? node.dataClassificationDigest !== undefined || node.requiredDataClasses !== undefined
        : node.dataClassificationDigest !== ("dataClassificationDigest" in classification
          ? classification.dataClassificationDigest : classification.digest)
          || digestJson(node.requiredDataClasses) !== digestJson(classification.requiredDataClasses))
      || !Number.isFinite(deadlineMs) || deadlineMs <= evaluatedAtMs
      || maximumDeadlineMs === null || BigInt(deadlineMs) > maximumDeadlineMs
      || node.capabilityRevisionId !== (option.capabilityRevision ?? undefined)
      || node.routeControlEpoch !== (option.routeControlEpoch ?? undefined)
      || node.localControlEpoch !== (option.localControlEpoch ?? undefined)
      || node.grantRef !== (option.grantRef ?? undefined) || node.credentialEpoch !== (option.credentialEpoch ?? undefined)
      || node.credentialSourceKind !== (option.credentialSourceKind ?? undefined)
      || node.operation !== (option.operation ?? undefined)
      || node.tariffRevisionId !== (option.tariffRevision ?? undefined) || node.attemptMax !== option.attemptMax
      || node.inputUpper !== String(option.inputTokenUpper) || node.outputUpper !== String(option.outputTokenUpper)
      || (node.localAdapterProofRef !== undefined && node.localAdapterProofRef !== option.localProof?.digest)) return null;
  }
  return binding;
}
