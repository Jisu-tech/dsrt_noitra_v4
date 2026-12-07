import { PlanCandidateV1 } from "@noitra/contracts/v1";
import type { FutureInputPromptByteBound } from "@noitra/contracts/v2";
import { renderExecutionTextPromptV1 } from "@noitra/execution";
import type { ProviderTextPrompt } from "@noitra/execution";
import {
  validateRouteCatalogProjectionV1,
  type VerifiedRouteProfileV1,
} from "@noitra/planning";
import type { Pool } from "pg";
import type { VerifiedRoutingTaskEvidenceV1 } from "./routing-task-evidence.js";
import { readRoutingNodeFragmentsV1 } from "./routing-fragments.js";

export type VerifiedRoutingNodePromptsResultV1 =
  | { ok: false; reason: "PLAN_INVALID" | "PLAN_EVIDENCE_MISMATCH" | "PROJECTION_INVALID" | "DEPENDENT_NODE_REQUIRES_PRIOR_EXECUTION" | "PROMPT_RENDER_FAILED" }
  | { ok: true; nodePrompts: Array<{
    nodeId: string;
    rendererRevision: string;
    promptBytes: number;
    promptDigest: string;
    prompt: ProviderTextPrompt;
  }>; futureInputBounds: Array<{ nodeId: string; bound: FutureInputPromptByteBound }> };

/** Render prompts for every source-verified generate node before route construction. */
export async function renderVerifiedRoutingPlanPromptsV1(input: {
  pool: Pool;
  workerId: string;
  evidence: VerifiedRoutingTaskEvidenceV1;
  candidateId: string;
  plan: unknown;
  signal: AbortSignal;
}): Promise<VerifiedRoutingNodePromptsResultV1> {
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!plan.success) return { ok: false, reason: "PLAN_INVALID" };
  const taskEvidence = input.evidence.taskStrata.find((item) => item.planDigest === plan.data.digest);
  if (taskEvidence === undefined || plan.data.body.intakeDigest !== input.evidence.intake.digest
    || plan.data.body.assessmentDigest !== input.evidence.assessment.digest
    || plan.data.body.scopeDigest !== input.evidence.scope.digest
    || plan.data.body.contextPackDigest !== input.evidence.contextPack.digest
    || plan.data.body.mode !== input.evidence.mode || plan.data.body.lane !== input.evidence.lane) {
    return { ok: false, reason: "PLAN_EVIDENCE_MISMATCH" };
  }
  const nodePrompts: Extract<VerifiedRoutingNodePromptsResultV1, { ok: true }>["nodePrompts"] = [];
  const futureInputBounds: Array<{ nodeId: string; bound: FutureInputPromptByteBound }> = [];
  for (const node of plan.data.body.nodes.filter((item) => item.kind === "generate").sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (input.signal.aborted) return { ok: false, reason: "PROMPT_RENDER_FAILED" };
    if (node.inputs.some((item) => item.kind === "edge")) {
      const bound = input.evidence.futureInputPromptBounds.find((item) => item.candidateId === input.candidateId
        && item.planDigest === plan.data.digest && item.nodeId === node.id)?.bound;
      if (!bound) return { ok: false, reason: "DEPENDENT_NODE_REQUIRES_PRIOR_EXECUTION" };
      futureInputBounds.push({ nodeId: node.id, bound });
      continue;
    }
    const fragments = await readRoutingNodeFragmentsV1({
      pool: input.pool,
      workerId: input.workerId,
      evidence: input.evidence,
      plan: plan.data,
      nodeId: node.id,
      signal: input.signal,
    });
    const rendered = renderExecutionTextPromptV1({
      schemaVersion: 1,
      intake: input.evidence.intake,
      assessment: input.evidence.assessment,
      scope: input.evidence.scope,
      contextPack: input.evidence.contextPack,
      plan: plan.data,
      nodeId: node.id,
      verifiedFragments: fragments,
      predecessorOutputs: [],
    });
    if (!rendered.ok) return { ok: false, reason: "PROMPT_RENDER_FAILED" };
    nodePrompts.push({ nodeId: node.id, rendererRevision: rendered.rendererRevision,
      promptBytes: rendered.promptBytes, promptDigest: rendered.promptDigest, prompt: rendered.prompt });
  }
  return { ok: true, nodePrompts, futureInputBounds };
}

/**
 * Render the exact prompts for model nodes named by a verified catalog projection.
 * Nodes with predecessor edges cannot be routed yet: their exact prompt does not
 * exist until predecessor artifacts are available, so this boundary fails closed.
 */
export async function renderVerifiedRoutingNodePromptsV1(input: {
  pool: Pool;
  workerId: string;
  evidence: VerifiedRoutingTaskEvidenceV1;
  profile: VerifiedRouteProfileV1;
  projection: unknown;
  plan: unknown;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
  signal: AbortSignal;
}): Promise<VerifiedRoutingNodePromptsResultV1> {
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!plan.success) return { ok: false, reason: "PLAN_INVALID" };
  const taskEvidence = input.evidence.taskStrata.find((item) => item.planDigest === plan.data.digest);
  if (taskEvidence === undefined
    || plan.data.body.intakeDigest !== input.evidence.intake.digest
    || plan.data.body.assessmentDigest !== input.evidence.assessment.digest
    || plan.data.body.scopeDigest !== input.evidence.scope.digest
    || plan.data.body.contextPackDigest !== input.evidence.contextPack.digest
    || plan.data.body.mode !== input.evidence.mode || plan.data.body.lane !== input.evidence.lane) {
    return { ok: false, reason: "PLAN_EVIDENCE_MISMATCH" };
  }

  const projection = validateRouteCatalogProjectionV1(
    input.projection,
    input.profile,
    input.evaluatedAtUtc,
    input.dispatchDeadlineUtc,
  );
  if (!projection.ok) return { ok: false, reason: "PROJECTION_INVALID" };
  const nodeIds = [...new Set(projection.projection.routes
    .filter((route) => route.executionKind === "model")
    .map((route) => route.nodeId))].sort();
  const nodePrompts: Array<{
    nodeId: string;
    rendererRevision: string;
    promptBytes: number;
    promptDigest: string;
    prompt: ProviderTextPrompt;
  }> = [];
  const futureInputBounds: Array<{ nodeId: string; bound: FutureInputPromptByteBound }> = [];

  for (const nodeId of nodeIds) {
    if (input.signal.aborted) return { ok: false, reason: "PROMPT_RENDER_FAILED" };
    const node = plan.data.body.nodes.find((item) => item.id === nodeId);
    if (!node || node.kind !== "generate") return { ok: false, reason: "PLAN_EVIDENCE_MISMATCH" };
    if (node.inputs.some((item) => item.kind === "edge")) {
      const bound = input.evidence.futureInputPromptBounds.find((item) => item.planDigest === plan.data.digest
        && item.nodeId === node.id)?.bound;
      if (!bound) return { ok: false, reason: "DEPENDENT_NODE_REQUIRES_PRIOR_EXECUTION" };
      futureInputBounds.push({ nodeId: node.id, bound });
      continue;
    }
    const fragments = await readRoutingNodeFragmentsV1({
      pool: input.pool,
      workerId: input.workerId,
      evidence: input.evidence,
      plan: plan.data,
      nodeId,
      signal: input.signal,
    });
    const rendered = renderExecutionTextPromptV1({
      schemaVersion: 1,
      intake: input.evidence.intake,
      assessment: input.evidence.assessment,
      scope: input.evidence.scope,
      contextPack: input.evidence.contextPack,
      plan: plan.data,
      nodeId,
      verifiedFragments: fragments,
      predecessorOutputs: [],
    });
    if (!rendered.ok) return { ok: false, reason: "PROMPT_RENDER_FAILED" };
    nodePrompts.push({
      nodeId,
      rendererRevision: rendered.rendererRevision,
      promptBytes: rendered.promptBytes,
      promptDigest: rendered.promptDigest,
      prompt: rendered.prompt,
    });
  }
  return { ok: true, nodePrompts, futureInputBounds };
}
