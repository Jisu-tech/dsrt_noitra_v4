import { z } from "zod";

const Uuid = z.uuid();
const Digest = z.string().regex(/^[0-9a-f]{64}$/u);

export const RegistryModelIdentityReviewRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceManifestId: Uuid,
  candidateCount: z.number().int().min(1).max(10000),
  candidateSetDigest: Digest,
  confirmation: z.literal("I_REVIEWED_ALL_MODEL_IDENTITY_CANDIDATES"),
});

export const RegistryModelIdentityCandidateReviewRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceManifestId: Uuid,
  modelId: z.string().min(1).max(512).refine((value) => !/[\u0000-\u0020\u007f]/u.test(value)),
  candidateDigest: Digest,
  confirmation: z.literal("I_REVIEWED_THIS_MODEL_IDENTITY"),
});

const RegistryModelIdentityReviewEvidenceV1 = z.strictObject({
  observationId: Uuid,
  responseDigest: Digest,
  verifiedUri: z.url().max(2048),
  fetchedAtUtc: z.iso.datetime({ offset: true }),
});

const RegistryModelIdentityReviewScanV1 = z.strictObject({
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  manifestId: Uuid,
  sourceKey: z.enum(["openrouter.public-models", "groq.public-models"]),
  parserRevision: z.enum(["openrouter.models.v1", "groq.public-models.html.v1"]),
  sourceDigest: Digest,
  candidateSetDigest: Digest,
  candidateCount: z.number().int().min(1).max(10000),
  identityCount: z.number().int().min(1).max(10000),
  completedAtUtc: z.iso.datetime({ offset: true }),
  reviewedAtUtc: z.iso.datetime({ offset: true }).nullable(),
}).superRefine((scan, ctx) => {
  const expectedParser = scan.sourceKey === "groq.public-models"
    ? "groq.public-models.html.v1" : "openrouter.models.v1";
  if (scan.parserRevision !== expectedParser) {
    ctx.addIssue({ code: "custom", path: ["parserRevision"], message: "The parser revision must match its pinned model identity source." });
  }
});

export const RegistryModelIdentityReviewPageV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Uuid,
  status: z.enum(["unavailable", "pending", "reviewed"]),
  scan: RegistryModelIdentityReviewScanV1.nullable(),
  entries: z.array(z.strictObject({
    modelId: z.string().min(1).max(512),
    displayName: z.string().min(1).max(256),
    lifecycle: z.enum(["active", "deprecated", "retired", "unknown"]),
    candidateDigest: Digest,
    evidence: z.array(RegistryModelIdentityReviewEvidenceV1).min(1).max(8),
  })).max(10000),
  routeAuthorityGranted: z.literal(false),
}).superRefine((value, ctx) => {
  if (value.status === "unavailable" && (value.scan !== null || value.entries.length !== 0)) {
    ctx.addIssue({ code: "custom", path: ["scan"], message: "Unavailable review data must be empty." });
  }
  if (value.status !== "unavailable" && (!value.scan || value.entries.length !== value.scan.candidateCount
    || value.scan.identityCount !== value.scan.candidateCount)) {
    ctx.addIssue({ code: "custom", path: ["entries"], message: "The displayed identity set must match the complete reviewed scan." });
  }
  if ((value.status === "reviewed") !== (value.scan?.reviewedAtUtc !== null && value.scan?.reviewedAtUtc !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["scan", "reviewedAtUtc"], message: "Review state and review timestamp must agree." });
  }
});

export const RegistryModelIdentityReviewReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.enum(["reviewed", "already_reviewed"]),
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceManifestId: Uuid,
  candidateCount: z.number().int().min(1).max(10000),
  identityCount: z.number().int().min(1).max(10000),
  candidateSetDigest: Digest,
  decisionDigest: Digest,
  routeAuthorityGranted: z.literal(false),
});

export const RegistryModelIdentityCandidateReviewReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.enum(["reviewed", "already_reviewed"]),
  syncJobId: Uuid,
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceManifestId: Uuid,
  modelId: z.string().min(1).max(512),
  candidateDigest: Digest,
  decisionDigest: Digest,
  routeAuthorityGranted: z.literal(false),
});

export type RegistryModelIdentityReviewRequest = z.infer<typeof RegistryModelIdentityReviewRequestV1>;
export type RegistryModelIdentityReviewPage = z.infer<typeof RegistryModelIdentityReviewPageV1>;
export type RegistryModelIdentityReviewReceipt = z.infer<typeof RegistryModelIdentityReviewReceiptV1>;
