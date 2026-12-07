import assert from "node:assert/strict";
import test from "node:test";
import { releasedAmplificationStatusV1 } from "../src/lib/amplification-status.js";

test("released answer status makes no task-quality or completion claim", () => {
  assert.equal(releasedAmplificationStatusV1(true), "Evaluated answer released");
  assert.equal(releasedAmplificationStatusV1(false), null);
});
