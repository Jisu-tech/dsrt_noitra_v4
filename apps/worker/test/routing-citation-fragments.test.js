import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { bindRoutingNodeCitationFragmentMetadataV1 } from "../dist/routing-fragments.js";

const bytes = Buffer.from("Account balance: ₹42", "utf8");
const payloadDigest = createHash("sha256").update(bytes).digest("hex");
const contextPack = { body: {
  schemaVersion: 1,
  intakeDigest: "1".repeat(64), assessmentDigest: "2".repeat(64), scopeDigest: "3".repeat(64),
  policyRevision: "policy.context.v1", rankerRevision: "ranker.v1", chunkerRevision: "chunker.v1", lane: "noitra",
  sources: [{ sourceId: "task.source", assessmentSourceId: "prompt.original", versionId: "source.account.v1",
    kind: "task", representationId: "representation.account.v1", representationDigest: "a".repeat(64),
    accessEpoch: 0, authority: "user_supplied" }],
  fragments: [{ fragmentId: "fragment.account.1", sourceVersionId: "source.account.v1",
    representationId: "representation.account.v1", locator: { kind: "text", span: { startByte: 512,
      endByte: 512 + bytes.byteLength }, locationRef: "00000000-0000-4000-8000-000000000001", sourceLocationRef: "region.1" },
    payloadDigest, byteLength: bytes.byteLength, trust: "source_data", visibleToObjectiveIds: ["objective.1"], requiredForIds: [] }],
  coverage: [], admittedObjectiveIds: ["objective.1"], continuedObjectiveIds: ["objective.1"], disposition: "ready",
} };
const liveFragment = { fragmentId: "fragment.account.1", sourceVersionId: "source.account.v1",
  representationId: "representation.account.v1", payloadDigest, byteLength: bytes.byteLength, bytes };

test("binds verified fragment bytes to the exact source representation and source offsets", () => {
  assert.deepEqual(bindRoutingNodeCitationFragmentMetadataV1(contextPack, [liveFragment]), [{
    fragmentId: "fragment.account.1", sourceVersionId: "source.account.v1",
    representationId: "representation.account.v1", representationDigest: "a".repeat(64),
    fragmentDigest: payloadDigest, sourceStartByte: 512, sourceEndByte: 512 + bytes.byteLength, bytes,
  }]);
});

test("rejects live fragment bytes or identities that diverge from the frozen context pack", () => {
  assert.throws(() => bindRoutingNodeCitationFragmentMetadataV1(contextPack,
    [{ ...liveFragment, payloadDigest: "b".repeat(64) }]), /ROUTING_CITATION_FRAGMENT_LINEAGE_MISMATCH/);
  assert.throws(() => bindRoutingNodeCitationFragmentMetadataV1(contextPack,
    [{ ...liveFragment, sourceVersionId: "source.other.v1" }]), /ROUTING_CITATION_FRAGMENT_LINEAGE_MISMATCH/);
});
