import { EvaluationProfilePinV1, EvaluationProfileSelectorCatalogV1 } from "@noitra/contracts/v1";
import type { AssessmentV1, ContextPackV1, EvaluationProfilePinV1 as EvaluationProfilePin } from "@noitra/contracts/v1";

export type EvaluationProfileResolutionV1 =
  | { ok: true; profile: EvaluationProfilePin | null }
  | { ok: false; reason: "EVALUATION_PROFILE_INVALID" | "EVALUATION_PROFILE_UNAVAILABLE" };

function allowedObjectiveIds(assessment: AssessmentV1["body"]): Set<string> {
  const decision = assessment.decision;
  if (
    decision.kind === "proceed" ||
    decision.kind === "proceed_with_assumption" ||
    decision.kind === "partial" ||
    decision.kind === "restrict"
  ) {
    return new Set(decision.allowedIds);
  }
  if (decision.kind === "conditional") return new Set(decision.branches.flatMap((branch) => branch.allowedIds));
  return new Set();
}

function validPinScope(
  profile: EvaluationProfilePin,
  assessment: AssessmentV1["body"],
  admittedObjectiveIds: readonly string[],
): boolean {
  const expectedGates = [...assessment.risk.requiredGateIds].sort();
  const actualGates = profile.gates.map((gate) => gate.gateId);
  const allowed = allowedObjectiveIds(assessment);
  const admitted = new Set(admittedObjectiveIds);
  return (
    JSON.stringify(actualGates) === JSON.stringify(expectedGates) &&
    profile.gates.every((gate) =>
      gate.objectiveIds.every((objectiveId) => {
        const objective = assessment.objectives.find((item) => item.id === objectiveId);
        return (
          objective !== undefined &&
          allowed.has(objectiveId) &&
          admitted.has(objectiveId) &&
          objective.deliverables.some((deliverable) => deliverable.required)
        );
      }),
    )
  );
}

/** Resolve only an approved policy projection into the exact immutable per-run gate pin. */
export function resolveEvaluationProfileForAssessmentV1(input: {
  selection: unknown;
  assessment: AssessmentV1;
  contextPack: ContextPackV1;
}): EvaluationProfileResolutionV1 {
  const assessment = input.assessment.body;
  const admittedObjectiveIds = input.contextPack.body.admittedObjectiveIds;
  if (input.selection === null || input.selection === undefined) {
    return { ok: true, profile: null };
  }

  const directPin = EvaluationProfilePinV1.safeParse(input.selection);
  if (directPin.success) {
    if (!validPinScope(directPin.data, assessment, admittedObjectiveIds)) {
      return { ok: false, reason: "EVALUATION_PROFILE_INVALID" };
    }
    return { ok: true, profile: directPin.data };
  }

  const catalog = EvaluationProfileSelectorCatalogV1.safeParse(input.selection);
  if (!catalog.success) return { ok: false, reason: "EVALUATION_PROFILE_INVALID" };
  if (assessment.risk.requiredGateIds.length === 0) return { ok: true, profile: null };

  const allowed = allowedObjectiveIds(assessment);
  const admitted = new Set(admittedObjectiveIds);
  const objectives = assessment.objectives.filter(
    (objective) => allowed.has(objective.id) && admitted.has(objective.id),
  );
  const taskFamilySet = new Set(objectives.flatMap((objective) => [objective.family, ...objective.secondaryFamilies]));
  if (objectives.length === 0 || taskFamilySet.has("unknown")) {
    return { ok: false, reason: "EVALUATION_PROFILE_UNAVAILABLE" };
  }
  const taskFamilies = [...taskFamilySet].sort();
  const requiredGateIds = [...assessment.risk.requiredGateIds].sort();
  const selected = catalog.data.profiles.filter(
    (profile) =>
      profile.riskTiers.includes(assessment.risk.maximumTier) &&
      JSON.stringify(profile.taskFamilies) === JSON.stringify(taskFamilies) &&
      JSON.stringify(profile.requiredGateIds) === JSON.stringify(requiredGateIds),
  );
  if (selected.length !== 1) return { ok: false, reason: "EVALUATION_PROFILE_UNAVAILABLE" };

  const profile = selected[0]!;
  const gates = profile.gates.map((gate) => {
    const objectiveIds = objectives
      .filter(
        (objective) =>
          gate.objectiveFamilies.includes(objective.family) &&
          objective.deliverables.some((deliverable) => deliverable.required),
      )
      .map((objective) => objective.id)
      .sort();
    return { gateId: gate.gateId, verifierId: gate.verifierId, verifierRevision: gate.verifierRevision, objectiveIds };
  });
  const pin = EvaluationProfilePinV1.safeParse({
    evaluationPolicyRevision: profile.evaluationPolicyRevision,
    rubricDigest: profile.rubricDigest,
    policyDigest: profile.policyDigest,
    gates,
  });
  if (!pin.success || !validPinScope(pin.data, assessment, admittedObjectiveIds)) {
    return { ok: false, reason: "EVALUATION_PROFILE_INVALID" };
  }
  return { ok: true, profile: pin.data };
}
