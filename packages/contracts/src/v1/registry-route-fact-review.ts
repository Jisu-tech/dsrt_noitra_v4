import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/u);
const Uuid = z.uuid();
const NullableStrings = z.array(z.string().min(1).max(128)).max(256).nullable();
const RawPricing = z.record(z.string().min(1).max(64), z.unknown()).nullable()
  .refine((value) => value === null || BufferlessJsonSize(value) <= 8192);

export const RegistryOpenRouterRouteFactsReviewRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceManifestId: Uuid,
  candidateCount: z.number().int().min(1).max(2000),
  candidateSetDigest: Digest,
  confirmation: z.literal("I_REVIEWED_ALL_OPENROUTER_ROUTE_FACTS"),
});

function BufferlessJsonSize(value: unknown): number {
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }
  catch { return Number.POSITIVE_INFINITY; }
}

export const RegistryOpenRouterRouteFactsPageV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Uuid,
  status: z.enum(["unavailable", "available"]),
  scan: z.strictObject({
    syncJobId: Uuid,
    scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
    manifestId: Uuid,
    sourceKey: z.literal("openrouter.public-route-facts"),
    parserRevision: z.literal("openrouter.route-facts.v1"),
    sourceDigest: Digest,
    capturedResponseDigest: Digest,
    verifiedUri: z.literal("https://openrouter.ai/api/v1/models"),
    fetchedAtUtc: z.iso.datetime({ offset: true }),
    completedAtUtc: z.iso.datetime({ offset: true }),
    candidateCount: z.number().int().min(1).max(2000),
    candidateSetDigest: Digest,
    reviewStatus: z.enum(["pending", "reviewed"]),
    reviewedAtUtc: z.iso.datetime({ offset: true }).nullable(),
  }).nullable(),
  entries: z.array(z.strictObject({
    modelId: z.string().min(1).max(512),
    displayName: z.string().min(1).max(256),
    candidateDigest: Digest,
    facts: z.strictObject({
      providerContextLengthTokens: z.number().int().min(1).max(10_000_000).nullable(),
      topProviderContextLengthTokens: z.number().int().min(1).max(10_000_000).nullable(),
      topProviderMaxCompletionTokens: z.number().int().min(1).max(10_000_000).nullable(),
      inputModalities: NullableStrings,
      outputModalities: NullableStrings,
      rawPricingValues: RawPricing,
      supportedParameters: NullableStrings,
      endpointPaths: NullableStrings,
      tokenizer: z.string().min(1).max(128).nullable(),
      topProviderModerated: z.boolean().nullable(),
    }),
    evidence: z.array(z.strictObject({
      observationId: Uuid,
      responseDigest: Digest,
      verifiedUri: z.literal("https://openrouter.ai/api/v1/models"),
      fetchedAtUtc: z.iso.datetime({ offset: true }),
    })).min(1).max(1),
  })).max(2000),
  routeAuthorityGranted: z.literal(false),
}).superRefine((value, ctx) => {
  if (value.status === "unavailable" && (value.scan !== null || value.entries.length !== 0)) {
    ctx.addIssue({ code: "custom", path: ["scan"], message: "Unavailable route facts must be empty." });
  }
  if (value.status === "available" && (!value.scan || value.scan.candidateCount !== value.entries.length)) {
    ctx.addIssue({ code: "custom", path: ["entries"], message: "The route fact set must match its complete scan." });
  }
  if (value.status === "available" && value.scan
    && ((value.scan.reviewStatus === "reviewed") !== (value.scan.reviewedAtUtc !== null))) {
    ctx.addIssue({ code: "custom", path: ["scan", "reviewedAtUtc"], message: "Route fact review state and timestamp must agree." });
  }
});

export const RegistryOpenRouterRouteFactsReviewReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.enum(["reviewed", "already_reviewed"]),
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceManifestId: Uuid,
  candidateCount: z.number().int().min(1).max(2000),
  candidateSetDigest: Digest,
  decisionDigest: Digest,
  reviewedAtUtc: z.iso.datetime({ offset: true }),
  routeAuthorityGranted: z.literal(false),
});

export type RegistryOpenRouterRouteFactsPage = z.infer<typeof RegistryOpenRouterRouteFactsPageV1>;
