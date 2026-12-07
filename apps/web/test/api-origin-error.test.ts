import assert from "node:assert/strict";
import test from "node:test";
import { originForbiddenMessage } from "../src/lib/http/origin-message.ts";

test("origin error names only the configured canonical app origin", () => {
  assert.equal(
    originForbiddenMessage("http://localhost:3001/path"),
    "This page was opened from a different app address. Open Noitra at http://localhost:3001 and try again.",
  );
  assert.doesNotMatch(originForbiddenMessage(undefined), /undefined|null/);
  assert.doesNotMatch(originForbiddenMessage("not-a-url"), /not-a-url/);
  assert.doesNotMatch(originForbiddenMessage("javascript:alert(1)"), /javascript/);
});

