import assert from "node:assert/strict";
import test from "node:test";
import { projectExtractiveAnswerV1 } from "../src/components/work/published-answer-projection.ts";

test("projects a strict extractive candidate to readable cited text", () => {
  const candidate = { schemaVersion: 1, kind: "noitra.extractive-answer.v1", excerpts: [
    { excerptId: "excerpt-1", fragmentId: "fragment-1", startByte: 0, endByte: 10, text: "Budget €" },
  ] };
  const result = projectExtractiveAnswerV1(JSON.stringify(candidate), "a".repeat(64));
  assert.ok(result);
  assert.equal(result.delivery.kind, "noitra.delivered-extractive-answer.v1");
  assert.equal(result.delivery.sourceCandidateDigest, "a".repeat(64));
  assert.equal(result.copyText, "Budget €\n\n[Source fragment-1, bytes 0–10]");
});

test("does not project unknown, malformed, or digestless structured content", () => {
  assert.equal(projectExtractiveAnswerV1("{\"kind\":\"unknown\"}", "a".repeat(64)), null);
  assert.equal(projectExtractiveAnswerV1("{", "a".repeat(64)), null);
  assert.equal(projectExtractiveAnswerV1("{}", "not-a-digest"), null);
});
