import { createHash } from "node:crypto";

const ARTIFACT_ID_NAMESPACE = Buffer.from("03c9cc3d2ec45f80a148f49827ea66d8", "hex");

function uuidV5(name: string): string {
  const digest = createHash("sha1").update(ARTIFACT_ID_NAMESPACE).update(name, "utf8").digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Derive stable private artifact and output object IDs from a durable node job. */
export function deriveExecutionNodeArtifactIdsV1(input: {
  executionJobId: string;
  nodeId: string;
  outputPorts: readonly string[];
}): { artifactId: string; outputObjectRefs: ReadonlyMap<string, string> } {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.executionJobId)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.nodeId)
    || input.outputPorts.length < 1 || input.outputPorts.length > 16
    || input.outputPorts.some((port) => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(port))
    || new Set(input.outputPorts).size !== input.outputPorts.length) {
    throw new Error("EXECUTION_NODE_ARTIFACT_IDENTITY_INVALID");
  }
  const scope = `${input.executionJobId}\u0000${input.nodeId}`;
  const outputObjectRefs = new Map(input.outputPorts.map((port) => [port,
    uuidV5(`noitra/execution-node-output/v1\u0000${scope}\u0000${port}`)]));
  return {
    artifactId: uuidV5(`noitra/execution-node-artifact/v1\u0000${scope}`),
    outputObjectRefs,
  };
}
