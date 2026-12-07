import { digestJson } from "@noitra/admission";
import { validateAssessmentV1 } from "@noitra/assessment";
import { validateContextPackV1, validateContextScopeV1 } from "@noitra/context";
import {
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  PlanCandidateV1,
  SealedIntakeV1,
} from "@noitra/contracts/v1";
import type { AssessmentV1, ContextPackV1, ContextScopeV1, SealedIntakeV1 as SealedIntake } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const ReadV1 = z.strictObject({
  schemaVersion: z.literal(1), workspaceId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647), leaseFence: z.string(),
  mode: z.enum(["work", "war_soul", "war_noitra"]), lane: z.enum(["soul", "noitra"]),
  planDigest: Digest,
  intake: z.strictObject({ digest: Digest, body: z.unknown() }),
  assessment: z.strictObject({ attemptId: z.uuid(), digest: Digest, body: z.unknown() }),
  scope: z.strictObject({ scopeId: z.uuid(), digest: Digest, body: z.unknown(), membershipEpoch: z.string() }),
  contextPack: z.strictObject({ packId: z.uuid(), digest: Digest,
    disposition: z.enum(["ready", "partial", "needs_segmented_plan"]), body: z.unknown() }),
});

export type VerifiedExecutionTaskEvidenceV1 = {
  workspaceId: string;
  runId: string;
  laneId: string;
  stageGeneration: number;
  leaseFence: string;
  mode: "work" | "war_soul" | "war_noitra";
  lane: "soul" | "noitra";
  intake: SealedIntake;
  assessment: AssessmentV1;
  scope: ContextScopeV1;
  contextPack: ContextPackV1;
};

/** Read current, immutable task evidence only under a live model-node lease. */
export async function readExecutionTaskEvidenceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
}): Promise<VerifiedExecutionTaskEvidenceV1> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || !z.uuid().safeParse(input.workerId).success
    || claim.data.executionKind !== "model" || nodeInputs.data.executionKind !== "model"
    || claim.data.workspaceId !== nodeInputs.data.workspaceId
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration
    || claim.data.nodeId !== nodeInputs.data.nodeId || claim.data.leaseFence !== nodeInputs.data.leaseFence) {
    throw new Error("EXECUTION_TASK_EVIDENCE_SCOPE_INVALID");
  }
  const routeInput = nodeInputs.data.routeDecisionInput;
  const planValue = routeInput && typeof routeInput === "object" && !Array.isArray(routeInput)
    ? (routeInput as Record<string, unknown>).plan : null;
  const plan = PlanCandidateV1.safeParse(planValue);
  if (!plan.success || plan.data.digest !== nodeInputs.data.routeBinding.planDigest) {
    throw new Error("EXECUTION_TASK_PLAN_INVALID");
  }

  const result = await input.pool.query<{ evidence: unknown }>(
    "select private.read_execution_task_evidence($1::uuid,$2::uuid,$3::uuid,$4::bigint) as evidence",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const parsed = ReadV1.safeParse(result.rows[0]?.evidence);
  if (!parsed.success) throw new Error("EXECUTION_TASK_EVIDENCE_READ_INVALID");
  const value = parsed.data;
  if (value.workspaceId !== claim.data.workspaceId || value.runId !== claim.data.runId
    || value.laneId !== claim.data.laneId || value.stageGeneration !== claim.data.stageGeneration
    || value.leaseFence !== claim.data.leaseFence || value.planDigest !== plan.data.digest
    || value.mode !== plan.data.body.mode || value.lane !== plan.data.body.lane
    || (value.mode === "work" && value.lane !== "noitra")
    || (value.mode === "war_soul" && value.lane !== "soul")
    || (value.mode === "war_noitra" && value.lane !== "noitra")) {
    throw new Error("EXECUTION_TASK_EVIDENCE_LINEAGE_MISMATCH");
  }

  const intake = SealedIntakeV1.safeParse({ schemaVersion: 1, digest: value.intake.digest, body: value.intake.body });
  const assessment = validateAssessmentV1({ schemaVersion: 1, digest: value.assessment.digest, body: value.assessment.body });
  const scope = validateContextScopeV1({ schemaVersion: 1, digest: value.scope.digest, body: value.scope.body });
  const contextPack = validateContextPackV1({ schemaVersion: 1, digest: value.contextPack.digest, body: value.contextPack.body });
  if (!intake.success || digestJson(intake.data.body) !== intake.data.digest
    || !assessment.ok || !scope.ok || !contextPack.ok) {
    throw new Error("EXECUTION_TASK_EVIDENCE_INTEGRITY_FAILED");
  }
  const validatedScope = scope.scope;
  const validatedAssessment = assessment.assessment;
  const validatedPack = contextPack.pack;
  if (intake.data.digest !== plan.data.body.intakeDigest
    || validatedAssessment.digest !== plan.data.body.assessmentDigest
    || validatedScope.digest !== plan.data.body.scopeDigest
    || validatedPack.digest !== plan.data.body.contextPackDigest
    || validatedScope.body.workspaceId !== value.workspaceId
    || validatedScope.body.runId !== value.runId
    || validatedScope.body.laneId !== value.laneId
    || validatedScope.body.stageGeneration !== value.stageGeneration
    || validatedScope.body.mode !== value.mode || validatedScope.body.lane !== value.lane
    || String(validatedScope.body.membershipEpoch) !== value.scope.membershipEpoch
    || validatedAssessment.body.intakeDigest !== intake.data.digest
    || validatedScope.body.intakeDigest !== intake.data.digest
    || validatedScope.body.assessmentDigest !== validatedAssessment.digest
    || validatedPack.body.intakeDigest !== intake.data.digest
    || validatedPack.body.assessmentDigest !== validatedAssessment.digest
    || validatedPack.body.scopeDigest !== validatedScope.digest
    || validatedPack.body.lane !== value.lane
    || validatedPack.body.disposition !== value.contextPack.disposition) {
    throw new Error("EXECUTION_TASK_EVIDENCE_PIN_MISMATCH");
  }
  return {
    workspaceId: value.workspaceId, runId: value.runId, laneId: value.laneId,
    stageGeneration: value.stageGeneration, leaseFence: value.leaseFence,
    mode: value.mode, lane: value.lane, intake: intake.data,
    assessment: validatedAssessment, scope: validatedScope, contextPack: validatedPack,
  };
}
