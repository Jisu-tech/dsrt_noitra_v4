import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Readable } from "node:stream";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createLabHttpServer, type LabIdentityAuthenticator, type LabMachineIdentityAuthenticator } from "../src/http.js";
import type { LabStore } from "../src/store.js";

const studyId = "d914ea33-9a61-46a1-8f41-16554ea3122c";
const requestId = "cb841471-5037-405d-8d45-715405f04d37";
const tenantId = "a80bbfe3-fdc5-4c5d-a533-968a44de2782";
const packetId = "6bbabf42-0892-4f5d-8b49-42b9e10f7412";

describe("N4-13 HTTP safety boundary", () => {
  let server: Server;
  let calls: { claim: number; finish: number; ready: number; grade: number };
  let machineResult: Awaited<ReturnType<LabMachineIdentityAuthenticator["authenticateMachine"]>>;
  let gradeActor: unknown;

  before(async () => {
    calls = { claim: 0, finish: 0, ready: 0, grade: 0 };
    gradeActor = undefined;
    machineResult = { kind: "authenticated", principal: {
      stage: "generation", deploymentIdentity: "generation-v1", tenantId,
      authUserId: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751",
    } };
    const store = {
      checkReady: async () => { calls.ready += 1; return true; },
      claimNextGenerationTrial: async () => { calls.claim += 1; return null; },
      finishGenerationTrial: async () => { calls.finish += 1; },
      submitGrade: async (input: { actor: unknown }) => { calls.grade += 1; gradeActor = input.actor; return { created: true, digest: "d".repeat(64) }; },
    } as unknown as LabStore;
    const authenticator: LabIdentityAuthenticator = { authenticate: async (_request: IncomingMessage) => ({ kind: "authenticated", principal: {
      principalId: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751", tenantId, duty: "domain_reviewer",
    } }) };
    const machineAuthenticator: LabMachineIdentityAuthenticator = { authenticateMachine: async () => machineResult };
    server = createLabHttpServer({ store, authenticator, machineAuthenticator });
  });

  it("reports database readiness without caching the health response", async () => {
    const response = await request(server, "GET", "/lab/v1/health");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((JSON.parse(response.body) as { status: string }).status, "ready");
    assert.equal(calls.ready, 1);
  });

  it("rejects unauthenticated machine access before touching trial state", async () => {
    machineResult = { kind: "unauthenticated" };
    const response = await request(server, "POST", `/lab/v1/studies/${studyId}/trials/claim`,
      JSON.stringify({ requestId, leaseSeconds: 30 }));
    assert.equal(response.status, 401);
    assert.equal(calls.claim, 0);
  });

  it("allows only the generation deployment to reach the trial claim handler", async () => {
    machineResult = { kind: "authenticated", principal: {
      stage: "judging", deploymentIdentity: "judging-v1", tenantId: "a80bbfe3-fdc5-4c5d-a533-968a44de2782",
      authUserId: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751",
    } };
    const response = await request(server, "POST", `/lab/v1/studies/${studyId}/trials/claim`,
      JSON.stringify({ requestId, leaseSeconds: 30 }));
    assert.equal(response.status, 403);
    assert.equal(calls.claim, 0);
  });

  it("enforces the lease bound before allocating a trial", async () => {
    machineResult = { kind: "authenticated", principal: {
      stage: "generation", deploymentIdentity: "generation-v1", tenantId: "a80bbfe3-fdc5-4c5d-a533-968a44de2782",
      authUserId: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751",
    } };
    const response = await request(server, "POST", `/lab/v1/studies/${studyId}/trials/claim`,
      JSON.stringify({ requestId, leaseSeconds: 3601 }));
    assert.equal(response.status, 400);
    assert.equal(calls.claim, 0);
  });

  it("rejects a malformed finish fence before recording an outcome", async () => {
    const attemptId = "b609bc63-12e8-43f1-b453-76f979d8a4ea";
    const response = await request(server, "POST", `/lab/v1/studies/${studyId}/trials/${attemptId}/finish`,
      JSON.stringify({ fence: "0", result: { kind: "succeeded", digest: "a".repeat(64) } }));
    assert.equal(response.status, 400);
    assert.equal(calls.finish, 0);
  });

  it("checks the packet ID in the signed grade against the URL before authorization", async () => {
    machineResult = { kind: "authenticated", principal: {
      stage: "judging", deploymentIdentity: "judging-v1", tenantId,
      authUserId: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751",
    } };
    const response = await request(server, "POST", `/lab/v1/packets/${packetId}/grades`, JSON.stringify(gradeEnvelope(studyId)));
    assert.equal(response.status, 400);
    assert.equal(calls.grade, 0);
  });

  it("routes a class C proxy grade only through the authenticated judging identity", async () => {
    machineResult = { kind: "authenticated", principal: {
      stage: "judging", deploymentIdentity: "judging-v1", tenantId,
      authUserId: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751",
    } };
    const response = await request(server, "POST", `/lab/v1/packets/${packetId}/grades`, JSON.stringify(gradeEnvelope(packetId)));
    assert.equal(response.status, 201);
    assert.equal(calls.grade, 1);
    assert.deepEqual(gradeActor, { kind: "machine", principal: machineResult.kind === "authenticated" ? machineResult.principal : null });
  });
});

function gradeEnvelope(gradePacketId: string) {
  return {
    schema: "urn:noitra:n4-13:grade:v1", tenantId, purpose: "independent_grade", rightsEpoch: "1",
    packetDigest: "a".repeat(64),
    grade: { packetId: gradePacketId, rubricDigest: "b".repeat(64), issuer: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751",
      revision: 1, method: "C", q: null, score: 0.8, critical: null, criteria: [], reason: "Model proxy estimate." },
    signature: { algorithm: "Ed25519", keyId: "judging-key", value: Buffer.alloc(64).toString("base64url") },
  };
}

function request(server: Server, method: string, url: string, body?: string): Promise<{
  status: number; headers: Map<string, string>; body: string;
}> {
  return new Promise((resolve) => {
    const requestStream = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
    Object.assign(requestStream, { method, url, headers: body === undefined ? {} : { "content-type": "application/json" } });
    const headers = new Map<string, string>();
    const response = {
      statusCode: 200,
      headersSent: false,
      writeHead(status: number, values: Record<string, string>) {
        this.statusCode = status;
        this.headersSent = true;
        for (const [name, value] of Object.entries(values)) headers.set(name.toLowerCase(), value);
        return this;
      },
      end(value?: string | Uint8Array) { resolve({ status: this.statusCode, headers, body: value?.toString() ?? "" }); },
    };
    server.emit("request", requestStream as IncomingMessage, response as unknown as ServerResponse);
  });
}
