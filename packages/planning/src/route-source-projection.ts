import {
  digestJson,
  verifyPersistedRouteQuoteAuthorityV1,
} from "@noitra/admission";
import {
  ByokAllowedDataClassesV1,
  PlanCandidateV1,
  RouteCostModelV1,
  RouteQuoteAuthoritySourceV1,
} from "@noitra/contracts/v1";
import {
  FutureInputClassificationEnvelopeV1,
  FutureInputPromptByteBoundV1,
} from "@noitra/contracts/v2";
import {
  EXECUTION_TEXT_TEMPLATE_REVISION_V2,
  ProviderTextPromptV1,
  classifyProviderTextPromptV1,
  buildFutureInputClassificationEnvelopeV1,
} from "@noitra/execution";
import type { DataClassificationReceipt } from "@noitra/execution";
import { z } from "zod";
import {
  RouteOptionV1,
  RouteSearchInputV1,
  RouteSearchPolicyV1,
  searchRouteAssignmentsV1,
  validateRouteBudgetBucketsV1,
} from "./route-search.js";
import { validatePinnedRouteProfileV1 } from "./route-profile.js";
import type { VerifiedRouteProfileV1 } from "./route-profile.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const PromptRendererRevision = z.literal(EXECUTION_TEXT_TEMPLATE_REVISION_V2);
const VerifiedRouteProfileShapeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  policyRevisionId: z.uuid(),
  policyRevision: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  dataPolicyDigest: Digest,
  catalogSnapshotId: z.uuid(),
  catalogDigest: Digest,
  catalogPublishedAtUtc: z.iso.datetime(),
  catalogExpiresAtUtc: z.iso.datetime(),
  routePolicy: RouteSearchPolicyV1,
  routePolicyDigest: Digest,
  costModelRevisionId: z.uuid(),
  costModelRevision: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  costModelDigest: Digest,
  costModel: RouteCostModelV1,
});
const QuoteAuthoritySnapshotV1 = z.strictObject({
  quoteId: z.uuid(),
  workspaceId: z.uuid(),
  ownerId: z.uuid(),
  pins: z.unknown(),
  authoritySource: RouteQuoteAuthoritySourceV1,
});
const RouteCatalogProjectionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  catalogSnapshotId: z.uuid(),
  catalogDigest: Digest,
  catalogPublishedAtUtc: z.iso.datetime(),
  catalogExpiresAtUtc: z.iso.datetime(),
  policyRevisionId: z.uuid(),
  costModelRevisionId: z.uuid(),
  costModelRevision: z.string().min(1).max(128),
  projectedAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
  routes: z.array(RouteOptionV1).max(1024),
});

export const RouteCatalogProjectionV1 = z.strictObject({
  ...RouteCatalogProjectionBodyV1.shape,
  digest: Digest,
});

export type RouteCatalogProjectionV1 = z.infer<typeof RouteCatalogProjectionV1>;
export type RouteCatalogProjectionErrorV1 =
  | "PROJECTION_INVALID"
  | "PROJECTION_DIGEST_MISMATCH"
  | "PROFILE_PIN_MISMATCH"
  | "PROJECTION_EXPIRED"
  | "ROUTE_ORDER_INVALID"
  | "ROUTE_COST_MODEL_MISMATCH";
export type RouteCatalogProjectionResultV1 =
  | { ok: false; reason: RouteCatalogProjectionErrorV1 }
  | { ok: true; projection: RouteCatalogProjectionV1 };
export type VerifiedCatalogRouteSearchResultV1 =
  | { ok: false; stage: "projection"; reason: RouteCatalogProjectionErrorV1 }
  | {
      ok: false;
      stage: "source";
      reason:
        | "PROFILE_INVALID"
        | "QUOTE_AUTHORITY_INVALID"
        | "BUDGET_SNAPSHOT_INVALID"
        | "PROMPT_CLASSIFICATION_FAILED"
        | "BYOK_PERMISSION_SOURCE_INVALID"
        | "ROUTE_INPUT_INVALID";
    }
  | { ok: false; stage: "route_input"; reason: "PROFILE_ROUTE_POLICY_MISMATCH" }
  | { ok: false; stage: "search"; reason: "ROUTE_SEARCH_REJECTED" }
  | {
      ok: true;
      routeInput: z.infer<typeof RouteSearchInputV1>;
      decision: NonNullable<ReturnType<typeof searchRouteAssignmentsV1>>;
    };

export type VerifiedRouteSearchSourcesV1 = {
  profile: unknown;
  projection: unknown;
  quoteAuthority: unknown;
  plan: unknown;
  nodePrompts: Array<{
    nodeId: string;
    rendererRevision: string;
    promptBytes: number;
    promptDigest: string;
    prompt: unknown;
  }>;
  futureInputBounds?: Array<{ nodeId: string; bound: unknown }>;
  taskStratumDigest: string;
  /** Joined only from the fenced BYOK binding and current credential-permission source. */
  byokCredentialPermissions: unknown;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
  budgetBuckets: unknown;
};

const ByokCredentialRoutePermissionV1 = z.strictObject({
  bindingId: z.uuid(),
  credentialHandleId: z.uuid(),
  credentialEpoch: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n),
  allowedDataClasses: ByokAllowedDataClassesV1,
});

export type VerifiedRouteSearchInputResultV1 =
  | {
      ok: false;
      stage: "source";
      reason:
        | "PROFILE_INVALID"
        | "QUOTE_AUTHORITY_INVALID"
        | "BUDGET_SNAPSHOT_INVALID"
        | "PROMPT_CLASSIFICATION_FAILED"
        | "BYOK_PERMISSION_SOURCE_INVALID"
        | "ROUTE_INPUT_INVALID";
    }
  | { ok: false; stage: "projection"; reason: RouteCatalogProjectionErrorV1 }
  | {
      ok: true;
      routeInput: z.infer<typeof RouteSearchInputV1>;
      profile: VerifiedRouteProfileV1;
    };

/** Normalize and seal a projection returned by the restricted source reader. */
export function sealRouteCatalogProjectionV1(
  value: unknown,
): RouteCatalogProjectionV1 | null {
  const parsed = RouteCatalogProjectionBodyV1.safeParse(value);
  return parsed.success
    ? { ...parsed.data, digest: digestJson(parsed.data) }
    : null;
}

/**
 * Build route search from the canonical profile, quote authority, renderer output,
 * and bounded source projection. Prompt digest/size checks establish consistency,
 * not caller identity; production callers must use the fenced worker renderer.
 */
export function buildVerifiedRouteSearchInputV1(
  input: VerifiedRouteSearchSourcesV1,
): VerifiedRouteSearchInputResultV1 {
  const profileResult = validatePinnedRouteProfileV1(input.profile);
  if (!profileResult.ok)
    return { ok: false, stage: "source", reason: "PROFILE_INVALID" };
  const profile = profileResult.profile;
  const quote = QuoteAuthoritySnapshotV1.safeParse(input.quoteAuthority);
  if (!quote.success)
    return { ok: false, stage: "source", reason: "QUOTE_AUTHORITY_INVALID" };
  const authoritySource = quote.data.authoritySource;
  const verifiedQuote = verifyPersistedRouteQuoteAuthorityV1({
    quotePins: {
      policyRevisionId: authoritySource.routeProfile.policyRevisionId,
      routingPolicyRevisionId:
        authoritySource.routePins.routingPolicyRevisionId,
      catalogSnapshotId: authoritySource.routePins.catalogSnapshotId,
      costModelRevisionId: authoritySource.routePins.costModelRevisionId,
      routeAdmissionPins: authoritySource.routePins,
      routeAuthoritySource: authoritySource,
      routeProfile: authoritySource.routeProfile,
    },
    expectedWorkspaceId: quote.data.workspaceId,
    expectedOwnerId: quote.data.ownerId,
    expectedMode: authoritySource.routePins.mode,
  });
  if (
    !verifiedQuote ||
    verifiedQuote.pins.digest !==
      (quote.data.pins as { digest?: unknown } | null)?.digest ||
    profile.policyRevisionId !== verifiedQuote.pins.routingPolicyRevisionId ||
    profile.catalogSnapshotId !== verifiedQuote.pins.catalogSnapshotId ||
    profile.costModelRevisionId !== verifiedQuote.pins.costModelRevisionId ||
    profile.policyRevision !== authoritySource.routeProfile.policyRevision ||
    profile.catalogDigest !== authoritySource.routeProfile.catalogDigest ||
    profile.routePolicyDigest !==
      authoritySource.routeProfile.routePolicyDigest ||
    profile.costModelRevision !==
      authoritySource.routeProfile.costModelRevision ||
    profile.costModelDigest !== authoritySource.routeProfile.costModelDigest ||
    profile.dataPolicyDigest !== authoritySource.routeProfile.dataPolicyDigest
  ) {
    return { ok: false, stage: "source", reason: "QUOTE_AUTHORITY_INVALID" };
  }
  const budgetBuckets = validateRouteBudgetBucketsV1(input.budgetBuckets);
  if (!budgetBuckets)
    return { ok: false, stage: "source", reason: "BUDGET_SNAPSHOT_INVALID" };
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!plan.success)
    return { ok: false, stage: "source", reason: "ROUTE_INPUT_INVALID" };
  const profileShape = VerifiedRouteProfileShapeV1.safeParse(profile);
  if (!profileShape.success)
    return { ok: false, stage: "source", reason: "PROFILE_INVALID" };
  const sealedProjection = sealRouteCatalogProjectionV1(input.projection);
  if (!sealedProjection)
    return { ok: false, stage: "projection", reason: "PROJECTION_INVALID" };
  const projection = validateRouteCatalogProjectionV1(
    sealedProjection,
    profile,
    input.evaluatedAtUtc,
    input.dispatchDeadlineUtc,
  );
  if (!projection.ok)
    return { ok: false, stage: "projection", reason: projection.reason };
  const modelNodes = plan.data.body.nodes.filter(
    (node) => node.kind === "generate",
  );
  const modelNodeIds = modelNodes.map((node) => node.id).sort();
  const futureNodeIds = modelNodes
    .filter((node) => node.inputs.some((item) => item.kind === "edge"))
    .map((node) => node.id)
    .sort();
  const exactNodeIds = modelNodeIds.filter(
    (nodeId) => !futureNodeIds.includes(nodeId),
  );
  const promptInputs = z
    .array(
      z.strictObject({
        nodeId: z.string().min(1).max(128),
        rendererRevision: PromptRendererRevision,
        promptBytes: z.number().int().min(1).max(2_097_152),
        promptDigest: Digest,
        prompt: ProviderTextPromptV1,
      }),
    )
    .max(16)
    .safeParse(input.nodePrompts);
  const futureInputs = z
    .array(
      z.strictObject({
        nodeId: z.string().min(1).max(128),
        bound: FutureInputPromptByteBoundV1,
      }),
    )
    .max(16)
    .safeParse(input.futureInputBounds ?? []);
  if (
    !promptInputs.success ||
    !futureInputs.success ||
    JSON.stringify(promptInputs.data.map((item) => item.nodeId)) !==
      JSON.stringify(exactNodeIds) ||
    JSON.stringify(futureInputs.data.map((item) => item.nodeId).sort()) !==
      JSON.stringify(futureNodeIds)
  ) {
    return {
      ok: false,
      stage: "source",
      reason: "PROMPT_CLASSIFICATION_FAILED",
    };
  }
  const classificationReceipts: Array<{
    nodeId: string;
    receipt:
      | DataClassificationReceipt
      | z.infer<typeof FutureInputClassificationEnvelopeV1>;
  }> = [];
  for (const promptInput of promptInputs.data) {
    const encoder = new TextEncoder();
    const renderedPromptBytes =
      (promptInput.prompt.systemText === null
        ? 0
        : encoder.encode(promptInput.prompt.systemText).byteLength) +
      promptInput.prompt.messages.reduce(
        (total, message) => total + encoder.encode(message.content).byteLength,
        0,
      );
    if (
      promptInput.promptDigest !== digestJson(promptInput.prompt) ||
      promptInput.promptBytes !== renderedPromptBytes
    ) {
      return {
        ok: false,
        stage: "source",
        reason: "PROMPT_CLASSIFICATION_FAILED",
      };
    }
    const classification = classifyProviderTextPromptV1(promptInput.prompt);
    if (!classification.ok || classification.apiSurface !== null) {
      return {
        ok: false,
        stage: "source",
        reason: "PROMPT_CLASSIFICATION_FAILED",
      };
    }
    classificationReceipts.push({
      nodeId: promptInput.nodeId,
      receipt: classification.receipt,
    });
  }
  for (const futureInput of futureInputs.data) {
    const planNode = modelNodes.find((node) => node.id === futureInput.nodeId);
    const envelope = buildFutureInputClassificationEnvelopeV1(
      futureInput.bound,
    );
    if (
      !planNode ||
      !planNode.inputs.some((item) => item.kind === "edge") ||
      futureInput.bound.candidateDigest !== plan.data.digest ||
      futureInput.bound.nodeId !== futureInput.nodeId ||
      !envelope
    )
      return {
        ok: false,
        stage: "source",
        reason: "PROMPT_CLASSIFICATION_FAILED",
      };
    classificationReceipts.push({
      nodeId: futureInput.nodeId,
      receipt: envelope,
    });
  }
  classificationReceipts.sort((left, right) =>
    left.nodeId < right.nodeId ? -1 : left.nodeId > right.nodeId ? 1 : 0,
  );
  const requiredDataClasses = [
    ...new Set(
      classificationReceipts.flatMap(
        (item) => item.receipt.requiredDataClasses,
      ),
    ),
  ].sort();
  if (requiredDataClasses.length === 0)
    requiredDataClasses.push("workspace_private");
  const dataClassificationDigest = digestJson({
    schemaVersion: 1,
    receipts: classificationReceipts.map(({ nodeId, receipt }) => ({
      nodeId,
      digest:
        "dataClassificationDigest" in receipt
          ? receipt.dataClassificationDigest
          : receipt.digest,
    })),
  });
  const byokPermissions = z
    .array(ByokCredentialRoutePermissionV1)
    .max(1024)
    .safeParse(input.byokCredentialPermissions);
  if (
    !byokPermissions.success ||
    new Set(byokPermissions.data.map((permission) => permission.bindingId))
      .size !== byokPermissions.data.length
  ) {
    return {
      ok: false,
      stage: "source",
      reason: "BYOK_PERMISSION_SOURCE_INVALID",
    };
  }
  const byokOptions = projection.projection.routes.flatMap((option) => {
    if (option.credentialSourceKind !== "byok_entitlement") return [option];
    const permission = byokPermissions.data.find(
      (candidate) =>
        candidate.bindingId === option.grantRef &&
        candidate.credentialEpoch === option.credentialEpoch,
    );
    const classification = classificationReceipts.find(
      (item) => item.nodeId === option.nodeId,
    )?.receipt;
    if (!permission || !classification)
      return [{ ...option, destinationAllowed: false }];
    const consentedClasses = new Set<string>(permission.allowedDataClasses);
    const allowedDataClasses = option.allowedDataClasses.filter((classId) =>
      consentedClasses.has(classId),
    );
    return allowedDataClasses.length > 0
      ? [{ ...option, allowedDataClasses }]
      : [{ ...option, destinationAllowed: false }];
  });
  const mode = verifiedQuote.pins.mode;
  const requiredDeploymentRevision =
    mode === "war_soul"
      ? (verifiedQuote.pins.baseline?.deploymentRevisionId ?? null)
      : null;
  const routeInput = RouteSearchInputV1.safeParse({
    schemaVersion: 1,
    plan: plan.data,
    mode,
    lane: mode === "war_soul" ? "soul" : "noitra",
    policyRevisionId: profile.policyRevisionId,
    catalogSnapshotId: profile.catalogSnapshotId,
    catalogDigest: profile.catalogDigest,
    costModelRevisionId: profile.costModelRevisionId,
    costModelRevision: profile.costModelRevision,
    dataPolicyDigest: profile.dataPolicyDigest,
    dataClassificationDigest,
    requiredDataClasses,
    classificationReceipts,
    ...(futureInputs.data.length > 0
      ? { futureInputBounds: futureInputs.data }
      : {}),
    taskStratumDigest: input.taskStratumDigest,
    evaluatedAtUtc: input.evaluatedAtUtc,
    policy: profile.routePolicy,
    requiredDeploymentRevision,
    budgetBuckets,
    routes: byokOptions,
  });
  if (!routeInput.success)
    return { ok: false, stage: "source", reason: "ROUTE_INPUT_INVALID" };
  return { ok: true, routeInput: routeInput.data, profile };
}

/** Construct and execute route search in one call from verified source inputs. */
export function searchRouteCatalogFromVerifiedSourcesV1(
  input: VerifiedRouteSearchSourcesV1,
): VerifiedCatalogRouteSearchResultV1 {
  const built = buildVerifiedRouteSearchInputV1(input);
  if (!built.ok) return built;
  const decision = searchRouteAssignmentsV1(built.routeInput);
  return decision
    ? { ok: true, routeInput: built.routeInput, decision }
    : { ok: false, stage: "search", reason: "ROUTE_SEARCH_REJECTED" };
}

/**
 * Verify a restricted SQL reader's bounded route projection against the already
 * verified immutable profile and the full expected dispatch interval. The digest
 * detects accidental alteration; it does not authenticate the database source.
 */
export function validateRouteCatalogProjectionV1(
  value: unknown,
  profile: VerifiedRouteProfileV1,
  evaluatedAtUtc: string,
  dispatchDeadlineUtc: string,
): RouteCatalogProjectionResultV1 {
  const verifiedProfile = VerifiedRouteProfileShapeV1.safeParse(profile);
  if (!verifiedProfile.success)
    return { ok: false, reason: "PROFILE_PIN_MISMATCH" };
  const trusted = verifiedProfile.data;
  const { digest: profileCostDigest, ...profileCostBody } = trusted.costModel;
  if (
    trusted.routePolicy.revision !== trusted.policyRevision ||
    digestJson(trusted.routePolicy) !== trusted.routePolicyDigest ||
    profileCostDigest !== trusted.costModelDigest ||
    digestJson(profileCostBody) !== trusted.costModelDigest ||
    trusted.costModel.revision !== trusted.costModelRevision ||
    trusted.costModel.catalogSnapshotId !== trusted.catalogSnapshotId
  ) {
    return { ok: false, reason: "PROFILE_PIN_MISMATCH" };
  }
  const parsed = RouteCatalogProjectionV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "PROJECTION_INVALID" };
  const projection = parsed.data;
  const { digest, ...body } = projection;
  if (digestJson(body) !== digest)
    return { ok: false, reason: "PROJECTION_DIGEST_MISMATCH" };
  if (
    projection.catalogSnapshotId !== trusted.catalogSnapshotId ||
    projection.catalogDigest !== trusted.catalogDigest ||
    Date.parse(projection.catalogPublishedAtUtc) !==
      Date.parse(trusted.catalogPublishedAtUtc) ||
    Date.parse(projection.catalogExpiresAtUtc) !==
      Date.parse(trusted.catalogExpiresAtUtc) ||
    projection.policyRevisionId !== trusted.policyRevisionId ||
    projection.costModelRevisionId !== trusted.costModelRevisionId ||
    projection.costModelRevision !== trusted.costModelRevision
  ) {
    return { ok: false, reason: "PROFILE_PIN_MISMATCH" };
  }
  const evaluatedAt = Date.parse(evaluatedAtUtc);
  const dispatchDeadline = Date.parse(dispatchDeadlineUtc);
  const catalogPublishedAt = Date.parse(projection.catalogPublishedAtUtc);
  const catalogExpiresAt = Date.parse(projection.catalogExpiresAtUtc);
  const projectedAt = Date.parse(projection.projectedAtUtc);
  const validUntil = Date.parse(projection.validUntilUtc);
  if (
    !z.iso.datetime().safeParse(evaluatedAtUtc).success ||
    !z.iso.datetime().safeParse(dispatchDeadlineUtc).success ||
    ![
      evaluatedAt,
      dispatchDeadline,
      catalogPublishedAt,
      catalogExpiresAt,
      projectedAt,
      validUntil,
    ].every(Number.isFinite) ||
    catalogPublishedAt > projectedAt ||
    projectedAt > evaluatedAt ||
    catalogExpiresAt <= evaluatedAt ||
    validUntil <= evaluatedAt ||
    validUntil > catalogExpiresAt ||
    dispatchDeadline < evaluatedAt ||
    dispatchDeadline >= catalogExpiresAt ||
    validUntil <= dispatchDeadline
  ) {
    return { ok: false, reason: "PROJECTION_EXPIRED" };
  }
  const ids = projection.routes.map((route) => route.optionId);
  if (ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) {
    return { ok: false, reason: "ROUTE_ORDER_INVALID" };
  }
  if (
    projection.routes.some(
      (route) => route.costModelRevision !== trusted.costModelRevision,
    )
  ) {
    return { ok: false, reason: "ROUTE_COST_MODEL_MISMATCH" };
  }
  return { ok: true, projection };
}

/** Production route entry point; classification and all route pins are rebuilt from verified sources. */
export function searchVerifiedRouteCatalogV1(
  input: VerifiedRouteSearchSourcesV1,
): VerifiedCatalogRouteSearchResultV1 {
  return searchRouteCatalogFromVerifiedSourcesV1(input);
}
