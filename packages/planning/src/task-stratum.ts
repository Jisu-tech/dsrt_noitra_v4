import { digestJson } from "@noitra/admission";
import { AssessmentBodyV1, ContextPackV1, PlanCandidateV1, SealedIntakeV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);

export const RouteTaskStratumBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  objectiveFamilies: z.array(z.string().min(1).max(64)).min(1).max(40)
    .refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  demandBand: z.enum(["D0", "D1", "D2", "D3"]),
  languageTags: z.array(z.string().min(2).max(35)).min(1).max(32)
    .refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  inputModalities: z.array(z.enum(["text", "image", "audio", "audio_transcript", "document", "other"]))
    .min(1).max(8).refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  riskTier: z.enum(["R0", "R1", "R2", "R3"]),
});

export const RouteTaskStratumV1 = z.strictObject({ ...RouteTaskStratumBodyV1.shape, digest: Digest });
export type RouteTaskStratumV1 = z.infer<typeof RouteTaskStratumV1>;

export type RouteTaskStratumErrorV1 =
  | "PLAN_INVALID"
  | "ASSESSMENT_INVALID"
  | "INTAKE_INVALID"
  | "CONTEXT_PACK_INVALID"
  | "PLAN_DIGEST_MISMATCH"
  | "ASSESSMENT_DIGEST_MISMATCH"
  | "ASSESSMENT_LANE_MISMATCH"
  | "INTAKE_DIGEST_MISMATCH"
  | "CONTEXT_PACK_DIGEST_MISMATCH"
  | "SOURCE_REPRESENTATION_MISMATCH"
  | "ASSESSMENT_NOT_DISPATCHABLE"
  | "OBJECTIVE_SCOPE_MISMATCH"
  | "TASK_STRATUM_UNKNOWN";

export type RouteTaskStratumResultV1 =
  | { ok: false; reason: RouteTaskStratumErrorV1 }
  | { ok: true; value: RouteTaskStratumV1 };

/**
 * Derive the quality-qualification slice from the exact admitted task, assessment,
 * and plan. Unknown family, complexity, or risk never becomes a favorable default.
 */
export function deriveRouteTaskStratumV1(input: {
  plan: unknown;
  assessmentBody: unknown;
  intake: unknown;
  contextPack: unknown;
}): RouteTaskStratumResultV1 {
  const planResult = PlanCandidateV1.safeParse(input?.plan);
  if (!planResult.success) return { ok: false, reason: "PLAN_INVALID" };
  const assessmentResult = AssessmentBodyV1.safeParse(input.assessmentBody);
  if (!assessmentResult.success) return { ok: false, reason: "ASSESSMENT_INVALID" };
  const intakeResult = SealedIntakeV1.safeParse(input.intake);
  if (!intakeResult.success) return { ok: false, reason: "INTAKE_INVALID" };
  const contextPackResult = ContextPackV1.safeParse(input.contextPack);
  if (!contextPackResult.success) return { ok: false, reason: "CONTEXT_PACK_INVALID" };

  const plan = planResult.data;
  const assessment = assessmentResult.data;
  const intake = intakeResult.data;
  const contextPack = contextPackResult.data;
  if (digestJson(plan.body) !== plan.digest) return { ok: false, reason: "PLAN_DIGEST_MISMATCH" };
  if (digestJson(assessment) !== plan.body.assessmentDigest) return { ok: false, reason: "ASSESSMENT_DIGEST_MISMATCH" };
  if (assessment.lane !== plan.body.lane) return { ok: false, reason: "ASSESSMENT_LANE_MISMATCH" };
  if (digestJson(intake.body) !== intake.digest || assessment.intakeDigest !== intake.digest || plan.body.intakeDigest !== intake.digest) {
    return { ok: false, reason: "INTAKE_DIGEST_MISMATCH" };
  }
  if (digestJson(contextPack.body) !== contextPack.digest || contextPack.digest !== plan.body.contextPackDigest
    || contextPack.body.intakeDigest !== intake.digest || contextPack.body.assessmentDigest !== plan.body.assessmentDigest
    || contextPack.body.lane !== plan.body.lane || contextPack.body.scopeDigest !== plan.body.scopeDigest
    || contextPack.body.disposition === "blocked") {
    return { ok: false, reason: "CONTEXT_PACK_DIGEST_MISMATCH" };
  }

  const plannedIds = new Set(plan.body.continuedObjectiveIds);
  const packedIds = new Set(contextPack.body.continuedObjectiveIds);
  if (plannedIds.size !== packedIds.size || [...plannedIds].some((id) => !packedIds.has(id))) {
    return { ok: false, reason: "OBJECTIVE_SCOPE_MISMATCH" };
  }
  const allowedObjectiveIds = assessment.decision.kind === "proceed"
    || assessment.decision.kind === "proceed_with_assumption"
    || assessment.decision.kind === "partial"
    || assessment.decision.kind === "restrict"
    ? assessment.decision.allowedIds
    : assessment.decision.kind === "conditional"
      ? assessment.decision.branches.find((branch) => [...plannedIds].every((id) => branch.allowedIds.includes(id)))?.allowedIds ?? []
      : [];
  if (allowedObjectiveIds.length === 0) return { ok: false, reason: "ASSESSMENT_NOT_DISPATCHABLE" };

  const allowedIds = new Set(allowedObjectiveIds);
  if (plannedIds.size === 0 || [...plannedIds].some((id) => !allowedIds.has(id))) {
    return { ok: false, reason: "OBJECTIVE_SCOPE_MISMATCH" };
  }
  const objectives = assessment.objectives.filter((objective) => plannedIds.has(objective.id));
  if (objectives.length !== plannedIds.size || objectives.some((objective) => objective.unresolved
    || objective.family === "unknown" || objective.secondaryFamilies.includes("unknown"))) {
    return { ok: false, reason: "TASK_STRATUM_UNKNOWN" };
  }
  const riskByObjective = new Map(assessment.risk.perObjective.map((item) => [item.objectiveId, item.tier]));
  const riskRank = { R0: 0, R1: 1, R2: 2, R3: 3 } as const;
  const riskTiers = objectives.map((objective) => riskByObjective.get(objective.id));
  if (riskTiers.some((tier) => tier === undefined)) return { ok: false, reason: "TASK_STRATUM_UNKNOWN" };
  const riskTier = riskTiers.reduce<(typeof assessment.risk.maximumTier)>(
    (highest, tier) => tier && riskRank[tier] > riskRank[highest] ? tier : highest,
    "R0",
  );

  const demandBand = assessment.complexity.band;
  if (demandBand === "unknown") return { ok: false, reason: "TASK_STRATUM_UNKNOWN" };
  const objectiveFamilies = [...new Set(objectives.flatMap((objective) => [objective.family, ...objective.secondaryFamilies]))].sort();
  const languageTags = [...new Set(assessment.constraints
    .filter((constraint) => constraint.value.tag === "language"
      && constraint.scopeObjectiveIds.some((objectiveId) => plannedIds.has(objectiveId)))
    .map((constraint) => constraint.value.tag === "language" ? constraint.value.languageTag.toLowerCase() : ""))]
    .filter(Boolean).sort();
  if (languageTags.length === 0) languageTags.push("undetermined");

  const representationById = new Map(intake.body.attachments.flatMap((attachment) => attachment.representations.map((representation) => [
    representation.id,
    { digest: representation.digestSha256, kind: representation.kind, mediaType: attachment.detectedMediaType },
  ] as const)));
  const modalities = new Set<string>();
  for (const source of contextPack.body.sources) {
    if (source.kind === "external") modalities.add("other");
    else if (source.kind === "turn" || source.kind === "memory" || source.kind === "task") modalities.add("text");

    const representation = representationById.get(source.representationId);
    if (!representation) {
      if (source.kind === "attachment") return { ok: false, reason: "SOURCE_REPRESENTATION_MISMATCH" };
      continue;
    }
    if (representation.digest !== source.representationDigest) return { ok: false, reason: "SOURCE_REPRESENTATION_MISMATCH" };
    if (representation.kind === "raster") modalities.add("image");
    else if (representation.kind === "transcript") modalities.add("audio_transcript");
    else modalities.add("text");

    const mediaType = representation.mediaType.toLowerCase().split(";", 1)[0]!.trim();
    if (mediaType.startsWith("image/")) modalities.add("image");
    else if (mediaType.startsWith("audio/")) modalities.add("audio");
    else if (mediaType.startsWith("application/")) modalities.add("document");
    else if (!mediaType.startsWith("text/")) modalities.add("other");
  }
  if (intake.body.taskTextSource.kind === "confirmed_transcript") modalities.add("audio_transcript");
  if (modalities.size === 0) return { ok: false, reason: "TASK_STRATUM_UNKNOWN" };

  const body = RouteTaskStratumBodyV1.safeParse({
    schemaVersion: 1,
    objectiveFamilies,
    demandBand,
    languageTags,
    inputModalities: [...modalities].sort(),
    riskTier,
  });
  if (!body.success) return { ok: false, reason: "TASK_STRATUM_UNKNOWN" };
  return { ok: true, value: { ...body.data, digest: digestJson(body.data) } };
}
