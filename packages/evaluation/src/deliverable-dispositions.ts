import { digestJson } from "@noitra/admission";
import {
  EvaluationDeliverableDispositionManifestV1,
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { verifyEvaluationGateAssessmentV1 } from "./gate-receipts.js";
import { z } from "zod";

export type DeliverableDispositionV1 = {
  deliverableId: string;
  status: "eligible" | "withheld";
  applicableGateIds: string[];
  blockingGateIds: string[];
  reasonCodes: string[];
};

export type DeliverableDispositionResultV1 =
  | { status: "derived"; manifest: z.infer<typeof EvaluationDeliverableDispositionManifestV1> }
  | { status: "withheld"; reason: "INPUT_INVALID" | "PLAN_INVALID" | "ASSESSMENT_INVALID" | "SUBJECT_MISMATCH" | "PLAN_GATE_MAPPING_INVALID" };

/**
 * Derive per-deliverable gate disposition from the exact persisted plan and replayed
 * receipt assessment. This joins evidence; it does not authenticate database sources,
 * verify content semantics beyond the receipts, or authorize publication.
 */
export function deriveDeliverableDispositionsV1(value: unknown): DeliverableDispositionResultV1 {
  const parsed = DispositionInputV1.safeParse(value);
  if (!parsed.success) return withheld("INPUT_INVALID");
  const { planCandidate, gateAssessmentInput, gateAssessment } = parsed.data;
  const planDigest = planCandidate.digest;
  if (digestJson(planCandidate.body) !== planDigest) return withheld("PLAN_INVALID");
  if (!verifyEvaluationGateAssessmentV1(gateAssessmentInput, gateAssessment)) return withheld("ASSESSMENT_INVALID");
  if (planCandidate.body.intakeDigest !== gateAssessmentInput.intakeDigest
    || planCandidate.body.scopeDigest !== gateAssessmentInput.scopeDigest) return withheld("SUBJECT_MISMATCH");

  const plan = planCandidate.body;
  const finalPortsByNode = new Map<string, string[]>();
  for (const finalPort of plan.finalPorts) {
    const deliverables = finalPortsByNode.get(finalPort.nodeId) ?? [];
    deliverables.push(finalPort.deliverableId);
    finalPortsByNode.set(finalPort.nodeId, deliverables);
  }
  const nodeById = new Map(plan.nodes.map((node) => [node.id, node]));
  const deliverableIds = [...new Set(plan.finalPorts.map((port) => port.deliverableId))].sort(compareIds);
  const gateDeliverables = new Map<string, Set<string>>();
  const mappedGateIds = new Set<string>();

  for (const check of plan.mandatoryChecks) {
    if (mappedGateIds.has(check.gateId)) return withheld("PLAN_GATE_MAPPING_INVALID");
    const checkNode = nodeById.get(check.nodeId);
    if (!checkNode || checkNode.kind !== "verify" || !checkNode.requiredGateIds.includes(check.gateId)
      || check.targetIds.length === 0 || check.targetIds.some((targetId) => !checkNode.dependsOn.includes(targetId))) {
      return withheld("PLAN_GATE_MAPPING_INVALID");
    }
    const targets = new Set<string>();
    for (const targetId of check.targetIds) {
      const targetNode = nodeById.get(targetId);
      const finalDeliverables = finalPortsByNode.get(targetId) ?? [];
      if (!targetNode || finalDeliverables.length === 0
        || finalDeliverables.some((deliverableId) => !targetNode.deliverableIds.includes(deliverableId))) {
        return withheld("PLAN_GATE_MAPPING_INVALID");
      }
      for (const deliverableId of finalDeliverables) targets.add(deliverableId);
    }
    if (targets.size === 0) return withheld("PLAN_GATE_MAPPING_INVALID");
    gateDeliverables.set(check.gateId, targets);
    mappedGateIds.add(check.gateId);
  }

  const requiredGates = gateAssessmentInput.gates.filter((gate) => gate.mandatory);
  if (requiredGates.some((gate) => !mappedGateIds.has(gate.gateId))
    || [...mappedGateIds].some((gateId) => !requiredGates.some((gate) => gate.gateId === gateId))) {
    return withheld("PLAN_GATE_MAPPING_INVALID");
  }

  const resultByGate = new Map(gateAssessment.gateResults.map((result) => [result.gateId, result]));
  const unexpectedAssessmentReasons = gateAssessment.reasons.filter((reason) =>
    reason !== "MANDATORY_GATE_FAILED" && reason !== "MANDATORY_GATE_INSUFFICIENT");
  const deliverables = deliverableIds.map((deliverableId): DeliverableDispositionV1 => {
    const applicableGateIds = requiredGates.filter((gate) => gateDeliverables.get(gate.gateId)?.has(deliverableId))
      .map((gate) => gate.gateId).sort(compareIds);
    const blockingGateIds = applicableGateIds.filter((gateId) => {
      const result = resultByGate.get(gateId);
      return result?.verdict !== "pass" && result?.verdict !== "not_applicable";
    });
    const reasonCodes = new Set<string>();
    if (applicableGateIds.length === 0) reasonCodes.add("NO_REQUIRED_GATE_MAPPING");
    for (const gateId of blockingGateIds) {
      const result = resultByGate.get(gateId);
      if (!result) reasonCodes.add("GATE_RESULT_MISSING");
      else if (result.reasonCodes.length) for (const code of result.reasonCodes) reasonCodes.add(code);
      else reasonCodes.add("GATE_NOT_PASSED");
    }
    if (unexpectedAssessmentReasons.length) reasonCodes.add("ASSESSMENT_HAS_UNMAPPED_FAILURE");
    const orderedReasons = [...reasonCodes].sort(compareIds);
    return {
      deliverableId,
      status: orderedReasons.length === 0 ? "eligible" : "withheld",
      applicableGateIds,
      blockingGateIds,
      reasonCodes: orderedReasons,
    };
  });
  const manifestBody = {
    schemaVersion: 1 as const,
    interpretation: "plan_gate_receipt_join_only" as const,
    planDigest,
    assessmentDigest: gateAssessment.digest,
    deliverables,
  };
  const manifest = EvaluationDeliverableDispositionManifestV1.safeParse({
    schemaVersion: 1,
    body: manifestBody,
    digest: digestJson(manifestBody),
  });
  return manifest.success ? { status: "derived", manifest: manifest.data } : withheld("PLAN_GATE_MAPPING_INVALID");
}

/** Verify disposition-manifest structure and canonical digest; this does not authenticate its sources. */
export function verifyDeliverableDispositionManifestV1(value: unknown) {
  const manifest = EvaluationDeliverableDispositionManifestV1.safeParse(value);
  return manifest.success && digestJson(manifest.data.body) === manifest.data.digest ? manifest.data : null;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function withheld(reason: Extract<DeliverableDispositionResultV1, { status: "withheld" }> ["reason"]): DeliverableDispositionResultV1 {
  return { status: "withheld", reason };
}

const DispositionInputV1 = z.strictObject({
  planCandidate: PlanCandidateV1,
  gateAssessmentInput: EvaluationGateAssessmentInputV1,
  gateAssessment: EvaluationGateAssessmentResultV1,
});
