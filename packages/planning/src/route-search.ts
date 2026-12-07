import { digestJson } from "@noitra/admission";
import { EXECUTION_MAX_ATTEMPTS_V1, PlanCandidateV1, PositivePostgresBigintTextV1 } from "@noitra/contracts/v1";
import { DataClassificationReceiptV1 } from "@noitra/execution";
import { FutureInputClassificationEnvelopeV1, FutureInputPromptByteBoundV1 } from "@noitra/contracts/v2";
import { z } from "zod";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const UintText = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const PositiveUintText = z.string().regex(/^[1-9][0-9]{0,23}$/);
const AccountRevisionText = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n, "Revision must fit a PostgreSQL bigint.");
const ReservationKey = z.string().min(8).max(180).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const ClassIds = z.array(Id).min(1).max(64)
  .refine((ids) => new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id),
    "Data class identifiers must be unique and in stable ASCII order.");
function parseUintText(value: unknown): bigint | null {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,23})$/.test(value) ? BigInt(value) : null;
}
const Mode = z.enum(["work", "war_soul", "war_noitra"]);
const Lane = z.enum(["soul", "noitra"]);

const RouteQualificationBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  routeRevision: Id,
  deploymentRevision: Id,
  recipeRevision: Id,
  taskStratumDigest: Digest,
  verifierRevision: Id,
  studyDigest: Digest,
  sampleCount: z.number().int().min(1).max(100_000_000),
  confidencePpm: z.number().int().min(1).max(999_999),
  lowerBoundVerifiedPassPpm: z.number().int().min(0).max(1_000_000),
  evaluatedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  revocationEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).refine((value) => Date.parse(value.evaluatedAtUtc) < Date.parse(value.validUntilUtc), "Invalid qualification interval.");

export const RouteQualificationV1 = z.strictObject({
  ...RouteQualificationBodyV1.shape,
  digest: Digest,
});

export type RouteQualification = z.infer<typeof RouteQualificationV1>;

export function sealRouteQualificationV1(value: unknown): RouteQualification | null {
  const parsed = RouteQualificationBodyV1.safeParse(value);
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

const LocalAdapterProofBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  routeRevision: Id,
  adapterRevision: Id,
  recipeRevision: Id,
  taskStratumDigest: Digest,
  implementationDigest: Digest,
  conformanceStudyDigest: Digest,
  evaluatorRevision: Id,
  evaluatedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  revocationEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).refine((value) => Date.parse(value.evaluatedAtUtc) < Date.parse(value.validUntilUtc), "Invalid local adapter proof interval.");

export const LocalAdapterProofV1 = z.strictObject({ ...LocalAdapterProofBodyV1.shape, digest: Digest });
export type LocalAdapterProof = z.infer<typeof LocalAdapterProofV1>;

export function sealLocalAdapterProofV1(value: unknown): LocalAdapterProof | null {
  const parsed = LocalAdapterProofBodyV1.safeParse(value);
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

const CostLineV1 = z.strictObject({
  accountRef: Id,
  resource: z.enum(["usd_micros", "provider_exposure_micros", "token", "request", "credit_unit", "concurrency", "compute_ms"]),
  windowRef: Id,
  upper: PositiveUintText,
  evidenceIds: z.array(Id).min(1).max(16).refine((ids) => new Set(ids).size === ids.length),
});

export const RouteOptionV1 = z.strictObject({
  optionId: Id,
  nodeId: Id,
  adapterRevision: Id,
  routeRevision: Id,
  deploymentRevision: Id.nullable(),
  capabilityRevision: Id.nullable(),
  grantRef: Id.nullable(),
  credentialSourceKind: z.enum(["byok_entitlement", "managed_pool_grant"]).nullable(),
  routeControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(),
  localControlEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(),
  credentialEpoch: PositivePostgresBigintTextV1.nullable(),
  dataPolicyDigest: Digest,
  allowedDataClasses: ClassIds,
  /** Exact provider operation supplied by the verified route authority source. */
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/).nullable(),
  tariffRevision: Id.nullable(),
  costModelRevision: Id,
  comparisonGroup: Id,
  executionKind: z.enum(["model", "local"]),
  mode: Mode,
  lane: Lane,
  published: z.boolean(),
  notRevoked: z.boolean(),
  grantCurrent: z.boolean(),
  entitlementCurrent: z.boolean(),
  destinationAllowed: z.boolean(),
  capabilitiesVerified: z.boolean(),
  requiredCapabilityIds: z.array(Id).max(64).refine((ids) => new Set(ids).size === ids.length),
  satisfiedCapabilityIds: z.array(Id).max(64).refine((ids) => new Set(ids).size === ids.length),
  inputTokenUpper: z.number().int().min(0).max(2_147_483_647),
  outputTokenUpper: z.number().int().min(0).max(2_147_483_647),
  contextTokenLimit: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  attemptMax: z.number().int().min(1).max(100),
  dispatchesPerAttempt: z.number().int().min(0).max(100),
  /** Evidence-backed observed p95 per attempt; null until this route has enough qualified measurements. */
  p95WallMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(),
  /** Enforced per-attempt deadline; aggregate multiplies by attemptMax. */
  maxWallMsPerAttempt: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  /** Conservative provider-tariff exposure estimate across all attempts; BYOK enforcement uses internal quota and this is not an invoice cap. */
  upperBoundUsdMicros: UintText.nullable(),
  expectedCostUsdMicros: UintText.nullable(),
  localProof: LocalAdapterProofV1.nullable(),
  /** Includes the full tariff exposure above and all other resource ceilings for all attempts. */
  costLines: z.array(CostLineV1).min(1).max(32),
  qualification: RouteQualificationV1.nullable(),
  independentVerifier: z.boolean(),
}).superRefine((option, ctx) => {
  const costKeys = option.costLines.map((line) => `${line.accountRef}\u0000${line.resource}\u0000${line.windowRef}`);
  if (new Set(costKeys).size !== costKeys.length
    || costKeys.some((key, index) => index > 0 && costKeys[index - 1]! >= key)) {
    ctx.addIssue({ code: "custom", message: "Cost lines must be unique and sorted by payer, resource and window." });
  }
  if (option.executionKind === "model" && (option.deploymentRevision === null || option.capabilityRevision === null
    || option.tariffRevision === null || option.routeControlEpoch === null || option.localControlEpoch !== null || option.localProof !== null)) {
    ctx.addIssue({ code: "custom", message: "Model routes require exact deployment, capability, tariff and route-control pins and cannot claim a local proof." });
  }
  if (option.executionKind === "model" && (option.grantRef === null || option.credentialEpoch === null || option.credentialSourceKind === null)) {
    ctx.addIssue({ code: "custom", message: "Model routes must pin a current authorization source and credential epoch." });
  }
  if (option.executionKind === "model" && option.attemptMax > EXECUTION_MAX_ATTEMPTS_V1) {
    ctx.addIssue({ code: "custom", path: ["attemptMax"], message: `Model routes cannot exceed the ${EXECUTION_MAX_ATTEMPTS_V1}-attempt execution contract.` });
  }
  if (option.executionKind === "local" && (option.deploymentRevision !== null || option.capabilityRevision !== null || option.tariffRevision !== null
    || option.routeControlEpoch !== null || option.localControlEpoch === null || option.grantRef !== null || option.credentialSourceKind !== null
    || option.credentialEpoch !== null || option.qualification !== null || option.localProof === null)) {
    ctx.addIssue({ code: "custom", message: "Local routes require a local proof and cannot claim a model deployment qualification." });
  }
  const exposureResource = option.credentialSourceKind === "byok_entitlement" ? "provider_exposure_micros" : "usd_micros";
  if (option.executionKind === "model" && option.costLines.some((line) =>
    line.resource === (option.credentialSourceKind === "byok_entitlement" ? "usd_micros" : "provider_exposure_micros"))) {
    ctx.addIssue({ code: "custom", path: ["costLines"], message: "A model route must use the exposure resource that matches its payer type." });
  }
  const usdLines = option.costLines.filter((line) => line.resource === exposureResource).map((line) => parseUintText(line.upper));
  const upper = parseUintText(option.upperBoundUsdMicros);
  if (upper !== null && usdLines.every((line): line is bigint => line !== null)
    && usdLines.reduce((sum, line) => sum + line, 0n) !== upper) {
    ctx.addIssue({ code: "custom", message: "The cost upper bound must equal the route's scoped exposure reservation lines." });
  }
  const expected = parseUintText(option.expectedCostUsdMicros);
  if (expected !== null && upper !== null && expected > upper) {
    ctx.addIssue({ code: "custom", message: "Expected cost cannot exceed its conservative upper bound." });
  }
});
export type RouteOption = z.infer<typeof RouteOptionV1>;

export const RouteBudgetBucketV1 = z.strictObject({
  accountRef: Id,
  /** Exact workspace-scoped ledger account selected when the route snapshot was read. */
  budgetAccountId: z.uuid(),
  /** Decimal bigint revision, preserved as text to avoid JavaScript precision loss. */
  budgetAccountRevision: AccountRevisionText,
  /** Parent admission hold backing this lane's allocatable capacity. */
  reservationKey: ReservationKey,
  resource: CostLineV1.shape.resource,
  windowRef: Id,
  /** Free capacity within the pinned parent hold, not unreserved account balance. */
  available: UintText,
}).superRefine((bucket, ctx) => {
  // A budget account is already scoped to one resource and billing period. The
  // account UUID, without separators, is its stable opaque window reference.
  if (bucket.windowRef !== bucket.budgetAccountId.replaceAll("-", "")) {
    ctx.addIssue({ code: "custom", message: "The budget window reference must pin the exact ledger account." });
  }
});
export type RouteBudgetBucket = z.infer<typeof RouteBudgetBucketV1>;

/** Validate a database budget snapshot and its one-to-one ledger/hold identity. */
export function validateRouteBudgetBucketsV1(value: unknown): RouteBudgetBucket[] | null {
  const parsed = z.array(RouteBudgetBucketV1).max(256).safeParse(value);
  if (!parsed.success) return null;
  const buckets = parsed.data;
  if (new Set(buckets.map((bucket) => `${bucket.accountRef}\0${bucket.resource}\0${bucket.windowRef}`)).size !== buckets.length
    || new Set(buckets.map((bucket) => bucket.budgetAccountId)).size !== buckets.length
    || new Set(buckets.map((bucket) => bucket.reservationKey)).size !== buckets.length) return null;
  return buckets;
}

export const RouteSearchPolicyV1 = z.strictObject({
  revision: Id,
  minimumSampleCount: z.number().int().min(1).max(100_000_000),
  minimumConfidencePpm: z.number().int().min(1).max(999_999),
  minimumVerifiedPassPpm: z.number().int().min(0).max(1_000_000),
  approvedVerifierRevisions: z.array(Id).max(64).refine((ids) => new Set(ids).size === ids.length),
  approvedLocalEvaluatorRevisions: z.array(Id).max(64).refine((ids) => new Set(ids).size === ids.length),
  currentRevocationEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  maxExposureUsdMicros: UintText,
  /** Legacy V1 profiles may omit this; calibrated V2 routing may not. */
  maxTariffAgeMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  maxWallMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  maxSearchExpansions: z.number().int().min(1).max(256),
  maxBeamWidth: z.number().int().min(1).max(16),
  maxOptionsPerNode: z.number().int().min(1).max(4),
  independentVerifierGateIds: z.array(Id).max(32).refine((ids) => new Set(ids).size === ids.length),
});

export const RouteSearchInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  plan: PlanCandidateV1,
  mode: Mode,
  lane: Lane,
  policyRevisionId: z.uuid(),
  catalogSnapshotId: z.uuid(),
  catalogDigest: Digest,
  costModelRevisionId: z.uuid(),
  costModelRevision: Id,
  dataPolicyDigest: Digest,
  dataClassificationDigest: Digest,
  requiredDataClasses: ClassIds,
  classificationReceipts: z.array(z.strictObject({
    nodeId: Id,
    receipt: z.union([DataClassificationReceiptV1, FutureInputClassificationEnvelopeV1]),
  })).max(16)
    .refine((items) => new Set(items.map((item) => item.nodeId)).size === items.length
      && items.every((item, index) => index === 0 || items[index - 1]!.nodeId < item.nodeId),
    "Per-node classification receipts must be unique and sorted by stable ASCII node ID."),
  futureInputBounds: z.array(z.strictObject({ nodeId: Id, bound: FutureInputPromptByteBoundV1 })).max(16).optional(),
  taskStratumDigest: Digest,
  evaluatedAtUtc: z.iso.datetime(),
  policy: RouteSearchPolicyV1,
  requiredDeploymentRevision: Id.nullable(),
  budgetBuckets: z.array(RouteBudgetBucketV1).max(256),
  routes: z.array(RouteOptionV1).max(1024),
}).superRefine((input, ctx) => {
  if (new Set(input.budgetBuckets.map((b) => `${b.accountRef}\0${b.resource}\0${b.windowRef}`)).size !== input.budgetBuckets.length) {
    ctx.addIssue({ code: "custom", message: "Budget buckets must be unique." });
  }
  if (new Set(input.budgetBuckets.map((b) => b.budgetAccountId)).size !== input.budgetBuckets.length) {
    ctx.addIssue({ code: "custom", message: "A ledger account can appear only once in a route-search snapshot." });
  }
  if (new Set(input.budgetBuckets.map((b) => b.reservationKey)).size !== input.budgetBuckets.length) {
    ctx.addIssue({ code: "custom", message: "A parent reservation can back only one route-search budget bucket." });
  }
  if (new Set(input.routes.map((r) => r.optionId)).size !== input.routes.length) {
    ctx.addIssue({ code: "custom", message: "Route option IDs must be unique." });
  }
  const gateIds = new Set(input.plan.body.mandatoryChecks.map((gate) => gate.gateId));
  if (input.policy.independentVerifierGateIds.some((id) => !gateIds.has(id))) {
    ctx.addIssue({ code: "custom", message: "Independent verifier policy references a gate outside this plan." });
  }
  if (input.mode !== input.plan.body.mode || input.lane !== input.plan.body.lane
    || (input.mode === "work" && input.lane !== "noitra")
    || (input.mode === "war_soul" && (input.lane !== "soul" || input.requiredDeploymentRevision === null))
    || (input.mode === "war_noitra" && input.lane !== "noitra")
    || (input.mode !== "war_soul" && input.requiredDeploymentRevision !== null)) {
    ctx.addIssue({ code: "custom", message: "Route search mode or lane pins do not match the plan." });
  }
  if (input.routes.some((route) => route.costModelRevision !== input.costModelRevision)) {
    ctx.addIssue({ code: "custom", message: "Every route option must use the exact cost-model revision pinned by this search." });
  }
  if (input.routes.some((route) => route.dataPolicyDigest !== input.dataPolicyDigest)) {
    ctx.addIssue({ code: "custom", message: "Every route option must use the exact data policy bound to the task-classification snapshot." });
  }
  const modelNodeIds = [...new Set(input.routes.filter((route) => route.executionKind === "model").map((route) => route.nodeId))].sort();
  const receiptNodeIds = input.classificationReceipts.map((item) => item.nodeId);
  const classUnion = [...new Set(input.classificationReceipts.flatMap((item) => item.receipt.requiredDataClasses))].sort();
  const requiredClasses = classUnion.length > 0 ? classUnion : ["workspace_private"];
  const classificationSetDigest = digestJson({
    schemaVersion: 1,
    receipts: input.classificationReceipts.map(({ nodeId, receipt }) => ({
      nodeId,
      digest: "dataClassificationDigest" in receipt ? receipt.dataClassificationDigest : receipt.digest,
    })),
  });
  if (JSON.stringify(modelNodeIds) !== JSON.stringify(receiptNodeIds)) {
    ctx.addIssue({ code: "custom", path: ["classificationReceipts"], message: "Every model-routed plan node requires exactly one exact-prompt classification receipt or future-input classification envelope." });
  }
  if (classificationSetDigest !== input.dataClassificationDigest
    || JSON.stringify(requiredClasses) !== JSON.stringify(input.requiredDataClasses)) {
    ctx.addIssue({ code: "custom", path: ["classificationReceipts"], message: "Route-level classification pins must match the exact per-node receipt set." });
  }
  const futureReceipts = input.classificationReceipts.filter((item) => "futureInputBoundDigest" in item.receipt);
  const futureBounds = input.futureInputBounds ?? [];
  if (new Set(futureBounds.map((item) => item.nodeId)).size !== futureBounds.length
    || futureReceipts.length !== futureBounds.length) {
    ctx.addIssue({ code: "custom", path: ["futureInputBounds"], message: "Every future-input classification envelope requires exactly one node-scoped byte bound." });
  }
  for (const { nodeId, bound } of futureBounds) {
    const { digest, ...body } = bound;
    const node = input.plan.body.nodes.find((item) => item.id === nodeId);
    const edges = node?.inputs.filter((item) => item.kind === "edge") ?? [];
    const edgeKeys = edges.map((item) => `${item.producerId}\0${item.port}`).sort();
    const outputKeys = bound.outputs.map((item) => `${item.producerNodeId}\0${item.port}`);
    const envelope = futureReceipts.find((item) => item.nodeId === nodeId)?.receipt;
    if (digestJson(body) !== digest || bound.candidateDigest !== input.plan.digest || bound.nodeId !== nodeId
      || !node || node.kind !== "generate" || edges.length === 0
      || JSON.stringify([...new Set(edgeKeys)]) !== JSON.stringify(outputKeys)
      || bound.outputs.some((output) => {
        const producer = input.plan.body.nodes.find((item) => item.id === output.producerNodeId);
        const port = producer?.outputs.find((item) => item.port === output.port);
        return !producer || !port || port.schemaRef !== output.schemaRef
          || producer.limits.maxMaterializedBytes !== output.maxMaterializedBytes;
      })
      || !envelope || !("futureInputBoundDigest" in envelope)
      || envelope.futureInputBoundDigest !== bound.digest
      || envelope.taxonomyDigest !== bound.taxonomyDigest || envelope.taxonomyRevision !== bound.taxonomyRevision) {
      ctx.addIssue({ code: "custom", path: ["futureInputBounds"], message: "Future-input bounds, plan edges, and classification envelopes must have exact matching digests and schema pins." });
    }
  }
});

export const RouteSearchDecisionV1 = z.strictObject({
  schemaVersion: z.literal(1),
  inputDigest: Digest,
  planDigest: Digest,
  status: z.enum(["selected", "selected_approximate", "blocked"]),
  reasonCode: z.enum(["ROUTE_ASSIGNMENT_SELECTED", "SEARCH_LIMIT", "NO_ELIGIBLE_ASSIGNMENT", "COST_BASIS_INCOMPARABLE", "PLAN_INTEGRITY_FAILED"]),
  selectionBasis: z.enum(["expected", "upper_bound", "none"]),
  assignments: z.array(z.strictObject({ nodeId: Id, optionId: Id, routeRevision: Id, deploymentRevision: Id.nullable() })).max(16),
  upperBoundUsdMicros: UintText.nullable(),
  expectedCostUsdMicros: UintText.nullable(),
  outputTokenUpper: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  dispatchAttemptsUpper: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  wallUpperMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** Null if any selected route lacks a qualified latency estimate. */
  p95WallEstimateMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  expansions: z.number().int().min(0).max(256),
  prunedBySearchCap: z.boolean(),
  rejectedOptions: z.array(z.strictObject({ optionId: Id, reasonCodes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).min(1).max(16) })).max(1024),
  digest: Digest,
});

export type RouteSearchInput = z.infer<typeof RouteSearchInputV1>;
export type RouteSearchDecision = z.infer<typeof RouteSearchDecisionV1>;
type Option = RouteOption;
type Node = RouteSearchInput["plan"]["body"]["nodes"][number];
type Assignment = Map<string, Option>;

const ascii = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const bucketKey = (item: Pick<z.infer<typeof CostLineV1>, "accountRef" | "resource" | "windowRef">): string =>
  `${item.accountRef}\0${item.resource}\0${item.windowRef}`;

function orderedNodes(nodes: Node[]): Node[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const indegree = new Map(nodes.map((node) => [node.id, node.dependsOn.length]));
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const node of nodes) for (const parent of node.dependsOn) {
    const children = outgoing.get(parent);
    if (!children) return [];
    children.push(node.id);
  }
  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id).sort(ascii);
  const result: Node[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    const node = byId.get(id);
    if (!node) return [];
    result.push(node);
    for (const child of outgoing.get(id) ?? []) {
      const remaining = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, remaining);
      if (remaining === 0) { ready.push(child); ready.sort(ascii); }
    }
  }
  return result.length === nodes.length ? result : [];
}

function planIsPinned(input: RouteSearchInput): boolean {
  const plan = input.plan;
  if (digestJson(plan.body) !== plan.digest || plan.body.mode !== input.mode) return false;
  if ((input.mode === "work" && input.lane !== "noitra")
    || (input.mode === "war_soul" && input.lane !== "soul")
    || (input.mode === "war_noitra" && input.lane !== "noitra")) return false;
  let bytes = 0n; let tokens = 0n; let dispatches = 0n; let wall = 0n;
  for (const node of plan.body.nodes) {
    const attempts = BigInt(node.limits.maxAttempts);
    bytes += BigInt(node.limits.maxMaterializedBytes) * attempts;
    tokens += BigInt(node.limits.maxOutputTokens) * attempts;
    dispatches += BigInt(node.limits.maxDispatches) * attempts;
    wall += BigInt(node.limits.maxWallMs) * attempts;
  }
  return plan.resourceUpperBound.maxMaterializedBytes === Number(bytes)
    && plan.resourceUpperBound.maxOutputTokens === Number(tokens)
    && plan.resourceUpperBound.maxDispatchAttempts === Number(dispatches)
    && plan.resourceUpperBound.maxWallMs === Number(wall)
    && orderedNodes(plan.body.nodes).length === plan.body.nodes.length;
}

function qualityValid(option: Option, input: RouteSearchInput): boolean {
  if (option.executionKind === "local") {
    const proof = option.localProof;
    if (!proof) return false;
    const { digest, ...body } = proof;
    return digestJson(body) === digest && proof.routeRevision === option.routeRevision
      && proof.adapterRevision === option.adapterRevision && proof.recipeRevision === input.plan.body.recipeRevision
      && proof.taskStratumDigest === input.taskStratumDigest
      && input.policy.approvedLocalEvaluatorRevisions.includes(proof.evaluatorRevision)
      && Date.parse(proof.evaluatedAtUtc) <= Date.parse(input.evaluatedAtUtc)
      && Date.parse(input.evaluatedAtUtc) < Date.parse(proof.validUntilUtc)
      && proof.revocationEpoch === input.policy.currentRevocationEpoch;
  }
  const q = option.qualification;
  if (!q || option.deploymentRevision === null) return false;
  const { digest, ...body } = q;
  return digestJson(body) === digest && q.routeRevision === option.routeRevision
    && q.deploymentRevision === option.deploymentRevision && q.recipeRevision === input.plan.body.recipeRevision
    && q.taskStratumDigest === input.taskStratumDigest
    && Date.parse(q.evaluatedAtUtc) <= Date.parse(input.evaluatedAtUtc)
    && Date.parse(input.evaluatedAtUtc) < Date.parse(q.validUntilUtc)
    && q.revocationEpoch === input.policy.currentRevocationEpoch
    && q.sampleCount >= input.policy.minimumSampleCount
    && q.confidencePpm >= input.policy.minimumConfidencePpm
    && input.policy.approvedVerifierRevisions.includes(q.verifierRevision)
    && q.lowerBoundVerifiedPassPpm >= input.policy.minimumVerifiedPassPpm;
}

function rejectionCodes(option: Option, node: Node, input: RouteSearchInput): string[] {
  const codes: string[] = [];
  if (!option.published || !option.notRevoked || !option.grantCurrent || !option.entitlementCurrent) codes.push("ROUTE_NOT_CURRENT");
  if (option.executionKind === "model" && option.operation === null) codes.push("ROUTE_OPERATION_UNBOUND");
  const classification = input.classificationReceipts.find((item) => item.nodeId === option.nodeId)?.receipt;
  if (!option.destinationAllowed || (classification !== undefined
    && classification.requiredDataClasses.some((classId) => !option.allowedDataClasses.includes(classId)))
    || option.executionKind === "model" && classification === undefined) {
    codes.push("ROUTE_SCOPE_DENIED");
  }
  if (!option.capabilitiesVerified || node.capabilityRequirementIds.some((id) => !option.satisfiedCapabilityIds.includes(id))
    || option.requiredCapabilityIds.some((id) => !option.satisfiedCapabilityIds.includes(id))) codes.push("ROUTE_CAPABILITY_UNVERIFIED");
  if (option.mode !== input.mode || option.lane !== input.lane) codes.push("ROUTE_MODE_MISMATCH");
  if (input.mode === "war_soul" && option.executionKind === "model" && input.requiredDeploymentRevision !== option.deploymentRevision) codes.push("ROUTE_PIN_MISMATCH");
  if (option.inputTokenUpper + option.outputTokenUpper > option.contextTokenLimit || option.outputTokenUpper > option.maxOutputTokens
    || option.outputTokenUpper > node.limits.maxOutputTokens || option.attemptMax > node.limits.maxAttempts) codes.push("ROUTE_CONTEXT_OR_NODE_LIMIT");
  if (option.dispatchesPerAttempt > node.limits.maxDispatches
    || option.executionKind === "local" && option.dispatchesPerAttempt !== 0
    || option.executionKind === "model" && option.dispatchesPerAttempt < 1) codes.push("ROUTE_DISPATCH_LIMIT");
  if (option.maxWallMsPerAttempt > node.limits.maxWallMs
    || BigInt(option.maxWallMsPerAttempt) * BigInt(option.attemptMax) > BigInt(node.limits.maxWallMs) * BigInt(node.limits.maxAttempts)
    || option.p95WallMs !== null && option.p95WallMs > option.maxWallMsPerAttempt) codes.push("ROUTE_LATENCY_LIMIT");
  if (option.upperBoundUsdMicros === null || option.costLines.some((line) => line.evidenceIds.length === 0)) codes.push("ROUTE_EXPOSURE_UNBOUNDED");
  if (!qualityValid(option, input)) codes.push("ROUTE_QUALITY_UNQUALIFIED");
  return codes.sort(ascii);
}

function aggregate(assignment: Assignment): { upper: bigint; expected: bigint | null; buckets: Map<string, bigint>; wall: bigint; p95Wall: bigint | null; outputTokens: bigint; dispatches: bigint; basis: string | null } {
  let upper = 0n; let expected = 0n; let expectedKnown = true; let wall = 0n; let p95Wall = 0n; let p95Known = true; let outputTokens = 0n; let dispatches = 0n; let basis: string | null = null;
  const buckets = new Map<string, bigint>();
  let basisSeen = false;
  for (const option of assignment.values()) {
    upper += BigInt(option.upperBoundUsdMicros!);
    const optionBasis = `${option.comparisonGroup}@${option.costModelRevision}`;
    if (option.expectedCostUsdMicros === null || basisSeen && basis !== optionBasis) expectedKnown = false;
    if (!basisSeen) { basis = optionBasis; basisSeen = true; }
    else if (basis !== optionBasis) basis = null;
    if (option.expectedCostUsdMicros !== null) expected += BigInt(option.expectedCostUsdMicros);
    const attempts = BigInt(option.attemptMax);
    wall += BigInt(option.maxWallMsPerAttempt) * attempts;
    if (option.p95WallMs === null) p95Known = false;
    else p95Wall += BigInt(option.p95WallMs) * attempts;
    outputTokens += BigInt(option.outputTokenUpper) * attempts;
    dispatches += BigInt(option.dispatchesPerAttempt) * attempts;
    for (const line of option.costLines) {
      const key = bucketKey(line);
      buckets.set(key, (buckets.get(key) ?? 0n) + BigInt(line.upper));
    }
  }
  return { upper, expected: expectedKnown ? expected : null, buckets, wall, p95Wall: p95Known ? p95Wall : null, outputTokens, dispatches, basis };
}

function fitsBudgets(assignment: Assignment, input: RouteSearchInput): boolean {
  const total = aggregate(assignment);
  if (total.upper > BigInt(input.policy.maxExposureUsdMicros) || total.wall > BigInt(input.policy.maxWallMs)
    || total.outputTokens > BigInt(input.plan.resourceUpperBound.maxOutputTokens)
    || total.dispatches > BigInt(input.plan.resourceUpperBound.maxDispatchAttempts)
    || total.wall > BigInt(input.plan.resourceUpperBound.maxWallMs)) return false;
  const available = new Map(input.budgetBuckets.map((bucket) => [bucketKey(bucket), BigInt(bucket.available)]));
  for (const [key, value] of total.buckets) if (value > (available.get(key) ?? -1n)) return false;
  return true;
}

function independentGatesHold(assignment: Assignment, input: RouteSearchInput): boolean {
  const byId = new Map(input.plan.body.nodes.map((node) => [node.id, node]));
  for (const gate of input.plan.body.mandatoryChecks) {
    const verifier = assignment.get(gate.nodeId);
    if (!verifier) continue;
    for (const targetId of gate.targetIds) {
      const target = assignment.get(targetId);
      const targetNode = byId.get(targetId);
      if (!target || targetNode?.kind === "verify") continue;
      if (input.policy.independentVerifierGateIds.includes(gate.gateId)
        && (!verifier.independentVerifier ||
          (target.deploymentRevision !== null && target.deploymentRevision === verifier.deploymentRevision)
          || (target.deploymentRevision === null && verifier.deploymentRevision === null && target.adapterRevision === verifier.adapterRevision))) return false;
    }
  }
  return true;
}

function assignmentKey(assignment: Assignment): string {
  return digestJson([...assignment].sort(([a], [b]) => ascii(a, b)).map(([nodeId, option]) => [nodeId, option.optionId]));
}

function compareAssignments(a: Assignment, b: Assignment, basis: "expected" | "upper_bound"): number {
  const aa = aggregate(a); const bb = aggregate(b);
  const primaryA = basis === "expected" ? aa.expected! : aa.upper;
  const primaryB = basis === "expected" ? bb.expected! : bb.upper;
  if (primaryA !== primaryB) return primaryA < primaryB ? -1 : 1;
  if (aa.upper !== bb.upper) return aa.upper < bb.upper ? -1 : 1;
  if (aa.p95Wall !== null && bb.p95Wall !== null && aa.p95Wall !== bb.p95Wall) return aa.p95Wall < bb.p95Wall ? -1 : 1;
  return ascii(assignmentKey(a), assignmentKey(b));
}

function makeDecision(input: RouteSearchInput, value: Omit<RouteSearchDecision, "digest" | "inputDigest" | "planDigest">): RouteSearchDecision {
  const withDigest = { ...value, inputDigest: digestJson(input), planDigest: input.plan.digest };
  return { ...withDigest, digest: digestJson(withDigest) };
}

/**
 * Bounded, pure route assignment over trusted registry and quality snapshots.
 * It never binds account holds or authorizes provider I/O. Callers must source inputs
 * from authoritative stores and recheck all revisions in the binding transaction.
 */
export function searchRouteAssignmentsV1(inputValue: unknown): RouteSearchDecision | null {
  const parsed = RouteSearchInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const input = parsed.data;
  const empty = (status: RouteSearchDecision["status"], reasonCode: RouteSearchDecision["reasonCode"], basis: RouteSearchDecision["selectionBasis"], expansions = 0, prunedBySearchCap = false) =>
    makeDecision(input, { schemaVersion: 1, status, reasonCode, selectionBasis: basis, assignments: [], upperBoundUsdMicros: null,
      expectedCostUsdMicros: null, outputTokenUpper: 0, dispatchAttemptsUpper: 0, wallUpperMs: 0, p95WallEstimateMs: null,
      expansions, prunedBySearchCap, rejectedOptions: [] });
  if (!planIsPinned(input)) return empty("blocked", "PLAN_INTEGRITY_FAILED", "none");

  const nodes = orderedNodes(input.plan.body.nodes);
  const rejected: Array<{ optionId: string; reasonCodes: string[] }> = [];
  let prunedBySearchCap = false;
  const knownNodeIds = new Set(nodes.map((node) => node.id));
  for (const option of input.routes) if (!knownNodeIds.has(option.nodeId)) rejected.push({ optionId: option.optionId, reasonCodes: ["ROUTE_NODE_UNKNOWN"] });
  const optionsByNode = new Map<string, Option[]>();
  for (const node of nodes) {
    const candidates = input.routes.filter((route) => route.nodeId === node.id);
    const eligible: Option[] = [];
    for (const option of candidates) {
      const codes = rejectionCodes(option, node, input);
      if (codes.length) rejected.push({ optionId: option.optionId, reasonCodes: codes });
      else eligible.push(option);
    }
    eligible.sort((a, b) => {
      const upper = BigInt(a.upperBoundUsdMicros!) - BigInt(b.upperBoundUsdMicros!);
      const wallA = a.p95WallMs === null ? null : BigInt(a.p95WallMs) * BigInt(a.attemptMax);
      const wallB = b.p95WallMs === null ? null : BigInt(b.p95WallMs) * BigInt(b.attemptMax);
      const latencyOrder = wallA !== null && wallB !== null && wallA !== wallB ? (wallA < wallB ? -1 : 1) : 0;
      return (upper < 0n ? -1 : upper > 0n ? 1 : 0) || latencyOrder || ascii(a.optionId, b.optionId);
    });
    if (eligible.length > input.policy.maxOptionsPerNode) prunedBySearchCap = true;
    optionsByNode.set(node.id, eligible.slice(0, input.policy.maxOptionsPerNode));
  }
  rejected.sort((a, b) => ascii(a.optionId, b.optionId));
  const rejectedOptions = rejected.slice(0, 1024);
  if (nodes.some((node) => optionsByNode.get(node.id)?.length === 0)) {
    return makeDecision(input, { schemaVersion: 1, status: "blocked", reasonCode: "NO_ELIGIBLE_ASSIGNMENT", selectionBasis: "none",
      assignments: [], upperBoundUsdMicros: null, expectedCostUsdMicros: null, wallUpperMs: 0, p95WallEstimateMs: null, expansions: 0,
      outputTokenUpper: 0, dispatchAttemptsUpper: 0, prunedBySearchCap: false, rejectedOptions });
  }

  let beam: Assignment[] = [new Map()];
  let expansions = 0;
  for (const node of nodes) {
    const next: Assignment[] = [];
    for (const partial of beam) for (const option of optionsByNode.get(node.id) ?? []) {
      if (expansions >= input.policy.maxSearchExpansions) { prunedBySearchCap = true; break; }
      expansions += 1;
      const candidate = new Map(partial).set(node.id, option);
      if (!fitsBudgets(candidate, input) || !independentGatesHold(candidate, input)) continue;
      next.push(candidate);
    }
    if (prunedBySearchCap) break;
    next.sort((a, b) => compareAssignments(a, b, "upper_bound"));
    const seen = new Set<string>();
    const uniqueNext = next.filter((item) => {
      const key = assignmentKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (uniqueNext.length > input.policy.maxBeamWidth) prunedBySearchCap = true;
    beam = uniqueNext.slice(0, input.policy.maxBeamWidth);
    if (beam.length === 0) break;
  }
  const complete = beam.filter((assignment) => assignment.size === nodes.length && fitsBudgets(assignment, input) && independentGatesHold(assignment, input));
  if (complete.length === 0) return makeDecision(input, { schemaVersion: 1, status: "blocked",
    reasonCode: prunedBySearchCap ? "SEARCH_LIMIT" : "NO_ELIGIBLE_ASSIGNMENT", selectionBasis: "none", assignments: [],
    upperBoundUsdMicros: null, expectedCostUsdMicros: null, outputTokenUpper: 0, dispatchAttemptsUpper: 0,
    wallUpperMs: 0, p95WallEstimateMs: null, expansions, prunedBySearchCap, rejectedOptions });

  // Only assignments that survived eligibility, graph, budget, and verifier
  // constraints participate in the ranking basis. Unused registry options
  // must not downgrade an otherwise comparable expected-cost comparison.
  const completeTotals = complete.map(aggregate);
  const allExpectedComparable = !prunedBySearchCap
    && completeTotals.every((total) => total.expected !== null)
    && new Set(completeTotals.map((total) => total.basis)).size === 1;
  const basis: "expected" | "upper_bound" = allExpectedComparable ? "expected" : "upper_bound";
  complete.sort((a, b) => compareAssignments(a, b, basis));
  const selected = complete[0]!;
  const summary = aggregate(selected);
  const resultAssignments = [...selected].sort(([a], [b]) => {
    const ai = nodes.findIndex((item) => item.id === a); const bi = nodes.findIndex((item) => item.id === b);
    return ai - bi || ascii(a, b);
  }).map(([nodeId, option]) => ({ nodeId, optionId: option.optionId, routeRevision: option.routeRevision, deploymentRevision: option.deploymentRevision }));
  return makeDecision(input, { schemaVersion: 1, status: prunedBySearchCap ? "selected_approximate" : "selected",
    reasonCode: prunedBySearchCap ? "SEARCH_LIMIT" : "ROUTE_ASSIGNMENT_SELECTED", selectionBasis: basis, assignments: resultAssignments,
    upperBoundUsdMicros: summary.upper.toString(), expectedCostUsdMicros: summary.expected?.toString() ?? null,
    outputTokenUpper: Number(summary.outputTokens), dispatchAttemptsUpper: Number(summary.dispatches),
    wallUpperMs: Number(summary.wall), p95WallEstimateMs: summary.p95Wall === null ? null : Number(summary.p95Wall), expansions, prunedBySearchCap, rejectedOptions });
}

export function validateRouteSearchDecisionV1(value: unknown, inputValue: unknown): RouteSearchDecision | null {
  const decision = RouteSearchDecisionV1.safeParse(value);
  const input = RouteSearchInputV1.safeParse(inputValue);
  if (!decision.success || !input.success || decision.data.inputDigest !== digestJson(input.data)
    || decision.data.planDigest !== input.data.plan.digest) return null;
  const expected = searchRouteAssignmentsV1(input.data);
  if (!expected || expected.digest !== decision.data.digest) return null;
  const { digest, ...body } = decision.data;
  return digestJson(body) === digest ? decision.data : null;
}
