import { Buffer } from "node:buffer";
import { canonicalJson, digestJson } from "@noitra/admission";
import { PlanCandidateV1, PlanDecisionV1, RoutingJobClaimV1 } from "@noitra/contracts/v1";
import { validatePinnedRouteProfileV1, validateRouteBudgetBucketsV1 } from "@noitra/planning";
import type { VerifiedRouteProfileV1 } from "@noitra/planning";
import type { Pool } from "pg";
import { readRoutingQuoteAuthorityV1, type VerifiedRoutingQuoteAuthorityV1 } from "./route-authority-input.js";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const RoutingInputsReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  job: z.strictObject({
    routingJobId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
    stageGeneration: z.number().int().min(1).max(2_147_483_647),
    fence: z.string().regex(/^[1-9][0-9]{0,18}$/),
    attempt: z.number().int().min(1).max(2), leaseUntil: z.iso.datetime(),
  }),
  run: z.strictObject({ kind: z.enum(["work", "war_soul", "war_noitra"]), status: z.enum(["queued", "running"]) }),
  lane: z.strictObject({ kind: z.enum(["soul", "noitra"]), status: z.enum(["queued", "running"]) }),
  handoff: z.strictObject({ outboxId: z.uuid(), eventType: z.enum(["PlanPrepared", "PlanPartial"]) }),
  planDecision: z.strictObject({
    decisionId: z.uuid(), status: z.enum(["prepared", "partial"]), digest: Digest,
    body: z.unknown(), canonicalBodyBase64: z.string().min(4).max(131_072),
  }),
  inputRefs: z.strictObject({
    intakeDigest: Digest, assessmentDigest: Digest, scopeId: z.uuid(), scopeDigest: Digest,
    packId: z.uuid(), packDigest: Digest, policyRevisionId: z.uuid(), policyEpoch: z.string(),
    catalogRevisionId: z.uuid(), catalogEpoch: z.string(), membershipEpoch: z.string(),
  }),
  routeProfile: z.unknown(),
  budgetBuckets: z.unknown(),
  candidates: z.array(z.strictObject({
    candidateId: z.uuid(), ordinal: z.number().int().min(0).max(2), digest: Digest,
    body: z.unknown(), canonicalBodyBase64: z.string().min(4).max(262_144),
    resourceUpperBound: z.unknown(), catalogRevisionId: z.uuid(), catalogRevision: z.string(),
    recipeRevisionId: z.uuid(), recipeRevision: z.string(), recipeEpoch: z.string(),
    templateRevisionId: z.uuid(), templateRevision: z.string(), templateEpoch: z.string(),
    nodes: z.array(z.unknown()).max(16), finalContracts: z.array(z.unknown()).max(64),
    mandatoryGates: z.array(z.unknown()).max(32),
  })).max(3),
});

export type RoutingInputsQueryV1 = (sql: string, values: readonly unknown[]) => Promise<{
  rows: Array<{ inputs?: unknown }>;
}>;

export type VerifiedRoutingInputsV1 = z.infer<typeof RoutingInputsReadV1> & {
  planDecision: z.infer<typeof RoutingInputsReadV1>["planDecision"] & { body: z.infer<typeof PlanDecisionV1> };
  candidates: Array<z.infer<typeof RoutingInputsReadV1>["candidates"][number] & {
    body: z.infer<typeof PlanCandidateV1>["body"];
    resourceUpperBound: z.infer<typeof PlanCandidateV1>["resourceUpperBound"];
  }>;
};

export type VerifiedRoutingContextV1 = Omit<VerifiedRoutingInputsV1, "routeProfile" | "budgetBuckets"> & {
  routeProfile: VerifiedRouteProfileV1;
  budgetBuckets: NonNullable<ReturnType<typeof validateRouteBudgetBucketsV1>>;
  quoteAuthority: VerifiedRoutingQuoteAuthorityV1;
};

function decodeCanonicalBase64(value: string): Buffer | null {
  const compact = value.replace(/[\r\n\t ]/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) return null;
  const bytes = Buffer.from(compact, "base64");
  return bytes.toString("base64") === compact ? bytes : null;
}

/** Read and verify the exact lease-fenced routing snapshot before route search. */
export async function readRoutingInputsV1(input: {
  query: RoutingInputsQueryV1;
  workerId: string;
  claim: unknown;
}): Promise<VerifiedRoutingInputsV1> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  if (!z.uuid().safeParse(input.workerId).success || !claim.success) throw new Error("ROUTING_READ_IDENTITY_INVALID");
  const result = await input.query(
    "select private.read_routing_inputs($1::uuid,$2::uuid,$3::uuid,$4::bigint) as inputs",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence],
  );
  const parsed = RoutingInputsReadV1.safeParse(result.rows[0]?.inputs);
  if (!parsed.success) throw new Error("ROUTING_INPUTS_INVALID");
  const value = parsed.data;
  if (value.job.routingJobId !== claim.data.routingJobId || value.job.runId !== claim.data.runId
    || value.job.laneId !== claim.data.laneId || value.job.stageGeneration !== claim.data.stageGeneration
    || value.job.fence !== claim.data.leaseFence || value.handoff.outboxId !== claim.data.planOutboxId
    || value.planDecision.decisionId !== claim.data.planDecisionId
    || value.job.attempt !== claim.data.attempt
    || Date.parse(value.job.leaseUntil) <= Date.now()) throw new Error("ROUTING_CLAIM_INPUT_MISMATCH");

  const decisionBytes = decodeCanonicalBase64(value.planDecision.canonicalBodyBase64);
  const decision = PlanDecisionV1.safeParse(value.planDecision.body);
  if (!decisionBytes || !decision.success || decision.data.status !== value.planDecision.status
    || !["prepared", "partial"].includes(decision.data.status)
    || decisionBytes.toString("utf8") !== canonicalJson(decision.data)
    || digestJson(decision.data) !== value.planDecision.digest) throw new Error("ROUTING_PLAN_DECISION_INTEGRITY_FAILED");

  const candidates = value.candidates.map((candidate) => {
    const bodyBytes = decodeCanonicalBase64(candidate.canonicalBodyBase64);
    const candidateBody = PlanCandidateV1.safeParse({
      schemaVersion: 1, digest: candidate.digest, body: candidate.body, resourceUpperBound: candidate.resourceUpperBound,
    });
    if (!bodyBytes || !candidateBody.success || candidateBody.data.digest !== candidate.digest
      || bodyBytes.toString("utf8") !== canonicalJson(candidateBody.data.body)
      || digestJson(candidateBody.data.body) !== candidate.digest
      || canonicalJson(candidate.resourceUpperBound) !== canonicalJson(candidateBody.data.resourceUpperBound)
      || candidateBody.data.body.recipeRevision !== candidate.recipeRevision
      || candidateBody.data.body.templateRevision !== candidate.templateRevision
      || candidateBody.data.body.mode !== value.run.kind
      || candidateBody.data.body.lane !== value.lane.kind
      || candidateBody.data.body.intakeDigest !== value.inputRefs.intakeDigest
      || candidateBody.data.body.assessmentDigest !== value.inputRefs.assessmentDigest
      || candidateBody.data.body.scopeDigest !== value.inputRefs.scopeDigest
      || candidateBody.data.body.contextPackDigest !== value.inputRefs.packDigest) {
      throw new Error("ROUTING_PLAN_CANDIDATE_INTEGRITY_FAILED");
    }
    return { ...candidate, body: candidateBody.data.body, resourceUpperBound: candidateBody.data.resourceUpperBound };
  });
  const candidateDigests = candidates.map((candidate) => candidate.digest).sort();
  const expectedDigests = [...decision.data.candidateDigests].sort();
  const ordinals = candidates.map((candidate) => candidate.ordinal).sort((a, b) => a - b);
  if (candidateDigests.length !== expectedDigests.length
    || candidateDigests.some((digest, index) => digest !== expectedDigests[index])
    || ordinals.some((ordinal, index) => ordinal !== index)
    || value.planDecision.status === "prepared" && value.handoff.eventType !== "PlanPrepared"
    || value.planDecision.status === "partial" && value.handoff.eventType !== "PlanPartial"
    || value.run.kind === "work" && value.lane.kind !== "noitra"
    || value.run.kind === "war_soul" && value.lane.kind !== "soul"
    || value.run.kind === "war_noitra" && value.lane.kind !== "noitra") {
    throw new Error("ROUTING_PLAN_CANDIDATE_SET_MISMATCH");
  }
  return { ...value, planDecision: { ...value.planDecision, body: decision.data }, candidates } as VerifiedRoutingInputsV1;
}

/**
 * Join the fenced routing read with the independently verified quote authority.
 * The profile and lane budget are rejected before any route options are derived.
 */
export async function readVerifiedRoutingContextV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
}): Promise<VerifiedRoutingContextV1> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) throw new Error("ROUTING_CONTEXT_IDENTITY_INVALID");
  const routing = await readRoutingInputsV1({
    query: (sql, values) => input.pool.query(sql, [...values]) as Promise<{ rows: Array<{ inputs?: unknown }> }>,
    workerId: input.workerId,
    claim: claim.data,
  });
  const profile = validatePinnedRouteProfileV1(routing.routeProfile);
  if (!profile.ok) throw new Error("ROUTING_PROFILE_INVALID");
  const budgetBuckets = validateRouteBudgetBucketsV1(routing.budgetBuckets);
  if (!budgetBuckets) throw new Error("ROUTING_BUDGET_SNAPSHOT_INVALID");

  const quoteAuthority = await readRoutingQuoteAuthorityV1({
    pool: input.pool,
    workerId: input.workerId,
    workspaceId: claim.data.workspaceId,
    routingJobId: claim.data.routingJobId,
    fence: claim.data.leaseFence,
    expectedMode: routing.run.kind,
  });
  const pins = quoteAuthority.pins;
  if (quoteAuthority.workspaceId !== claim.data.workspaceId || pins.mode !== routing.run.kind
    || pins.routingPolicyRevisionId !== profile.profile.policyRevisionId
    || pins.catalogSnapshotId !== profile.profile.catalogSnapshotId
    || pins.costModelRevisionId !== profile.profile.costModelRevisionId
    || digestJson(routing.routeProfile) !== digestJson(quoteAuthority.authoritySource.routeProfile)) {
    throw new Error("ROUTING_PROFILE_QUOTE_PIN_MISMATCH");
  }
  return { ...routing, routeProfile: profile.profile, budgetBuckets, quoteAuthority } as VerifiedRoutingContextV1;
}
