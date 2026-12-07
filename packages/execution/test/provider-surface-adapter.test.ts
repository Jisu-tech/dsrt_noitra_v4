import assert from "node:assert/strict";
import test from "node:test";
import {
  providerAdapterRevisionForSurfaceV1,
  providerSurfaceForAdapterRevisionV1,
  SUPPORTED_PROVIDER_SURFACE_ADAPTER_PAIRS_V1,
} from "../src/provider-surface-adapter.js";

test("all supported provider surfaces map bijectively to their exact pinned adapters", () => {
  assert.equal(SUPPORTED_PROVIDER_SURFACE_ADAPTER_PAIRS_V1.length, 8);
  const adapters = new Set<string>();
  for (const [surface, adapter] of SUPPORTED_PROVIDER_SURFACE_ADAPTER_PAIRS_V1) {
    assert.equal(providerAdapterRevisionForSurfaceV1(surface), adapter);
    assert.equal(providerSurfaceForAdapterRevisionV1(adapter), surface);
    adapters.add(adapter);
  }
  assert.equal(adapters.size, SUPPORTED_PROVIDER_SURFACE_ADAPTER_PAIRS_V1.length);
});

test("unknown surfaces and adapter revisions fail closed", () => {
  assert.equal(providerAdapterRevisionForSurfaceV1("unknown_provider_surface_v1"), null);
  assert.equal(providerSurfaceForAdapterRevisionV1("noitra.unregistered.adapter.v1"), null);
});
