import assert from "node:assert/strict";
import test from "node:test";
import { assertDatabaseRoleLogin } from "@noitra/persistence";

const projectRef = "moikmkmowvizespxikas";
const url = (login: string) => `postgresql://${encodeURIComponent(login)}:placeholder@pooler.example.test:5432/postgres`;

test("verifier accepts only its dedicated project-scoped database login", () => {
  assert.doesNotThrow(() => assertDatabaseRoleLogin("verifier", url(`noitra_verifier_login.${projectRef}`), projectRef));
  assert.throws(() => assertDatabaseRoleLogin("verifier", url(`noitra_worker_login.${projectRef}`), projectRef),
    { message: "DATABASE_ROLE_INVALID" });
  assert.throws(() => assertDatabaseRoleLogin("verifier", url("noitra_verifier_login.otherprojectref00000"), projectRef),
    { message: "DATABASE_ROLE_INVALID" });
});

test("role login check rejects malformed connection URLs without echoing them", () => {
  assert.throws(() => assertDatabaseRoleLogin("verifier", "not-a-database-url", projectRef),
    { message: "DATABASE_URL_INVALID" });
});
