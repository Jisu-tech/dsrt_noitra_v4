import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  ExecutionCandidateArtifactBodyV1,
  ExecutionCandidateArtifactMetadataV1,
  ExecutionCandidateArtifactV1,
  EXECUTION_MAX_OUTPUT_BYTES_V1,
  ExecutionRequestProofV1,
  type ExecutionCandidateArtifact,
  type ExecutionCandidateArtifactBody,
  type ExecutionCandidateArtifactMetadata,
} from "@noitra/contracts/v1";

/** Seal metadata only for the exact request proof and bytes written to a private, non-overwritable object. */
export function sealExecutionCandidateArtifactV1(metadataValue: unknown, requestProofValue: unknown, bytes: Uint8Array): ExecutionCandidateArtifact | null {
  const metadata = ExecutionCandidateArtifactMetadataV1.safeParse(metadataValue);
  const proof = verifiedRequestProof(requestProofValue);
  if (!metadata.success || !(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > EXECUTION_MAX_OUTPUT_BYTES_V1) return null;
  if (!proof) return null;
  const body: ExecutionCandidateArtifactBody = {
    schemaVersion: 1,
    ...metadata.data,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
  };
  if (!matchesProof(body, proof)) return null;
  const checked = ExecutionCandidateArtifactBodyV1.safeParse(body);
  if (!checked.success) return null;
  return { schemaVersion: 1, body: checked.data, digest: digestJson(checked.data) };
}

/** Verify manifest, request binding and exact candidate bytes; object-store authorization remains external. */
export function verifyExecutionCandidateArtifactV1(value: unknown, requestProofValue: unknown, bytes: Uint8Array): ExecutionCandidateArtifact | null {
  const artifact = ExecutionCandidateArtifactV1.safeParse(value);
  const proof = verifiedRequestProof(requestProofValue);
  if (!artifact.success || !(bytes instanceof Uint8Array) || bytes.byteLength !== artifact.data.body.byteLength
    || bytes.byteLength < 1 || bytes.byteLength > EXECUTION_MAX_OUTPUT_BYTES_V1) return null;
  if (!proof || !matchesProof(artifact.data.body, proof)) return null;
  if (digestJson(artifact.data.body) !== artifact.data.digest
    || createHash("sha256").update(bytes).digest("hex") !== artifact.data.body.contentSha256) return null;
  return artifact.data;
}

function verifiedRequestProof(value: unknown) {
  const proof = ExecutionRequestProofV1.safeParse(value);
  if (!proof.success) return null;
  const { digest, ...body } = proof.data;
  return digestJson(body) === digest ? proof.data : null;
}

function matchesProof(metadata: ExecutionCandidateArtifactBody, proof: NonNullable<ReturnType<typeof verifiedRequestProof>>): boolean {
  const validation = metadata.schemaValidation;
  const schemaMatches = proof.outputSchemaDigest === null
    ? validation === null
    : validation !== null && validation.schemaDigest === proof.outputSchemaDigest
      && validation.validatorRevision === proof.outputSchemaValidatorRevision
      && validation.validatedContentSha256 === metadata.contentSha256;
  return schemaMatches
    && metadata.workspaceId === proof.workspaceId && metadata.runId === proof.runId
    && metadata.laneId === proof.laneId && metadata.attemptId === proof.attemptId
    && metadata.nodeId === proof.nodeId && metadata.bindingGeneration === proof.bindingGeneration
    && metadata.requestProofDigest === proof.digest;
}

export type { ExecutionCandidateArtifactMetadata };
