import assert from "node:assert/strict";
import test from "node:test";
import { createCredentialSaveRequestId, credentialSaveFailure, credentialSaveUnconfirmedMessage, hasNewActiveCredentialForProvider } from "../src/lib/http/credential-save-error.ts";

test("credential save references are valid UUIDs created before network submission", () => {
  const requestId = createCredentialSaveRequestId(() => "A1B2C3D4-E5F6-4789-ABCD-0123456789AB");
  assert.equal(requestId, "a1b2c3d4-e5f6-4789-abcd-0123456789ab");
  assert.throws(() => createCredentialSaveRequestId(() => "not-a-uuid"), /SECURE_REQUEST_ID_UNAVAILABLE/);
});

test("uncertain saves tell the owner not to duplicate a key visible in the refreshed list", () => {
  const message = credentialSaveUnconfirmedMessage(true, undefined, true);
  assert.match(message, /new active key for this provider/);
  assert.match(message, /Do not submit it again/);
});

test("uncertain saves allow retry only after a successful list refresh shows no new active key", () => {
  const message = credentialSaveUnconfirmedMessage(true, undefined, false);
  assert.match(message, /shows no new active key for this provider/);
  assert.match(message, /retry the save once/);
});

test("saved-key reconciliation matches only newly listed active credentials for the selected provider", () => {
  const before = [
    { credentialHandleId: "old-groq", providerKey: "groq", state: "active" },
    { credentialHandleId: "old-revoked", providerKey: "groq", state: "revoked" },
  ];
  assert.equal(
    hasNewActiveCredentialForProvider(before, [
      ...before,
      { credentialHandleId: "new-groq", providerKey: "groq", state: "active" },
    ], "groq"),
    true,
  );
  assert.equal(
    hasNewActiveCredentialForProvider(before, [
      ...before,
      { credentialHandleId: "new-openai", providerKey: "openai", state: "active" },
    ], "groq"),
    false,
  );
  assert.equal(
    hasNewActiveCredentialForProvider(before, [
      ...before,
      { credentialHandleId: "new-revoked", providerKey: "groq", state: "revoked" },
    ], "groq"),
    false,
  );
});

test("uncertain saves request a status check before any repeated submission when refresh fails", () => {
  assert.match(credentialSaveUnconfirmedMessage(false), /status check before submitting/);
});

test("uncertain saves retain the server support reference after status refresh", () => {
  const reference = "00000000-0000-4000-8000-000000000006";
  assert.match(credentialSaveUnconfirmedMessage(true, reference), new RegExp(reference));
});

test("malformed provider catalog is a definite no-save despite its 502 status", async () => {
  const result = await credentialSaveFailure(Response.json({
    error: {
      code: "PROVIDER_CATALOG_INVALID",
      message: "The provider returned an invalid model catalog. The key was not saved; retry later or contact the provider.",
      requestId: "00000000-0000-4000-8000-000000000001",
    },
  }, { status: 502 }), "fallback");

  assert.equal(result.definitelyNotSaved, true);
  assert.match(result.message, /key was not saved/);
});

test("unclassified server failures remain ambiguous", async () => {
  const result = await credentialSaveFailure(Response.json({
    error: {
      code: "CREDENTIALS_UNAVAILABLE",
      message: "Credential management is temporarily unavailable.",
      requestId: "00000000-0000-4000-8000-000000000002",
    },
  }, { status: 503 }), "fallback");

  assert.equal(result.definitelyNotSaved, false);
});

test("provider verification service failure is a definite no-save", async () => {
  const result = await credentialSaveFailure(Response.json({
    error: {
      code: "CREDENTIAL_VERIFICATION_UNAVAILABLE",
      message: "Noitra could not finish provider-key verification before saving. The key was not saved; retry after service availability recovers.",
      requestId: "00000000-0000-4000-8000-000000000003",
    },
  }, { status: 503 }), "fallback");

  assert.equal(result.definitelyNotSaved, true);
  assert.match(result.message, /key was not saved/);
});

test("database rejection is a definite rollback and preserves its safe support reference", async () => {
  const requestId = "00000000-0000-4000-8000-000000000005";
  const result = await credentialSaveFailure(Response.json({
    error: {
      code: "CREDENTIAL_SAVE_REJECTED",
      message: "Supabase rejected the key save and rolled it back. No key was saved.",
      requestId,
    },
  }, { status: 503 }), "fallback");

  assert.equal(result.definitelyNotSaved, true);
  assert.equal(result.supportReference, requestId);
});

test("provider catalog transport failure is a definite no-save", async () => {
  const result = await credentialSaveFailure(Response.json({
    error: {
      code: "PROVIDER_CATALOG_UNAVAILABLE",
      message: "Could not verify the provider key or retrieve its model list. The key was not saved.",
      requestId: "00000000-0000-4000-8000-000000000004",
    },
  }, { status: 503 }), "fallback");

  assert.equal(result.definitelyNotSaved, true);
});

test("client-side rejection is definite even if its body is malformed", async () => {
  const result = await credentialSaveFailure(new Response("bad response", { status: 400 }), "fallback");
  assert.equal(result.definitelyNotSaved, true);
  assert.equal(result.message, "fallback");
});
