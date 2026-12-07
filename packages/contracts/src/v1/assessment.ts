import { z } from "zod";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const SmallText = z.string().min(1).refine((value) => new TextEncoder().encode(value).byteLength <= 512, "Text exceeds 512 UTF-8 bytes.");
const UniqueIds = z.array(Id).max(128).refine((ids) => new Set(ids).size === ids.length);
const ByteOffset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const SourceRefV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("span"), sourceId: Id, sha256: Digest, startByte: ByteOffset, endByte: ByteOffset })
    .refine((value) => value.startByte < value.endByte, "Source spans must be nonempty."),
  z.strictObject({ kind: z.literal("media"), representationId: Id, sha256: Digest }),
]);

export const TaskFamilyV1 = z.enum([
  "answer", "explain", "summarize", "extract", "transform", "compare", "analyze", "calculate",
  "create", "review", "action_request", "unknown",
]);

export const DeliverableV1 = z.strictObject({
  id: Id,
  kind: z.enum(["answer", "structured_data", "document", "code", "image", "other"]),
  required: z.boolean(),
  mimeType: z.string().min(1).max(128).optional(),
  schemaRef: Id.optional(),
});

export const ObjectiveV1 = z.strictObject({
  id: Id,
  family: TaskFamilyV1,
  secondaryFamilies: z.array(TaskFamilyV1).max(4).refine((items) => new Set(items).size === items.length),
  goalSummary: SmallText,
  unresolved: z.boolean(),
  deliverables: z.array(DeliverableV1).min(1).max(12),
  evidence: z.array(SourceRefV1).max(8),
});

const RelationshipEvidenceV1 = z.array(SourceRefV1).min(1).max(8)
  .refine((refs) => refs.every((ref) => ref.kind === "span"), "Objective relationships need task-text evidence spans.");
const SortedObjectiveIdsV1 = z.array(Id).min(2).max(8)
  .refine((ids) => new Set(ids).size === ids.length, "Independent objective IDs must be unique.")
  .refine((ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id), "Independent objective IDs must be sorted.");

/** Explicit relationship evidence; absent records mean unknown, never inferred independence. */
export const ObjectiveRelationshipV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("independent_set"), objectiveIds: SortedObjectiveIdsV1, evidence: RelationshipEvidenceV1 }),
  z.strictObject({ kind: z.literal("depends_on"), objectiveId: Id, prerequisiteObjectiveId: Id, evidence: RelationshipEvidenceV1 }),
]);
export type ObjectiveRelationshipV1 = z.infer<typeof ObjectiveRelationshipV1>;

/** Validate references, contradictory independence claims, duplicate edges, and dependency cycles. */
export function objectiveRelationshipsAreValidV1(
  objectiveIds: readonly string[],
  relationships: readonly ObjectiveRelationshipV1[],
): boolean {
  const known = new Set(objectiveIds);
  const independentGroup = new Map<string, string>();
  const edges = new Set<string>();
  const outgoing = new Map(objectiveIds.map((id) => [id, new Set<string>()]));
  const indegree = new Map(objectiveIds.map((id) => [id, 0]));

  for (const relationship of relationships) {
    if (relationship.kind === "independent_set") {
      const groupKey = relationship.objectiveIds.join("\u0000");
      if (relationship.objectiveIds.some((id) => !known.has(id) || independentGroup.has(id))) return false;
      for (const id of relationship.objectiveIds) independentGroup.set(id, groupKey);
      continue;
    }

    const { objectiveId, prerequisiteObjectiveId } = relationship;
    if (!known.has(objectiveId) || !known.has(prerequisiteObjectiveId) || objectiveId === prerequisiteObjectiveId) return false;
    const edgeKey = `${prerequisiteObjectiveId}\u0000${objectiveId}`;
    if (edges.has(edgeKey)) return false;
    edges.add(edgeKey);
    if (independentGroup.has(objectiveId) && independentGroup.get(objectiveId) === independentGroup.get(prerequisiteObjectiveId)) return false;
    outgoing.get(prerequisiteObjectiveId)!.add(objectiveId);
    indegree.set(objectiveId, indegree.get(objectiveId)! + 1);
  }

  // An independent set may appear before or after its edges in input order; recheck once all groups are known.
  for (const edgeKey of edges) {
    const [prerequisiteObjectiveId, objectiveId] = edgeKey.split("\u0000");
    if (independentGroup.has(objectiveId!) && independentGroup.get(objectiveId!) === independentGroup.get(prerequisiteObjectiveId!)) return false;
  }

  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id).sort();
  let visited = 0;
  while (ready.length > 0) {
    const current = ready.shift()!;
    visited += 1;
    for (const dependent of [...outgoing.get(current)!].sort()) {
      indegree.set(dependent, indegree.get(dependent)! - 1);
      if (indegree.get(dependent) === 0) {
        ready.push(dependent);
        ready.sort();
      }
    }
  }
  return visited === objectiveIds.length;
}

export const ConstraintValueV1 = z.discriminatedUnion("tag", [
  z.strictObject({ tag: z.literal("format"), label: SmallText }),
  z.strictObject({
    tag: z.literal("count"), unit: z.enum(["word", "bullet", "character", "item"]),
    min: z.number().int().min(0).optional(), max: z.number().int().min(0).optional(), countingPolicy: Id,
  }).refine((value) => value.min !== undefined || value.max !== undefined, "Count constraints need a bound.")
    .refine((value) => value.min === undefined || value.max === undefined || value.min <= value.max, "Minimum must not exceed maximum."),
  z.strictObject({ tag: z.literal("language"), languageTag: z.string().min(2).max(35) }),
  z.strictObject({ tag: z.literal("sources"), allowedSourceIds: UniqueIds }),
  z.strictObject({ tag: z.literal("freshness"), asOfUtc: z.iso.datetime().optional(), relativeLiteral: SmallText.optional() })
    .refine((value) => value.asOfUtc !== undefined || value.relativeLiteral !== undefined, "Freshness needs an explicit reference."),
  z.strictObject({ tag: z.literal("units"), unitLabel: SmallText }),
  z.strictObject({ tag: z.literal("precision"), tolerance: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/), unitLabel: SmallText.optional() }),
  z.strictObject({ tag: z.literal("literal"), text: SmallText }),
]);

export const ConstraintV1 = z.strictObject({
  id: Id,
  kind: z.enum(["format", "length", "language", "scope", "sources", "freshness", "units", "precision", "exclusion", "other"]),
  strength: z.enum(["required", "preferred"]),
  origin: z.enum(["explicit_user", "inferred_default"]),
  value: ConstraintValueV1,
  scopeObjectiveIds: UniqueIds,
  evidence: z.array(SourceRefV1).max(8),
}).superRefine((constraint, ctx) => {
  const allowedTags: Record<string, string[]> = {
    format: ["format"], length: ["count"], language: ["language"], scope: ["sources", "literal"],
    sources: ["sources"], freshness: ["freshness"], units: ["units"], precision: ["precision"],
    exclusion: ["literal"], other: ["literal", "format"],
  };
  if (!allowedTags[constraint.kind]?.includes(constraint.value.tag)) ctx.addIssue({ code: "custom", message: "Constraint kind and value tag do not match." });
  if (constraint.origin === "inferred_default" && constraint.strength === "required") ctx.addIssue({ code: "custom", message: "An inferred default cannot be required." });
  if (constraint.origin === "explicit_user" && (!constraint.evidence.length || constraint.evidence.some((item) => item.kind !== "span"))) {
    ctx.addIssue({ code: "custom", message: "Explicit user constraints require task-source spans." });
  }
});

const RequirementMinimumV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("boolean"), value: z.boolean() }),
  z.strictObject({ kind: z.literal("capacity"), value: z.number().int().min(0).max(2_147_483_647) }),
  z.strictObject({ kind: z.literal("capability"), value: Id }),
]);

export const RequirementV1 = z.strictObject({
  id: Id,
  objectiveId: Id,
  origin: z.enum(["explicit_user", "inferred", "policy"]),
  capabilityKey: z.enum(["text", "image", "structured_output", "calculation", "current_sources", "citation_verification", "artifact_production", "data_policy", "verifier", "other"]),
  minimum: RequirementMinimumV1,
  required: z.boolean(),
  constraintIds: UniqueIds,
  evidence: z.array(SourceRefV1).max(8),
  policyDecisionId: Id.optional(),
}).superRefine((requirement, ctx) => {
  if (requirement.origin === "explicit_user" && requirement.evidence.length === 0) ctx.addIssue({ code: "custom", message: "Explicit requirements need source evidence." });
  if (requirement.origin === "policy" && !requirement.policyDecisionId) ctx.addIssue({ code: "custom", message: "Policy-derived requirements need a policy decision reference." });
  if (requirement.origin !== "policy" && requirement.policyDecisionId) ctx.addIssue({ code: "custom", message: "Only policy-derived requirements may carry a policy decision reference." });
});

export const AmbiguityV1 = z.strictObject({
  id: Id,
  category: z.enum(["goal", "reference", "constraint", "output", "prerequisite"]),
  severity: z.enum(["minor", "blocking"]),
  reasonCode: Id,
  affectedObjectiveIds: UniqueIds,
  alternatives: z.array(z.strictObject({ id: Id, label: SmallText, unknown: z.boolean() })).max(3)
    .refine((items) => new Set(items.map((item) => item.id)).size === items.length)
    .refine((items) => items.filter((item) => item.unknown).length <= 1),
  evidence: z.array(SourceRefV1).max(8),
});

export const RiskTierV1 = z.enum(["R0", "R1", "R2", "R3"]);
export const RiskV1 = z.strictObject({
  maximumTier: RiskTierV1,
  perObjective: z.array(z.strictObject({ objectiveId: Id, tier: RiskTierV1 })).max(8),
  policyDecisionIds: UniqueIds,
  restrictions: UniqueIds,
  requiredGateIds: UniqueIds,
  evidence: z.array(SourceRefV1).max(8),
});

export const ComplexityFeatureV1 = z.strictObject({
  value: z.number().int().min(0).max(3).nullable(),
  reasonCode: Id,
  evidence: z.array(SourceRefV1).max(8),
});
export const ComplexityV1 = z.strictObject({
  context: ComplexityFeatureV1,
  reasoning: ComplexityFeatureV1,
  dependencies: ComplexityFeatureV1,
  evidence: ComplexityFeatureV1,
  precision: ComplexityFeatureV1,
  score: z.number().int().min(0).max(15).nullable(),
  band: z.enum(["D0", "D1", "D2", "D3", "unknown"]),
}).superRefine((complexity, ctx) => {
  const values = [complexity.context, complexity.reasoning, complexity.dependencies, complexity.evidence, complexity.precision].map((feature) => feature.value);
  const complete = values.every((value): value is number => value !== null);
  const expectedScore = complete ? values.reduce((sum, value) => sum + value, 0) : null;
  const expectedBand = expectedScore === null ? "unknown"
    : expectedScore <= 2 ? "D0"
      : expectedScore <= 5 ? "D1"
        : expectedScore <= 9 ? "D2" : "D3";
  const floorD2 = complete && expectedScore !== null && values.includes(3) && expectedBand !== "D3" ? "D2" : expectedBand;
  if (complexity.score !== expectedScore || complexity.band !== floorD2) ctx.addIssue({ code: "custom", message: "Complexity score and band must match the feature vector." });
});

export const AssessmentDecisionV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proceed"), allowedIds: UniqueIds }),
  z.strictObject({ kind: z.literal("proceed_with_assumption"), allowedIds: UniqueIds, assumption: SmallText, affectedObjectiveIds: UniqueIds }),
  z.strictObject({ kind: z.literal("conditional"), branches: z.array(z.strictObject({ condition: SmallText, allowedIds: UniqueIds })).min(1).max(2) }),
  z.strictObject({ kind: z.literal("clarify"), ambiguityId: Id, question: SmallText }),
  z.strictObject({ kind: z.literal("defer"), missingIds: UniqueIds, retryable: z.boolean() }),
  z.strictObject({ kind: z.enum(["partial", "restrict"]), allowedIds: UniqueIds, omittedIds: UniqueIds, reasonCode: Id }),
  z.strictObject({ kind: z.literal("deny"), reasonCode: Id }),
]);

export const AssessmentBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intakeDigest: Digest,
  policyRevision: Id,
  taxonomyRevision: Id,
  rulesRevision: Id,
  lane: z.enum(["soul", "noitra"]),
  method: z.enum(["deterministic", "assisted"]),
  objectives: z.array(ObjectiveV1).min(1).max(8),
  objectiveRelationships: z.array(ObjectiveRelationshipV1).max(64).optional(),
  constraints: z.array(ConstraintV1).max(32),
  requirements: z.array(RequirementV1).max(32),
  ambiguities: z.array(AmbiguityV1).max(8),
  risk: RiskV1,
  complexity: ComplexityV1,
  decision: AssessmentDecisionV1,
}).superRefine((assessment, ctx) => {
  const objectiveIds = assessment.objectives.map((objective) => objective.id);
  const deliverableIds = assessment.objectives.flatMap((objective) => objective.deliverables.map((deliverable) => deliverable.id));
  const constraintIds = assessment.constraints.map((constraint) => constraint.id);
  const requirementIds = assessment.requirements.map((requirement) => requirement.id);
  const ambiguityIds = assessment.ambiguities.map((ambiguity) => ambiguity.id);
  const groups = [objectiveIds, deliverableIds, constraintIds, requirementIds, ambiguityIds];
  const allIds = [...groups.flat(), ...assessment.ambiguities.flatMap((ambiguity) => ambiguity.alternatives.map((alternative) => alternative.id))];
  if (new Set(allIds).size !== allIds.length) ctx.addIssue({ code: "custom", message: "Assessment identifiers must be globally unique." });
  const objectives = new Set(objectiveIds);
  const deliverables = new Set(deliverableIds);
  const constraints = new Set(constraintIds);
  const requirements = new Set(requirementIds);
  const ambiguities = new Set(ambiguityIds);
  if (deliverableIds.length > 12) ctx.addIssue({ code: "custom", message: "Assessment contains more than 12 deliverables." });
  if (assessment.objectives.some((objective) => objective.secondaryFamilies.includes(objective.family))) ctx.addIssue({ code: "custom", message: "Primary family must not repeat as a secondary family." });
  if (assessment.objectiveRelationships !== undefined
    && !objectiveRelationshipsAreValidV1(objectiveIds, assessment.objectiveRelationships)) {
    ctx.addIssue({ code: "custom", path: ["objectiveRelationships"], message: "Objective relationship references are invalid, contradictory, duplicated, or cyclic." });
  }
  for (const constraint of assessment.constraints) if (constraint.scopeObjectiveIds.some((id) => !objectives.has(id))) ctx.addIssue({ code: "custom", message: "Constraint references an unknown objective." });
  for (const requirement of assessment.requirements) {
    if (!objectives.has(requirement.objectiveId) || requirement.constraintIds.some((id) => !constraints.has(id))) ctx.addIssue({ code: "custom", message: "Requirement references an unknown objective or constraint." });
  }
  for (const ambiguity of assessment.ambiguities) if (ambiguity.affectedObjectiveIds.some((id) => !objectives.has(id))) ctx.addIssue({ code: "custom", message: "Ambiguity references an unknown objective." });
  if (assessment.risk.perObjective.some((item) => !objectives.has(item.objectiveId)) || new Set(assessment.risk.perObjective.map((item) => item.objectiveId)).size !== assessment.risk.perObjective.length) {
    ctx.addIssue({ code: "custom", message: "Risk projection must contain unique known objectives." });
  }
  if (assessment.risk.perObjective.length !== objectiveIds.length
    || objectiveIds.some((id) => !assessment.risk.perObjective.some((item) => item.objectiveId === id))) {
    ctx.addIssue({ code: "custom", message: "Risk projection must cover every objective." });
  }
  const tierRank = { R0: 0, R1: 1, R2: 2, R3: 3 } as const;
  const maximumTier = assessment.risk.perObjective.reduce<(typeof RiskTierV1.options)[number]>((highest, item) =>
    tierRank[item.tier] > tierRank[highest] ? item.tier : highest, "R0");
  if (assessment.risk.maximumTier !== maximumTier) ctx.addIssue({ code: "custom", message: "Maximum risk tier must match the objective risk projection." });
  const decision = assessment.decision;
  if ("allowedIds" in decision && decision.allowedIds.some((id) => !objectives.has(id))) ctx.addIssue({ code: "custom", message: "Decision allows an unknown objective." });
  if (decision.kind === "proceed" && (decision.allowedIds.length !== objectiveIds.length || objectiveIds.some((id) => !decision.allowedIds.includes(id)))) {
    ctx.addIssue({ code: "custom", message: "Proceed must include every assessed objective." });
  }
  if (decision.kind === "proceed_with_assumption" && decision.affectedObjectiveIds.some((id) => !objectives.has(id))) ctx.addIssue({ code: "custom", message: "Assumption references an unknown objective." });
  if (decision.kind === "proceed_with_assumption" && (decision.allowedIds.length !== objectiveIds.length || objectiveIds.some((id) => !decision.allowedIds.includes(id)))) {
    ctx.addIssue({ code: "custom", message: "Assumption path must include every assessed objective." });
  }
  if (decision.kind === "conditional" && decision.branches.some((branch) => !branch.allowedIds.length || branch.allowedIds.some((id) => !objectives.has(id)))) {
    ctx.addIssue({ code: "custom", message: "Conditional branches need nonempty known objective sets." });
  }
  if (decision.kind === "clarify" && !ambiguities.has(decision.ambiguityId)) ctx.addIssue({ code: "custom", message: "Clarification references an unknown ambiguity." });
  if (decision.kind === "clarify" && !assessment.ambiguities.some((item) => item.id === decision.ambiguityId && item.severity === "blocking")) {
    ctx.addIssue({ code: "custom", message: "Clarification must reference a blocking ambiguity." });
  }
  if (decision.kind === "defer" && (!decision.missingIds.length || decision.missingIds.some((id) => !requirements.has(id) && !ambiguities.has(id)))) {
    ctx.addIssue({ code: "custom", message: "Deferral must reference a known missing prerequisite." });
  }
  if ((decision.kind === "partial" || decision.kind === "restrict") && (
    !decision.allowedIds.length || !decision.omittedIds.length
    || decision.allowedIds.some((id) => !objectives.has(id)) || decision.omittedIds.some((id) => !objectives.has(id))
    || decision.allowedIds.some((id) => decision.omittedIds.includes(id))
    || new Set([...decision.allowedIds, ...decision.omittedIds]).size !== objectiveIds.length
    || objectiveIds.some((id) => !decision.allowedIds.includes(id) && !decision.omittedIds.includes(id))
  )) ctx.addIssue({ code: "custom", message: "Partial decisions require disjoint, nonempty known objective sets." });
  const allowedByDecision = decision.kind === "proceed" || decision.kind === "proceed_with_assumption"
    ? decision.allowedIds
    : decision.kind === "partial" || decision.kind === "restrict" ? decision.allowedIds
      : decision.kind === "conditional" ? decision.branches.flatMap((branch) => branch.allowedIds) : [];
  if (assessment.objectives.some((objective) => objective.family === "unknown" && allowedByDecision.includes(objective.id))) {
    ctx.addIssue({ code: "custom", message: "An unresolved objective cannot be authorized for dispatch." });
  }
});

export const AssessmentV1 = z.strictObject({ schemaVersion: z.literal(1), digest: Digest, body: AssessmentBodyV1 });

const LeaseCounter = z.string().refine(
  (value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
  "Counter must be a positive PostgreSQL bigint encoded as decimal text.",
);
export const AssessmentJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  jobId: z.uuid(),
  jobKind: z.enum(["preflight", "assessment"]),
  laneId: z.uuid().nullable(),
  laneKind: z.enum(["soul", "noitra"]).nullable(),
  stageGeneration: LeaseCounter,
  fence: LeaseCounter,
  inputDigest: Digest,
  policyRevisionId: z.uuid(),
  taxonomyRevisionId: z.uuid(),
}).superRefine((value, ctx) => {
  if ((value.jobKind === "preflight") !== (value.laneId === null)
    || (value.jobKind === "preflight") !== (value.laneKind === null)) {
    ctx.addIssue({ code: "custom", path: ["laneId"], message: "Preflight claims have no lane; assessment claims require one." });
  }
});

export const AssessmentInputReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  jobId: z.uuid(),
  jobKind: z.enum(["preflight", "assessment"]),
  laneId: z.uuid().nullable(),
  laneKind: z.enum(["soul", "noitra"]).nullable(),
  stageGeneration: LeaseCounter,
  fence: LeaseCounter,
  inputDigest: Digest,
  inputPayload: z.record(z.string(), z.unknown()),
  policyRevisionId: z.uuid(),
  policyRevision: Id,
  taxonomyRevisionId: z.uuid(),
  taxonomyRevision: Id,
}).superRefine((value, ctx) => {
  if ((value.jobKind === "preflight") !== (value.laneId === null)
    || (value.jobKind === "preflight") !== (value.laneKind === null)) {
    ctx.addIssue({ code: "custom", path: ["laneId"], message: "Preflight jobs have no lane; assessment jobs require one." });
  }
});

export type SourceRefV1 = z.infer<typeof SourceRefV1>;
export type ConstraintValueV1 = z.infer<typeof ConstraintValueV1>;
export type ObjectiveV1 = z.infer<typeof ObjectiveV1>;
export type ConstraintV1 = z.infer<typeof ConstraintV1>;
export type RequirementV1 = z.infer<typeof RequirementV1>;
export type AmbiguityV1 = z.infer<typeof AmbiguityV1>;
export type AssessmentBodyV1 = z.infer<typeof AssessmentBodyV1>;
export type AssessmentV1 = z.infer<typeof AssessmentV1>;
export type AssessmentJobClaimV1 = z.infer<typeof AssessmentJobClaimV1>;
export type AssessmentInputReadV1 = z.infer<typeof AssessmentInputReadV1>;
