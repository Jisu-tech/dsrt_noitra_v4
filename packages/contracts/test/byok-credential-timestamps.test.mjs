import assert from "node:assert/strict";
import test from "node:test";
import {
  ByokCredentialManagementV1,
  ByokCredentialModelListV1,
  ByokCredentialMutationResponseV1,
} from "../dist/v1/credentials.js";

const timestamp = "2026-12-05T19:48:40+05:30";
const handleId = "61a37ec9-574a-4dca-984d-b7a4f31cb235";
const allowedDataClasses = ["workspace_private"];

test("credential management accepts PostgreSQL timestamptz JSON offsets", () => {
  const result = ByokCredentialManagementV1.safeParse({
    schemaVersion: 1,
    canManageCredentials: true,
    providers: [{ providerKey: "groq", displayName: "Groq" }],
    credentials: [{
      credentialHandleId: handleId,
      providerKey: "groq",
      epoch: "1",
      state: "active",
      allowedDataClasses,
      createdAtUtc: timestamp,
      providerVerifiedAtUtc: timestamp,
      providerCatalogTruncated: false,
    }],
  });
  assert.equal(result.success, true);
});

test("credential mutation and model projections accept explicit UTC offsets", () => {
  assert.equal(ByokCredentialMutationResponseV1.safeParse({
    schemaVersion: 1,
    credentialHandleId: handleId,
    providerKey: "groq",
    epoch: "1",
    state: "active",
    allowedDataClasses,
    createdAtUtc: timestamp,
    providerVerifiedAtUtc: timestamp,
    providerCatalogTruncated: false,
    models: [{ modelId: "test-model", displayName: "Test model", lifecycle: "active", observedAtUtc: timestamp }],
  }).success, true);

  assert.equal(ByokCredentialModelListV1.safeParse({
    schemaVersion: 1,
    credentialHandleId: handleId,
    providerKey: "groq",
    providerVerifiedAtUtc: timestamp,
    providerCatalogTruncated: false,
    models: [{ modelId: "test-model", displayName: "Test model", lifecycle: "active", observedAtUtc: timestamp }],
  }).success, true);
});
