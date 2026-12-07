import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  ExecutionNodeArtifactBodyV1,
  ExecutionNodeArtifactInputV1,
  ExecutionNodeArtifactSetV1,
  ExecutionNodeArtifactV1,
  ExecutionCandidateArtifactV1,
  ExecutionRequestProofV1,
  EXECUTION_MAX_OUTPUT_BYTES_V1,
  PlanCandidateV1,
  type ExecutionNodeArtifact,
} from "@noitra/contracts/v1";
import { z } from "zod";
import { verifyExecutionCandidateArtifactV1 } from "./candidate-artifact.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Scope = z.strictObject({
  artifactId: z.uuid(), workspaceId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
  routeBindingId: z.uuid(), stageGeneration: z.number().int().min(1).max(2_147_483_647),
  executionJobId: z.uuid(), nodeId: Id, createdAtUtc: z.iso.datetime(),
});
const OutputInput = z.strictObject({
  port: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  schemaRef: Id,
  objectRef: z.uuid(),
  declaredMediaType: z.enum(["text/plain", "application/json"]),
  schemaValidation: z.strictObject({
    schemaDigest: Digest, validatorRevision: Id, validatedContentSha256: Digest, verdict: z.literal("pass"),
  }),
  bytes: z.instanceof(Uint8Array),
});

/** Convert one verified model candidate into its exact single output port artifact. */
export function sealExecutionNodeArtifactFromModelCandidateV1(input: {
  scope: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
  requestProof: unknown;
  candidateManifest: unknown;
  candidateBytes: Uint8Array;
  outputObjectRef: string;
}): ExecutionNodeArtifact | null {
  const scope = Scope.safeParse(input.scope);
  const plan = PlanCandidateV1.safeParse(input.plan);
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const candidate = ExecutionCandidateArtifactV1.safeParse(input.candidateManifest);
  if (!scope.success || !plan.success || !proof.success || !candidate.success
    || !(input.candidateBytes instanceof Uint8Array) || !z.uuid().safeParse(input.outputObjectRef).success
    || input.outputObjectRef === candidate.data.body.objectRef
    || digestJson(plan.data.body) !== plan.data.digest
    || !verifyExecutionCandidateArtifactV1(candidate.data, proof.data, input.candidateBytes)) return null;

  const node = plan.data.body.nodes.find((value) => value.id === scope.data.nodeId);
  const output = node?.outputs[0];
  const validation = candidate.data.body.schemaValidation;
  if (!node || node.kind !== "generate" || node.outputs.length !== 1 || !output || !validation
    || proof.data.nodeId !== node.id || proof.data.workspaceId !== scope.data.workspaceId
    || proof.data.runId !== scope.data.runId || proof.data.laneId !== scope.data.laneId
    || proof.data.bindingGeneration !== scope.data.stageGeneration
    || candidate.data.body.nodeId !== node.id || candidate.data.body.attemptId !== proof.data.attemptId
    || candidate.data.body.workspaceId !== scope.data.workspaceId || candidate.data.body.runId !== scope.data.runId
    || candidate.data.body.laneId !== scope.data.laneId
    || candidate.data.body.bindingGeneration !== scope.data.stageGeneration
    || validation.schemaDigest !== proof.data.outputSchemaDigest
    || validation.validatorRevision !== proof.data.outputSchemaValidatorRevision
    || validation.validatedContentSha256 !== candidate.data.body.contentSha256) return null;

  return sealExecutionNodeArtifactV1({
    scope: scope.data,
    plan: plan.data,
    predecessorArtifacts: input.predecessorArtifacts,
    outputs: [{
      port: output.port, schemaRef: output.schemaRef, objectRef: input.outputObjectRef,
      declaredMediaType: candidate.data.body.declaredMediaType,
      schemaValidation: validation, bytes: input.candidateBytes,
    }],
  });
}

/** Seal a node's complete output-port set after every output passed its pinned validator. */
export function sealExecutionNodeArtifactV1(input: {
  scope: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
  outputs: unknown[];
}): ExecutionNodeArtifact | null {
  const scope = Scope.safeParse(input.scope);
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!scope.success || !plan.success || !Array.isArray(input.predecessorArtifacts)
    || !Array.isArray(input.outputs) || input.outputs.length < 1 || input.outputs.length > 16
    || digestJson(plan.data.body) !== plan.data.digest) return null;
  const node = plan.data.body.nodes.find((candidate) => candidate.id === scope.data.nodeId);
  if (!node) return null;

  const predecessors = input.predecessorArtifacts.map((value) => verifiedArtifact(value));
  if (predecessors.some((value) => value === null)) return null;
  const validPredecessors = predecessors as ExecutionNodeArtifact[];
  const expectedPredecessorIds = [...new Set(node.inputs.filter((port) => port.kind === "edge")
    .map((port) => port.producerId))].sort();
  const actualPredecessorIds = [...new Set(validPredecessors.map((artifact) => artifact.body.nodeId))].sort();
  if (JSON.stringify(expectedPredecessorIds) !== JSON.stringify(actualPredecessorIds)) return null;
  if (validPredecessors.some((artifact) => artifact.body.workspaceId !== scope.data.workspaceId
    || artifact.body.runId !== scope.data.runId || artifact.body.laneId !== scope.data.laneId
    || artifact.body.planDigest !== plan.data.digest)) return null;

  const expectedEdges = node.inputs.filter((port) => port.kind === "edge")
    .map((port) => `${port.producerId}\u0000${port.port}`).sort();
  const resolvedInputs: Array<z.infer<typeof ExecutionNodeArtifactInputV1>> = [];
  for (const edgeKey of expectedEdges) {
    const [producerNodeId, port] = edgeKey.split("\u0000");
    const matches = validPredecessors.flatMap((artifact) => artifact.body.nodeId === producerNodeId
      ? artifact.body.outputs.filter((output) => output.port === port).map(() => artifact) : []);
    if (matches.length !== 1) return null;
    resolvedInputs.push({ producerNodeId: producerNodeId!, port: port!, artifactDigest: matches[0]!.digest });
  }
  resolvedInputs.sort((a, b) => a.producerNodeId < b.producerNodeId ? -1
    : a.producerNodeId > b.producerNodeId ? 1 : a.port < b.port ? -1 : a.port > b.port ? 1 : 0);

  const outputs = input.outputs.map((value) => {
    const parsed = OutputInput.safeParse(value);
    if (!parsed.success || parsed.data.bytes.byteLength < 1
      || parsed.data.bytes.byteLength > EXECUTION_MAX_OUTPUT_BYTES_V1) return null;
    const expected = node.outputs.find((port) => port.port === parsed.data.port);
    const contentSha256 = createHash("sha256").update(parsed.data.bytes).digest("hex");
    if (!expected || expected.schemaRef !== parsed.data.schemaRef
      || parsed.data.schemaValidation.validatedContentSha256 !== contentSha256) return null;
    return {
      port: parsed.data.port, schemaRef: parsed.data.schemaRef, objectRef: parsed.data.objectRef,
      declaredMediaType: parsed.data.declaredMediaType, contentSha256,
      byteLength: parsed.data.bytes.byteLength, schemaValidation: parsed.data.schemaValidation,
    };
  });
  if (outputs.some((value) => value === null)) return null;
  const sortedOutputs = (outputs as NonNullable<(typeof outputs)[number]>[])
    .sort((a, b) => a.port < b.port ? -1 : a.port > b.port ? 1 : 0);
  const expectedOutputs = node.outputs.map((port) => `${port.port}\u0000${port.schemaRef}`).sort();
  if (JSON.stringify(expectedOutputs) !== JSON.stringify(sortedOutputs.map((port) => `${port.port}\u0000${port.schemaRef}`))) return null;
  if (sortedOutputs.reduce((sum, output) => sum + output.byteLength, 0) > EXECUTION_MAX_OUTPUT_BYTES_V1) return null;

  const body = ExecutionNodeArtifactBodyV1.safeParse({
    schemaVersion: 1, ...scope.data, nodeKind: node.kind, planDigest: plan.data.digest,
    inputArtifacts: resolvedInputs, outputs: sortedOutputs,
  });
  return body.success ? { schemaVersion: 1, body: body.data, digest: digestJson(body.data) } : null;
}

/** Verify a manifest's canonical digest, exact plan ports/edges, and all referenced output bytes. */
export function verifyExecutionNodeArtifactV1(input: {
  artifact: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
  outputBytes: unknown;
}): ExecutionNodeArtifact | null {
  const artifact = verifyExecutionNodeArtifactManifestV1({ artifact: input.artifact,
    plan: input.plan, predecessorArtifacts: input.predecessorArtifacts });
  const outputBytes = input.outputBytes;
  if (!artifact || !(outputBytes instanceof Map)) return null;
  const predecessors = input.predecessorArtifacts.map(verifiedArtifact);
  const checked = sealExecutionNodeArtifactV1({
    scope: {
      artifactId: artifact.body.artifactId, workspaceId: artifact.body.workspaceId,
      runId: artifact.body.runId, laneId: artifact.body.laneId,
      routeBindingId: artifact.body.routeBindingId, stageGeneration: artifact.body.stageGeneration,
      executionJobId: artifact.body.executionJobId, nodeId: artifact.body.nodeId,
      createdAtUtc: artifact.body.createdAtUtc,
    },
    plan: input.plan,
    predecessorArtifacts: predecessors,
    outputs: artifact.body.outputs.map((output) => ({ ...output,
      bytes: outputBytes.get(output.port) })),
  });
  return checked && checked.digest === artifact.digest
    && JSON.stringify(checked.body) === JSON.stringify(artifact.body) ? artifact : null;
}

/** Verify manifest lineage before any Storage object read is attempted. */
export function verifyExecutionNodeArtifactManifestV1(input: {
  artifact: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
}): ExecutionNodeArtifact | null {
  const artifact = verifiedArtifact(input.artifact);
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!artifact || !plan.success || !Array.isArray(input.predecessorArtifacts)
    || digestJson(plan.data.body) !== plan.data.digest
    || artifact.body.planDigest !== plan.data.digest) return null;
  const node = plan.data.body.nodes.find((candidate) => candidate.id === artifact.body.nodeId);
  if (!node || node.kind !== artifact.body.nodeKind) return null;
  const expectedOutputs = node.outputs.map((output) => `${output.port}\u0000${output.schemaRef}`).sort();
  const actualOutputs = artifact.body.outputs.map((output) => `${output.port}\u0000${output.schemaRef}`).sort();
  const expectedEdges = node.inputs.filter((port) => port.kind === "edge")
    .map((port) => `${port.producerId}\u0000${port.port}`).sort();
  const actualEdges = artifact.body.inputArtifacts.map((port) => `${port.producerNodeId}\u0000${port.port}`).sort();
  if (JSON.stringify(expectedOutputs) !== JSON.stringify(actualOutputs)
    || JSON.stringify(expectedEdges) !== JSON.stringify(actualEdges)) return null;
  const predecessors = input.predecessorArtifacts.map(verifiedArtifact);
  if (predecessors.some((value) => value === null)) return null;
  const validPredecessors = predecessors as ExecutionNodeArtifact[];
  const expectedNodeIds = [...new Set(node.inputs.filter((port) => port.kind === "edge")
    .map((port) => port.producerId))].sort();
  const actualNodeIds = [...new Set(validPredecessors.map((parent) => parent.body.nodeId))].sort();
  if (JSON.stringify(expectedNodeIds) !== JSON.stringify(actualNodeIds)
    || validPredecessors.some((parent) => parent.body.workspaceId !== artifact.body.workspaceId
      || parent.body.runId !== artifact.body.runId || parent.body.laneId !== artifact.body.laneId
      || parent.body.planDigest !== plan.data.digest)) return null;
  for (const inputRef of artifact.body.inputArtifacts) {
    const parent = validPredecessors.find((candidate) => candidate.body.nodeId === inputRef.producerNodeId);
    if (!parent || parent.digest !== inputRef.artifactDigest
      || !parent.body.outputs.some((output) => output.port === inputRef.port)) return null;
  }
  return artifact;
}

/** Verify the complete persisted ancestor closure for one current plan node. */
export function verifyExecutionNodeArtifactLineageV1(input: {
  plan: unknown;
  nodeId: string;
  artifacts: unknown[];
}): ExecutionNodeArtifact[] | null {
  const plan = PlanCandidateV1.safeParse(input.plan);
  const nodeId = Id.safeParse(input.nodeId);
  if (!plan.success || !nodeId.success || !Array.isArray(input.artifacts)
    || digestJson(plan.data.body) !== plan.data.digest) return null;
  const nodes = new Map(plan.data.body.nodes.map((node) => [node.id, node]));
  const target = nodes.get(nodeId.data);
  if (!target) return null;

  const required = new Set<string>();
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (currentId: string): boolean => {
    if (visiting.has(currentId)) return false;
    if (visited.has(currentId)) return true;
    const current = nodes.get(currentId);
    if (!current) return false;
    visiting.add(currentId);
    for (const edge of current.inputs) {
      if (edge.kind !== "edge") continue;
      required.add(edge.producerId);
      if (!visit(edge.producerId)) return false;
    }
    visiting.delete(currentId);
    visited.add(currentId);
    return true;
  };
  for (const edge of target.inputs) {
    if (edge.kind !== "edge") continue;
    required.add(edge.producerId);
    if (!visit(edge.producerId)) return null;
  }

  const artifacts = input.artifacts.map(verifiedArtifact);
  if (artifacts.some((artifact) => artifact === null)) return null;
  const verified = artifacts as ExecutionNodeArtifact[];
  const byNode = new Map(verified.map((artifact) => [artifact.body.nodeId, artifact]));
  if (byNode.size !== verified.length || byNode.size !== required.size
    || [...required].some((ancestorId) => !byNode.has(ancestorId))) return null;

  for (const artifact of verified) {
    const current = nodes.get(artifact.body.nodeId);
    if (!current || artifact.body.nodeKind !== current.kind
      || artifact.body.workspaceId !== verified[0]?.body.workspaceId
      || artifact.body.runId !== verified[0]?.body.runId
      || artifact.body.laneId !== verified[0]?.body.laneId
      || artifact.body.planDigest !== plan.data.digest) return null;
    const direct = [...new Set(current.inputs.filter((edge) => edge.kind === "edge")
      .map((edge) => edge.producerId))].sort();
    const predecessors = direct.map((parentId) => byNode.get(parentId));
    if (predecessors.some((parent) => parent === undefined)
      || !verifyExecutionNodeArtifactManifestV1({ artifact, plan: plan.data,
        predecessorArtifacts: predecessors as ExecutionNodeArtifact[] })) return null;
  }
  return verified.sort((left, right) => left.body.nodeId < right.body.nodeId ? -1
    : left.body.nodeId > right.body.nodeId ? 1 : 0);
}

/** Bind an already verified DAG lineage to the current workspace/run/lane and exact plan.
 * Route binding and stage generation are deliberately omitted: valid parent artifacts can
 * originate from an earlier admitted stage of this same immutable plan execution.
 */
export function verifyExecutionNodeArtifactLineageScopeV1(input: {
  artifacts: unknown[];
  workspaceId: string;
  runId: string;
  laneId: string;
  planDigest: string;
}): boolean {
  if (!Array.isArray(input.artifacts)
    || !z.uuid().safeParse(input.workspaceId).success
    || !z.uuid().safeParse(input.runId).success
    || !z.uuid().safeParse(input.laneId).success
    || !Digest.safeParse(input.planDigest).success) return false;
  const artifacts = input.artifacts.map(verifiedArtifact);
  return artifacts.every((artifact) => artifact !== null)
    && new Set((artifacts as ExecutionNodeArtifact[]).map((artifact) => artifact.body.nodeId)).size === artifacts.length
    && (artifacts as ExecutionNodeArtifact[]).every((artifact) => artifact.body.workspaceId === input.workspaceId
      && artifact.body.runId === input.runId && artifact.body.laneId === input.laneId
      && artifact.body.planDigest === input.planDigest);
}

/** Select only the direct parents needed by one node after the full closure verifies. */
export function selectExecutionNodeDirectPredecessorArtifactsV1(input: {
  plan: unknown;
  nodeId: string;
  artifacts: unknown[];
}): ExecutionNodeArtifact[] | null {
  const plan = PlanCandidateV1.safeParse(input.plan);
  const lineage = verifyExecutionNodeArtifactLineageV1(input);
  if (!plan.success || !lineage) return null;
  const node = plan.data.body.nodes.find((candidate) => candidate.id === input.nodeId);
  if (!node) return null;
  const byNode = new Map(lineage.map((artifact) => [artifact.body.nodeId, artifact]));
  return [...new Set(node.inputs.filter((edge) => edge.kind === "edge").map((edge) => edge.producerId))]
    .sort().map((parentId) => byNode.get(parentId)!).filter((artifact) => artifact !== undefined);
}

/** Verify a complete artifact frontier; later nodes can only consume sealed predecessor ports. */
export function verifyExecutionNodeArtifactSetV1(value: unknown): z.infer<typeof ExecutionNodeArtifactSetV1> | null {
  const parsed = ExecutionNodeArtifactSetV1.safeParse(value);
  if (!parsed.success || digestJson(parsed.data.plan.body) !== parsed.data.plan.digest) return null;
  const artifacts = parsed.data.artifacts;
  if (artifacts.length !== parsed.data.plan.body.nodes.length
    || artifacts.some((artifact) => !verifiedArtifact(artifact))) return null;
  const byNode = new Map(artifacts.map((artifact) => [artifact.body.nodeId, artifact]));
  if (byNode.size !== artifacts.length || parsed.data.plan.body.nodes.some((node) => !byNode.has(node.id))) return null;
  const first = artifacts[0]!.body;
  if (artifacts.some((artifact) => artifact.body.workspaceId !== first.workspaceId
    || artifact.body.runId !== first.runId || artifact.body.laneId !== first.laneId)) return null;
  for (const artifact of artifacts) {
    const node = parsed.data.plan.body.nodes.find((candidate) => candidate.id === artifact.body.nodeId);
    if (!node || artifact.body.nodeKind !== node.kind || artifact.body.planDigest !== parsed.data.plan.digest) return null;
    const expectedEdges = node.inputs.filter((port) => port.kind === "edge")
      .map((port) => `${port.producerId}\u0000${port.port}`).sort();
    const actualEdges = artifact.body.inputArtifacts.map((port) => `${port.producerNodeId}\u0000${port.port}`).sort();
    if (JSON.stringify(expectedEdges) !== JSON.stringify(actualEdges)) return null;
    for (const input of artifact.body.inputArtifacts) {
      const parent = byNode.get(input.producerNodeId);
      if (!parent || parent.digest !== input.artifactDigest || !parent.body.outputs.some((port) => port.port === input.port)) return null;
    }
  }
  return parsed.data;
}

function verifiedArtifact(value: unknown): ExecutionNodeArtifact | null {
  const parsed = ExecutionNodeArtifactV1.safeParse(value);
  return parsed.success && digestJson(parsed.data.body) === parsed.data.digest ? parsed.data : null;
}

