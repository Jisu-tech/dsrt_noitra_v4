import { z } from "zod";
import { AssessmentV1, SourceRefV1 } from "./assessment.js";
import { SealedIntakeBodyV1 } from "./intake.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const NonNegative = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const UniqueIds = z.array(Id).max(128).refine((ids) => new Set(ids).size === ids.length);
const LeaseCounter = z.string().refine(
  (value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
);

export const ContextJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  jobId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: LeaseCounter,
  fence: LeaseCounter,
  inputDigest: Digest,
  assessmentDigest: Digest,
  policyRevisionId: z.uuid(),
  taxonomyRevisionId: z.uuid(),
});

export const ContextIndexPublishReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  indexRevisionId: z.uuid(),
  buildDigest: Digest,
  chunkCount: z.number().int().min(1).max(512),
  reused: z.boolean(),
});

export const ContextSourceVersionRefV1 = z.strictObject({
  sourceId: Id,
  assessmentSourceId: Id.optional(),
  versionId: Id,
  kind: z.enum(["task", "attachment", "turn", "memory", "external"]),
  representationId: Id,
  representationDigest: Digest,
  accessEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  authority: z.enum(["user_supplied", "historical", "official", "secondary", "unknown"]),
  effectiveAtUtc: z.iso.datetime().optional(),
  capturedAtUtc: z.iso.datetime().optional(),
}).superRefine((source, ctx) => {
  if (source.kind === "task" && source.assessmentSourceId === undefined) {
    ctx.addIssue({ code: "custom", path: ["assessmentSourceId"], message: "Task sources must bind the assessment's logical source identifier." });
  }
});

export const ContextAttachmentSourceClaimV1 = z.strictObject({
  position: z.number().int().min(0).max(3),
  workspaceId: z.uuid(),
  source: ContextSourceVersionRefV1,
  grantId: z.uuid(),
  grantEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  bucket: z.literal("noitra-input-derived"),
  objectRef: z.string().min(1).max(512),
  expectedByteLength: z.number().int().min(1).max(256 * 1024),
  expectedSha256: Digest,
  lineMapRef: z.string().min(1).max(512),
  lineMapByteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  lineMapSha256: Digest,
}).superRefine((claim, ctx) => {
  if (claim.source.kind !== "attachment" || claim.source.authority !== "user_supplied"
    || claim.source.accessEpoch < 1
    || claim.source.representationDigest !== claim.expectedSha256
    || claim.objectRef !== `${claim.workspaceId}/${claim.source.sourceId}/${claim.source.versionId}/${claim.source.representationId}`
    || claim.lineMapRef !== `${claim.objectRef}.line-map`) {
    ctx.addIssue({ code: "custom", message: "Attachment context claim does not match its database-issued source identity." });
  }
});

/** Exact, lease-bound inputs plus the immutable task source/grant prepared for context processing. */
export const ContextJobPreparationV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  jobId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: LeaseCounter,
  fence: LeaseCounter,
  inputId: z.uuid(),
  inputDigest: Digest,
  inputBody: SealedIntakeBodyV1,
  assessment: AssessmentV1,
  principalId: z.uuid(),
  membershipEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  policyRevisionId: z.uuid(),
  policyRevision: Id,
  taxonomyRevisionId: z.uuid(),
  admissionReferenceTimeUtc: z.iso.datetime(),
  source: ContextSourceVersionRefV1,
  grantId: z.uuid(),
  grantEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  attachmentSources: z.array(ContextAttachmentSourceClaimV1).max(4).default([]),
}).superRefine((value, ctx) => {
  const taskEvidence = [
    ...value.assessment.body.objectives.flatMap((item) => item.evidence),
    ...(value.assessment.body.objectiveRelationships ?? []).flatMap((item) => item.evidence),
    ...value.assessment.body.constraints.flatMap((item) => item.evidence),
    ...value.assessment.body.requirements.flatMap((item) => item.evidence),
  ].filter((item) => item.kind === "span" && item.sourceId === "prompt.original");
  if (value.assessment.body.intakeDigest !== value.inputDigest
    || value.assessment.body.lane !== value.lane
    || value.inputBody.taskTextSource.kind !== "prompt"
    || value.inputBody.attachments.length !== value.attachmentSources.length
    || (value.mode === "work" && value.lane !== "noitra")
    || (value.mode === "war_soul" && value.lane !== "soul")
    || (value.mode === "war_noitra" && value.lane !== "noitra")
    || value.source.kind !== "task"
    || value.source.sourceId !== value.runId
    || value.source.versionId !== value.runId
    || value.source.representationId !== value.inputId
    || value.source.assessmentSourceId !== "prompt.original"
    || taskEvidence.some((item) => item.sha256 !== value.source.representationDigest)
    || value.source.accessEpoch !== 0
    || value.source.authority !== "user_supplied") {
    ctx.addIssue({ code: "custom", message: "Context preparation source pins do not match the admitted assessment and input." });
  }
  for (const [index, attachment] of value.inputBody.attachments.entries()) {
    const claim = value.attachmentSources[index];
    const representation = attachment.representations.find((item) => item.kind === "text");
    if (!claim || claim.position !== index || claim.workspaceId !== value.workspaceId || !representation
      || claim.source.sourceId !== attachment.handleId
      || claim.source.versionId !== attachment.versionId
      || claim.source.accessEpoch !== attachment.accessEpoch
      || claim.source.representationId !== representation.id
      || claim.source.representationDigest !== representation.digestSha256
      || claim.expectedByteLength !== representation.byteLength
      || value.attachmentSources.some((other, otherIndex) => otherIndex < index
        && other.source.versionId === claim.source.versionId)) {
      ctx.addIssue({ code: "custom", path: ["attachmentSources", index], message: "Context attachment claim does not match the sealed input snapshot." });
    }
  }
});

export const ContextQueryVariantV1 = z.strictObject({
  objectiveId: Id,
  round: z.number().int().min(1).max(2),
  text: z.string().min(1).max(512).refine((value) => new TextEncoder().encode(value).byteLength <= 512),
  exactPhrases: z.array(z.string().min(1).max(256).refine((value) => new TextEncoder().encode(value).byteLength <= 256)).max(8)
    .refine((phrases) => new Set(phrases).size === phrases.length)
    .refine((phrases) => phrases.every((phrase, index) => index === 0 || phrases[index - 1]! < phrase)),
  inputEvidence: z.array(SourceRefV1).min(1).max(16),
});

export const ContextQueryPlanBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intakeDigest: Digest,
  assessmentDigest: Digest,
  scopeDigest: Digest,
  policyRevision: Id,
  rankerRevision: Id,
  chunkerRevision: Id,
  sources: z.array(ContextSourceVersionRefV1).min(1).max(64),
  allowedObjectiveIds: UniqueIds.min(1).max(8),
  queries: z.array(ContextQueryVariantV1).min(1).max(16),
}).superRefine((plan, ctx) => {
  if (!plan.allowedObjectiveIds.every((id, index) => index === 0 || plan.allowedObjectiveIds[index - 1]! < id)
    || plan.sources.some((source, index) => index > 0 && plan.sources[index - 1]!.versionId >= source.versionId)
    || plan.queries.some((query, index) => index > 0 && (plan.queries[index - 1]!.objectiveId > query.objectiveId
      || plan.queries[index - 1]!.objectiveId === query.objectiveId && plan.queries[index - 1]!.round >= query.round))) {
    ctx.addIssue({ code: "custom", message: "Context query plan entries must use canonical order." });
  }
  if (plan.allowedObjectiveIds.some((id) => !plan.queries.some((query) => query.objectiveId === id && query.round === 1))) {
    ctx.addIssue({ code: "custom", message: "Every admitted objective needs a round-one query variant." });
  }
  if (plan.sources.filter((source) => source.kind === "task").length !== 1) {
    ctx.addIssue({ code: "custom", message: "A query plan must bind exactly one sealed task source." });
  }
  const queryCounts = new Map<string, number>();
  for (const query of plan.queries) {
    if (!plan.allowedObjectiveIds.includes(query.objectiveId)) ctx.addIssue({ code: "custom", message: "Query objective is outside the admitted scope." });
    const count = (queryCounts.get(query.objectiveId) ?? 0) + 1;
    queryCounts.set(query.objectiveId, count);
    if (count > 2 || query.round !== count) ctx.addIssue({ code: "custom", message: "Each objective may have at most two sequential query variants." });
    for (const ref of query.inputEvidence) {
      const resolves = ref.kind === "span"
        ? plan.sources.some((source) => (source.assessmentSourceId ?? source.sourceId) === ref.sourceId
          && source.representationDigest === ref.sha256)
        : plan.sources.some((source) => source.representationId === ref.representationId && source.representationDigest === ref.sha256);
      if (!resolves) {
        ctx.addIssue({ code: "custom", message: "Query provenance must resolve to a scoped source reference." });
      }
    }
  }
});

export const ContextQueryPlanV1 = z.strictObject({ schemaVersion: z.literal(1), digest: Digest, body: ContextQueryPlanBodyV1 });

export const ContextScopeMemberV1 = z.strictObject({
  scopeOrdinal: z.number().int().min(0).max(63),
  source: ContextSourceVersionRefV1,
  grantId: Id,
  grantEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  admissionClass: z.enum(["task_input", "attachment", "history", "memory_opt_in", "external_common", "external_admitted"]),
  visibleToObjectiveIds: UniqueIds.min(1),
  purposes: z.array(z.enum(["retrieval", "planning", "execution", "verification", "citation"])).min(1).max(5)
    .refine((items) => new Set(items).size === items.length)
    .refine((items) => items.every((item, index) => index === 0 || items[index - 1]! < item)),
});

export const ContextScopeBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Id,
  principalId: Id,
  runId: Id,
  laneId: Id,
  stageGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  membershipEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  intakeDigest: Digest,
  assessmentDigest: Digest,
  policyRevision: Id,
  admissionReferenceTimeUtc: z.iso.datetime(),
  admittedObjectiveIds: UniqueIds.min(1).max(8),
  members: z.array(ContextScopeMemberV1).min(1).max(64),
  historyCutoffUtc: z.iso.datetime().optional(),
  memoryConsentEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  externalPolicyRevision: Id.optional(),
}).superRefine((scope, ctx) => {
  const admitted = new Set(scope.admittedObjectiveIds);
  const sources = new Map(scope.members.map((member) => [member.source.versionId, member]));
  if (!scope.admittedObjectiveIds.every((id, index) => index === 0 || scope.admittedObjectiveIds[index - 1]! < id)
    || new Set(sources.keys()).size !== scope.members.length
    || scope.members.some((member, index) => member.scopeOrdinal !== index
      || member.visibleToObjectiveIds.some((id) => !admitted.has(id))
      || !member.visibleToObjectiveIds.every((id, memberIndex) => memberIndex === 0 || member.visibleToObjectiveIds[memberIndex - 1]! < id))) {
    ctx.addIssue({ code: "custom", message: "Context scope members and objective IDs must be unique, complete and in canonical order." });
  }
  const taskMembers = scope.members.filter((member) => member.source.kind === "task" && member.admissionClass === "task_input");
  if (taskMembers.length !== 1 || taskMembers[0]?.purposes.includes("retrieval") !== true
    || scope.admittedObjectiveIds.some((id) => !taskMembers[0]?.visibleToObjectiveIds.includes(id))) {
    ctx.addIssue({ code: "custom", message: "Context scope must include exactly one task source visible to every admitted objective." });
  }
  if (scope.mode === "work" && scope.lane !== "noitra"
    || scope.mode === "war_soul" && scope.lane !== "soul"
    || scope.mode === "war_noitra" && scope.lane !== "noitra") {
    ctx.addIssue({ code: "custom", message: "Context scope mode and lane do not match." });
  }
  for (const member of scope.members) {
    const kindMatches = member.admissionClass === "task_input" ? member.source.kind === "task"
      : member.admissionClass === "attachment" ? member.source.kind === "attachment"
        : member.admissionClass === "history" ? member.source.kind === "turn"
          : member.admissionClass === "memory_opt_in" ? member.source.kind === "memory"
            : member.admissionClass === "external_common" || member.admissionClass === "external_admitted" ? member.source.kind === "external" : false;
    if (!kindMatches) ctx.addIssue({ code: "custom", message: "Context scope admission class does not match source kind." });
    if (scope.mode !== "work" && (member.source.kind === "turn" || member.source.kind === "memory")) {
      ctx.addIssue({ code: "custom", message: "War scopes cannot include conversation history or personal memory." });
    }
    if (scope.mode === "war_soul" && member.source.kind === "external" && member.admissionClass !== "external_common") {
      ctx.addIssue({ code: "custom", message: "War Soul can use only external evidence frozen in the common input." });
    }
  }
  if (scope.members.some((member) => member.source.kind === "turn") !== (scope.historyCutoffUtc !== undefined)
    || scope.members.some((member) => member.source.kind === "memory") !== (scope.memoryConsentEpoch !== undefined)
    || scope.members.some((member) => member.source.kind === "external") !== (scope.externalPolicyRevision !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Optional source kinds require their matching frozen admission pins." });
  }
});

export const ContextScopeV1 = z.strictObject({ schemaVersion: z.literal(1), digest: Digest, body: ContextScopeBodyV1 });

export const ContextReadPurposeV1 = z.enum(["planning", "execution", "verification", "citation"]);
export const ContextAccessReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Id,
  principalId: Id,
  runId: Id,
  laneId: Id,
  scopeDigest: Digest,
  purpose: ContextReadPurposeV1,
  membershipEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  sourceVersionId: Id,
  sourceAccessEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  grantId: Id,
  grantEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  checkedAtUtc: z.iso.datetime(),
});

export const ContextFragmentLocatorV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), span: z.strictObject({ startByte: NonNegative, endByte: NonNegative })
    .refine((span) => span.startByte < span.endByte), locationRef: z.uuid(), sourceLocationRef: Id }),
  z.strictObject({ kind: z.literal("raster"), locationRef: Id }),
]);

export const ContextFragmentV1 = z.strictObject({
  fragmentId: Id,
  sourceVersionId: Id,
  representationId: Id,
  locator: ContextFragmentLocatorV1,
  payloadDigest: Digest,
  byteLength: z.number().int().min(1).max(512 * 1024),
  trust: z.enum(["task_instruction", "source_data", "historical_data", "preference"]),
  visibleToObjectiveIds: UniqueIds,
  requiredForIds: UniqueIds,
});

export const EvidenceStatusV1 = z.enum(["present", "missing", "stale", "conflict", "revoked", "unverified", "overflow"]);
export const ContextCoverageV1 = z.strictObject({
  requirementId: Id,
  objectiveId: Id,
  mandatory: z.boolean(),
  state: EvidenceStatusV1,
  fragmentIds: UniqueIds,
  reasonCodes: UniqueIds,
}).refine((coverage) => coverage.state !== "present" || coverage.fragmentIds.length > 0,
  "Present evidence requires at least one verified fragment.");

export const CoverageManifestSegmentV1 = z.strictObject({
  id: Id,
  sourceVersionId: Id,
  representationId: Id,
  startByte: NonNegative,
  endByte: NonNegative,
  objectiveIds: UniqueIds,
}).refine((segment) => segment.startByte < segment.endByte);

export const CoverageManifestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  digest: Digest,
  segments: z.array(CoverageManifestSegmentV1).min(1).max(4),
});

export const ContextPackBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intakeDigest: Digest,
  assessmentDigest: Digest,
  scopeDigest: Digest,
  policyRevision: Id,
  rankerRevision: Id,
  chunkerRevision: Id,
  lane: z.enum(["soul", "noitra"]),
  sources: z.array(ContextSourceVersionRefV1).max(64),
  fragments: z.array(ContextFragmentV1).max(24),
  coverage: z.array(ContextCoverageV1).max(32),
  admittedObjectiveIds: UniqueIds,
  continuedObjectiveIds: UniqueIds,
  disposition: z.enum(["ready", "partial", "blocked", "needs_segmented_plan"]),
  coverageManifestDigest: Digest.optional(),
  coverageManifest: CoverageManifestV1.optional(),
}).superRefine((pack, ctx) => {
  const admitted = new Set(pack.admittedObjectiveIds);
  const continued = new Set(pack.continuedObjectiveIds);
  const sources = new Map(pack.sources.map((source) => [source.versionId, source]));
  const fragments = new Map(pack.fragments.map((fragment) => [fragment.fragmentId, fragment]));
  const requirementIds = new Set(pack.coverage.map((item) => item.requirementId));
  if (sources.size !== pack.sources.length || fragments.size !== pack.fragments.length || requirementIds.size !== pack.coverage.length) {
    ctx.addIssue({ code: "custom", message: "Context source, fragment and requirement identifiers must be unique." });
  }
  if (pack.sources.some((source, index) => index > 0 && pack.sources[index - 1]!.versionId >= source.versionId)) {
    ctx.addIssue({ code: "custom", message: "Context sources must use canonical version order." });
  }
  if (!pack.admittedObjectiveIds.every((id, index) => index === 0 || pack.admittedObjectiveIds[index - 1]! < id)
    || !pack.continuedObjectiveIds.every((id, index) => index === 0 || pack.continuedObjectiveIds[index - 1]! < id)) {
    ctx.addIssue({ code: "custom", message: "Objective scope lists must use canonical order." });
  }
  if (pack.coverage.some((item, index) => index > 0 && pack.coverage[index - 1]!.requirementId >= item.requirementId)) {
    ctx.addIssue({ code: "custom", message: "Coverage records must use canonical requirement order." });
  }
  if (pack.continuedObjectiveIds.some((id) => !admitted.has(id))) ctx.addIssue({ code: "custom", message: "Continued scope must be admitted." });
  if (pack.coverageManifest && (pack.coverageManifest.segments.some((segment, index) =>
    index > 0 && pack.coverageManifest!.segments[index - 1]!.id >= segment.id)
    || new Set(pack.coverageManifest.segments.map((segment) => segment.id)).size !== pack.coverageManifest.segments.length
    || pack.coverageManifest.segments.some((segment) => !sources.has(segment.sourceVersionId)
      || sources.get(segment.sourceVersionId)?.representationId !== segment.representationId
      || segment.objectiveIds.some((id) => !continued.has(id))))) {
    ctx.addIssue({ code: "custom", message: "Coverage manifest segments must bind authorized source versions and continued objectives in stable order." });
  }
  if (pack.sources.filter((source) => source.kind === "task").length !== 1) {
    ctx.addIssue({ code: "custom", message: "Every context pack must bind exactly one sealed task source." });
  }
  for (const fragment of pack.fragments) {
    const source = sources.get(fragment.sourceVersionId);
    if (!source || source.representationId !== fragment.representationId
      || fragment.visibleToObjectiveIds.some((id) => !continued.has(id))
      || fragment.requiredForIds.some((id) => !requirementIds.has(id))) {
      ctx.addIssue({ code: "custom", message: "Fragment source, objective scope or requirement scope is inconsistent." });
    }
    if (fragment.trust === "task_instruction" && source?.kind !== "task") {
      ctx.addIssue({ code: "custom", message: "Task instructions must trace to the sealed task source." });
    }
  }
  for (const coverage of pack.coverage) {
    if (!admitted.has(coverage.objectiveId)) ctx.addIssue({ code: "custom", message: "Coverage references an objective outside admitted scope." });
    if (coverage.fragmentIds.some((id) => !fragments.has(id))) ctx.addIssue({ code: "custom", message: "Coverage references an unknown fragment." });
    if (coverage.state === "present" && coverage.fragmentIds.some((id) => !fragments.get(id)?.requiredForIds.includes(coverage.requirementId))) {
      ctx.addIssue({ code: "custom", message: "Present coverage must bind its witness fragments to the requirement." });
    }
  }
  const mandatoryGap = pack.coverage.some((item) => item.mandatory && continued.has(item.objectiveId) && item.state !== "present");
  const nonOverflowMandatoryGap = pack.coverage.some((item) => item.mandatory && continued.has(item.objectiveId)
    && item.state !== "present" && item.state !== "overflow");
  const textFragmentBytes = pack.fragments.reduce((sum, fragment) => sum + (fragment.locator.kind === "text" ? fragment.byteLength : 0), 0);
  if (textFragmentBytes > 48 * 1024) ctx.addIssue({ code: "custom", message: "Text fragments exceed the initial context byte budget." });
  if (pack.disposition === "ready" && (mandatoryGap || continued.size === 0 || continued.size !== admitted.size)) {
    ctx.addIssue({ code: "custom", message: "A ready pack must continue all admitted objectives without mandatory evidence gaps." });
  }
  if (pack.disposition === "needs_segmented_plan" && (!pack.coverageManifestDigest || !pack.coverageManifest
    || pack.coverageManifest.digest !== pack.coverageManifestDigest)) {
    ctx.addIssue({ code: "custom", message: "Segmented planning requires a coverage manifest digest." });
  }
  if (pack.disposition !== "needs_segmented_plan" && (pack.coverageManifestDigest || pack.coverageManifest)) {
    ctx.addIssue({ code: "custom", message: "A coverage manifest is only valid for a segmented planning handoff." });
  }
  if (pack.disposition === "partial" && (continued.size === 0 || continued.size === admitted.size)) {
    ctx.addIssue({ code: "custom", message: "Partial context must continue a nonempty subset of admitted objectives." });
  }
  if (pack.disposition === "partial" && mandatoryGap) ctx.addIssue({ code: "custom", message: "Partial context cannot continue an objective with a mandatory evidence gap." });
  if (pack.disposition === "blocked" && continued.size > 0) {
    ctx.addIssue({ code: "custom", message: "Blocked context cannot authorize continued objectives." });
  }
  if (pack.disposition === "needs_segmented_plan" && (nonOverflowMandatoryGap || continued.size === 0 || continued.size !== admitted.size)) {
    ctx.addIssue({ code: "custom", message: "Segmented planning must preserve all admitted objectives and cannot hide mandatory gaps." });
  }
});

export const ContextPackV1 = z.strictObject({ schemaVersion: z.literal(1), digest: Digest, body: ContextPackBodyV1 });

export type ContextSourceVersionRefV1 = z.infer<typeof ContextSourceVersionRefV1>;
export type ContextJobClaimV1 = z.infer<typeof ContextJobClaimV1>;
export type ContextIndexPublishReceiptV1 = z.infer<typeof ContextIndexPublishReceiptV1>;
export type ContextJobPreparationV1 = z.infer<typeof ContextJobPreparationV1>;
export type ContextQueryVariantV1 = z.infer<typeof ContextQueryVariantV1>;
export type ContextQueryPlanBodyV1 = z.infer<typeof ContextQueryPlanBodyV1>;
export type ContextQueryPlanV1 = z.infer<typeof ContextQueryPlanV1>;
export type ContextScopeMemberV1 = z.infer<typeof ContextScopeMemberV1>;
export type ContextScopeBodyV1 = z.infer<typeof ContextScopeBodyV1>;
export type ContextScopeV1 = z.infer<typeof ContextScopeV1>;
export type ContextAccessReceiptV1 = z.infer<typeof ContextAccessReceiptV1>;
export type ContextFragmentV1 = z.infer<typeof ContextFragmentV1>;
export type ContextCoverageV1 = z.infer<typeof ContextCoverageV1>;
export type CoverageManifestV1 = z.infer<typeof CoverageManifestV1>;
export type ContextPackBodyV1 = z.infer<typeof ContextPackBodyV1>;
export type ContextPackV1 = z.infer<typeof ContextPackV1>;
