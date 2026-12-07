import assert from "node:assert/strict";
import test from "node:test";
import { throwIfWorkByokRawAnswerAbortedV1, validateWorkByokRawAnswerBytesV1, workByokRawCandidateRejectionCodeV1 } from "../src/work-byok-raw-answer-contract.ts";

test("accepts valid UTF-8 and preserves the provider text exactly", () => {
  for (const text of ["  Answer with Unicode: café 🧭\n", "\uFEFFExact text with a leading BOM"]) {
    const bytes = Buffer.from(text, "utf8");
    assert.equal(validateWorkByokRawAnswerBytesV1(bytes, bytes.byteLength), text);
  }
});

test("rejects empty and whitespace-only provider answers", () => {
  for (const text of ["", " \t\r\n", "\u00a0\u2003"]) {
    const bytes = Buffer.from(text, "utf8");
    assert.throws(() => validateWorkByokRawAnswerBytesV1(bytes, bytes.byteLength),
      { message: text.length === 0 ? "WORK_BYOK_RAW_CANDIDATE_BYTES_INVALID" : "WORK_BYOK_RAW_CANDIDATE_CONTENT_EMPTY" });
  }
});

test("rejects NUL characters that PostgreSQL text cannot store", () => {
  const bytes = Buffer.from("answer\u0000tail", "utf8");
  assert.throws(() => validateWorkByokRawAnswerBytesV1(bytes, bytes.byteLength),
    { message: "WORK_BYOK_RAW_CANDIDATE_CONTENT_INVALID" });
});

test("rejects malformed UTF-8 and a mismatched declared byte length", () => {
  assert.throws(() => validateWorkByokRawAnswerBytesV1(Buffer.from([0xc3, 0x28]), 2),
    { message: "WORK_BYOK_RAW_CANDIDATE_BYTES_INVALID" });
  const bytes = Buffer.from("answer", "utf8");
  assert.throws(() => validateWorkByokRawAnswerBytesV1(bytes, bytes.byteLength + 1),
    { message: "WORK_BYOK_RAW_CANDIDATE_BYTES_INVALID" });
});

test("rejects candidates larger than the existing Raw answer limit", () => {
  const bytes = Buffer.alloc(2_097_153, 0x61);
  assert.throws(() => validateWorkByokRawAnswerBytesV1(bytes, bytes.byteLength),
    { message: "WORK_BYOK_RAW_CANDIDATE_BYTES_INVALID" });
});

test("stops Raw answer work with the owning lease cancellation reason", () => {
  const controller = new AbortController();
  const reason = new Error("EXECUTION_NODE_LEASE_LOST");
  controller.abort(reason);
  assert.throws(() => throwIfWorkByokRawAnswerAbortedV1(controller.signal), reason);
  assert.doesNotThrow(() => throwIfWorkByokRawAnswerAbortedV1(new AbortController().signal));
});

test("classifies permanent candidate data failures but leaves transient storage errors recoverable", () => {
  for (const code of ["WORK_BYOK_RAW_ANSWER_SCOPE_INVALID", "WORK_BYOK_RAW_CANDIDATE_SCOPE_INVALID",
    "WORK_BYOK_RAW_CANDIDATE_CONTENT_EMPTY", "WORK_BYOK_RAW_CANDIDATE_CONTENT_INVALID",
    "EXECUTION_CANDIDATE_INTEGRITY_INVALID",
    "OBJECT_MISSING", "PAYLOAD_INTEGRITY_INVALID"]) {
    assert.equal(workByokRawCandidateRejectionCodeV1(new Error(code)), code);
  }
  assert.equal(workByokRawCandidateRejectionCodeV1(new Error("STORAGE_UNAVAILABLE")), null);
  assert.equal(workByokRawCandidateRejectionCodeV1("PAYLOAD_INTEGRITY_INVALID"), null);
});
