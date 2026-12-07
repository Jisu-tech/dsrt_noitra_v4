import assert from "node:assert/strict";
import test from "node:test";
import { managedPoolGrantAuthorizationAllowedV1 } from "../dist/route-candidate-projection.js";

test("an explicit Work BYOK model pin excludes managed-pool route authorization", () => {
  assert.equal(managedPoolGrantAuthorizationAllowedV1({ mode: "work", workRouteSelectionKind: "byok_model" }), false);
});

test("Work auto-routing and War route authorization retain their existing policy", () => {
  assert.equal(managedPoolGrantAuthorizationAllowedV1({ mode: "work", workRouteSelectionKind: null }), true);
  assert.equal(managedPoolGrantAuthorizationAllowedV1({ mode: "war_soul", workRouteSelectionKind: null }), true);
  assert.equal(managedPoolGrantAuthorizationAllowedV1({ mode: "war_noitra", workRouteSelectionKind: null }), true);
});
