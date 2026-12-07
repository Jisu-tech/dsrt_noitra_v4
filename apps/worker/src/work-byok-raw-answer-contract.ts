export const WorkByokRawAnswerFailureCodeV1 = {
  answerScopeInvalid: "WORK_BYOK_RAW_ANSWER_SCOPE_INVALID",
  candidateScopeInvalid: "WORK_BYOK_RAW_CANDIDATE_SCOPE_INVALID",
  candidateBytesInvalid: "WORK_BYOK_RAW_CANDIDATE_BYTES_INVALID",
  candidateContentEmpty: "WORK_BYOK_RAW_CANDIDATE_CONTENT_EMPTY",
  candidateContentInvalid: "WORK_BYOK_RAW_CANDIDATE_CONTENT_INVALID",
  candidateIntegrityInvalid: "EXECUTION_CANDIDATE_INTEGRITY_INVALID",
  objectMissing: "OBJECT_MISSING",
  payloadIntegrityInvalid: "PAYLOAD_INTEGRITY_INVALID",
} as const;

const WorkByokRawCandidateRejectionCodesV1 = new Set<string>([
  WorkByokRawAnswerFailureCodeV1.answerScopeInvalid,
  WorkByokRawAnswerFailureCodeV1.candidateScopeInvalid,
  WorkByokRawAnswerFailureCodeV1.candidateBytesInvalid,
  WorkByokRawAnswerFailureCodeV1.candidateContentEmpty,
  WorkByokRawAnswerFailureCodeV1.candidateContentInvalid,
  WorkByokRawAnswerFailureCodeV1.candidateIntegrityInvalid,
  WorkByokRawAnswerFailureCodeV1.objectMissing,
  WorkByokRawAnswerFailureCodeV1.payloadIntegrityInvalid,
]);

/** Identify only terminal candidate data failures; transient storage errors remain recoverable. */
export function workByokRawCandidateRejectionCodeV1(error: unknown): string | null {
  return error instanceof Error && WorkByokRawCandidateRejectionCodesV1.has(error.message)
    ? error.message : null;
}

/** Stop Raw candidate work as soon as its owning execution lease is cancelled or lost. */
export function throwIfWorkByokRawAnswerAbortedV1(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("WORK_BYOK_RAW_ANSWER_ABORTED");
  }
}

/** Decode and validate a Raw text candidate without changing the provider's exact content. */
export function validateWorkByokRawAnswerBytesV1(bytes: Uint8Array, declaredByteLength: number): string {
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(WorkByokRawAnswerFailureCodeV1.candidateBytesInvalid);
  }
  if (bytes.byteLength !== declaredByteLength || bytes.byteLength < 1 || bytes.byteLength > 2_097_152) {
    throw new Error(WorkByokRawAnswerFailureCodeV1.candidateBytesInvalid);
  }
  if (content.trim().length === 0) {
    throw new Error(WorkByokRawAnswerFailureCodeV1.candidateContentEmpty);
  }
  if (content.includes("\u0000")) {
    throw new Error(WorkByokRawAnswerFailureCodeV1.candidateContentInvalid);
  }
  return content;
}
