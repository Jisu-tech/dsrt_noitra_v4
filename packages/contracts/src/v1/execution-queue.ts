import { z } from "zod";
import { PlanCandidateV1, PlanNodeV1 } from "./plan.js";
import { PositivePostgresBigintTextV1 } from "./registry.js";
import { RouteBindingV1 } from "./routing.js";

const Uuid = z.uuid();
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const SortedIds = z.array(Identifier).max(15).refine((ids) => new Set(ids).size === ids.length
  && ids.every((id, index) => index === 0 || ids[index - 1]! < id),
"Dependencies must be unique and in stable ASCII order.");
const RouteDecisionInputRefV1 = z.object({ schemaVersion: z.literal(1), plan: PlanCandidateV1 }).passthrough();
const WorkByokBaselineDecisionInputRefV1 = z.object({
  schemaVersion: z.literal(1),
  baselineContract: z.unknown(),
}).passthrough();

/** Fenced claim for one node of the exact, immutable route binding. */
export const ExecutionNodeJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  executionJobId: Uuid,
  workspaceId: Uuid,
  routeOutboxId: Uuid,
  routeBindingId: Uuid,
  routeDecisionId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: Identifier,
  nodeOrdinal: z.number().int().min(0).max(15),
  executionKind: z.enum(["model", "local"]),
  dependsOn: SortedIds,
  leaseFence: PositivePostgresBigintTextV1,
  leaseUntilUtc: z.iso.datetime(),
  attempt: z.number().int().min(1).max(5),
});

/** Exact private inputs returned only while the matching worker fence is current. */
export const ExecutionNodeJobInputsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  executionJobId: Uuid,
  routeOutboxId: Uuid,
  routeBindingId: Uuid,
  routeDecisionId: Uuid,
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: Identifier,
  executionKind: z.enum(["model", "local"]),
  dependsOn: SortedIds,
  leaseOwner: Uuid,
  leaseFence: PositivePostgresBigintTextV1,
  leaseUntilUtc: z.iso.datetime(),
  routeBinding: RouteBindingV1,
  routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  routeDecisionInput: z.unknown(),
  routeDecisionDigest: z.string().regex(/^[0-9a-f]{64}$/),
  planNode: PlanNodeV1.optional(),
  baselineContract: z.unknown().optional(),
  baselineTaskText: z.string().max(16_384).optional(),
}).superRefine((inputs, ctx) => {
  const baselineLane = inputs.routeBinding.mode === "work" && inputs.routeBinding.lane === "raw";
  const boundNode = inputs.routeBinding.nodes.find((node) => node.nodeId === inputs.nodeId);
  if (baselineLane) {
    const decisionInput = WorkByokBaselineDecisionInputRefV1.safeParse(inputs.routeDecisionInput);
    const baseline = inputs.baselineContract && typeof inputs.baselineContract === "object"
      && !Array.isArray(inputs.baselineContract)
      ? inputs.baselineContract as Record<string, unknown> : null;
    const decisionBaseline = decisionInput.success && decisionInput.data.baselineContract
      && typeof decisionInput.data.baselineContract === "object"
      && !Array.isArray(decisionInput.data.baselineContract)
      ? decisionInput.data.baselineContract as Record<string, unknown> : null;
    if (inputs.routeBinding.planDigest !== undefined || !inputs.routeBinding.baselineContractDigest
      || inputs.executionKind !== "model" || inputs.dependsOn.length !== 0 || inputs.planNode !== undefined
      || typeof inputs.baselineTaskText !== "string" || !baseline
      || baseline.digest !== inputs.routeBinding.baselineContractDigest
      || !decisionInput.success || !decisionBaseline
      || decisionBaseline.digest !== inputs.routeBinding.baselineContractDigest
      || baseline.digest !== decisionBaseline.digest
      || inputs.routeBinding.nodes.length !== 1 || !boundNode || boundNode.executionKind !== "model"
      || baseline.runId !== inputs.runId || baseline.workspaceId !== inputs.workspaceId
      || baseline.laneId !== inputs.laneId || baseline.stageGeneration !== inputs.stageGeneration
      || baseline.boundNode === null || typeof baseline.boundNode !== "object"
      || (baseline.boundNode as Record<string, unknown>).nodeId !== inputs.nodeId) {
      ctx.addIssue({ code: "custom", path: ["baselineContract"], message: "Work/raw execution inputs require one plan-free, quote-pinned baseline model node under the exact route binding." });
    }
    if (inputs.routeBinding.stageGeneration !== inputs.stageGeneration
      || inputs.routeBinding.digest !== inputs.routeBindingDigest
      || inputs.routeBinding.routeDecisionDigest !== inputs.routeDecisionDigest) {
      ctx.addIssue({ code: "custom", path: ["routeBinding"], message: "Work/raw execution inputs must match the exact persisted route binding and decision." });
    }
    return;
  }

  if (inputs.baselineContract !== undefined || inputs.baselineTaskText !== undefined || !inputs.planNode) {
    ctx.addIssue({ code: "custom", path: ["planNode"], message: "Planned execution requires a plan node and cannot carry raw baseline inputs." });
    return;
  }
  const decisionInput = RouteDecisionInputRefV1.safeParse(inputs.routeDecisionInput);
  const decisionPlanNode = decisionInput.success
    ? decisionInput.data.plan.body.nodes.find((node) => node.id === inputs.nodeId) : undefined;
  const decisionPlanDigest = decisionInput.success ? decisionInput.data.plan.digest : null;
  if (inputs.nodeId !== inputs.planNode.id
    || JSON.stringify(inputs.dependsOn) !== JSON.stringify(inputs.planNode.dependsOn)
    || inputs.routeBinding.stageGeneration !== inputs.stageGeneration
    || inputs.routeBinding.digest !== inputs.routeBindingDigest
    || inputs.routeBinding.routeDecisionDigest !== inputs.routeDecisionDigest
    || decisionPlanDigest === null || inputs.routeBinding.planDigest !== decisionPlanDigest) {
    ctx.addIssue({ code: "custom", path: ["planNode"], message: "Claimed inputs must remain bound to the exact route and dependency pins." });
  }
  if (!decisionPlanNode || JSON.stringify(decisionPlanNode) !== JSON.stringify(inputs.planNode)) {
    ctx.addIssue({ code: "custom", path: ["routeDecisionInput"], message: "The node must match the complete pinned plan body." });
  }
  if (!boundNode || boundNode.executionKind !== inputs.executionKind) {
    ctx.addIssue({ code: "custom", path: ["routeBinding"], message: "Claimed node must exist in the exact sealed route binding." });
  }
});

export const ExecutionNodeJobRenewalV1 = z.strictObject({
  schemaVersion: z.literal(1),
  executionJobId: Uuid,
  leaseFence: PositivePostgresBigintTextV1,
  leaseUntilUtc: z.iso.datetime(),
});

export type ExecutionNodeJobClaim = z.infer<typeof ExecutionNodeJobClaimV1>;
export type ExecutionNodeJobInputs = z.infer<typeof ExecutionNodeJobInputsV1>;
export type ExecutionNodeJobRenewal = z.infer<typeof ExecutionNodeJobRenewalV1>;
