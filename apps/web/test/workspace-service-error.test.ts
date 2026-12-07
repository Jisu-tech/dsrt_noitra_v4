import assert from "node:assert/strict";
import test from "node:test";
import { workspaceServiceError } from "../src/lib/workspace-service-error.ts";

function causedBy(code: string, secretMessage = "database connection failed") {
  const cause = Object.assign(new Error(secretMessage), { code });
  return new Error("workspace lookup failed", { cause });
}

test("resolves wrapped DNS failures without echoing connection details", () => {
  const error = causedBy("ENOTFOUND", "postgres://login:do-not-show@db.example.invalid/postgres");
  const result = workspaceServiceError(error);
  assert.equal(result.title, "Workspace database connection failed");
  assert.match(result.detail, /cannot resolve the PostgreSQL host/);
  assert.doesNotMatch(result.detail, /do-not-show|db\.example\.invalid|postgres:\/\//);
});

test("gives separate instructions for credential rejection and missing roles", () => {
  assert.match(workspaceServiceError(causedBy("28P01")).detail, /restricted noitra_web_login account/);
  assert.match(workspaceServiceError(causedBy("28000")).detail, /username and password/);
  assert.match(workspaceServiceError(causedBy("42704")).title, /role is missing/);
});

test("distinguishes grants, schema, and database-name failures", () => {
  assert.match(workspaceServiceError(causedBy("42501")).title, /permission is missing/);
  for (const code of ["42P01", "42883"]) {
    const result = workspaceServiceError(causedBy(code));
    assert.match(result.detail, /Compare the database migration ledger/);
    assert.match(result.detail, /do not replay migrations blindly/);
  }
  assert.match(workspaceServiceError(causedBy("3D000")).title, /database was not found/);
});

test("explains network, TLS, and exhausted-connection failures", () => {
  assert.match(workspaceServiceError(causedBy("ECONNRESET")).title, /connection was interrupted/);
  assert.match(workspaceServiceError(causedBy("SELF_SIGNED_CERT_IN_CHAIN")).detail, /NOITRA_DB_SSL_CA_FILE/);
  assert.match(workspaceServiceError(causedBy("ENOENT")).title, /certificate file is missing/);
  assert.match(workspaceServiceError(causedBy("53300")).title, /connection limit/);
});

test("unknown and cyclic causes fail safely without leaking raw messages", () => {
  const unknown = new Error("postgres://login:secret@host/db?sslmode=disable");
  const unknownResult = workspaceServiceError(unknown);
  assert.match(unknownResult.title, /temporarily unavailable/);
  assert.doesNotMatch(unknownResult.detail, /secret|sslmode|postgres:\/\//);

  const cyclic = new Error("outer error") as Error & { cause?: unknown; code?: string };
  cyclic.code = "UNRECOGNIZED_PRIVATE_CODE";
  cyclic.cause = cyclic;
  assert.match(workspaceServiceError(cyclic).title, /temporarily unavailable/);
});
