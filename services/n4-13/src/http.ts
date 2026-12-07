import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { EvaluationLabAssignmentImportV1, EvaluationLabGradeEnvelopeV1, EvaluationLabRegistrationV1, UuidV1 } from "@noitra/contracts/v1";
import { LabStore, type LabControlAction, type LabMachinePrincipal, type LabPrincipal } from "./store.js";

const MAX_BODY_BYTES = 1_048_576;
const ApprovalRequest = z.strictObject({ action: z.enum(["seal_benchmark", "unblind", "publish_report"]) });
const EventRequest = z.strictObject({ event: z.unknown() });
const RegistrationRequest = z.strictObject({ registration: EvaluationLabRegistrationV1 });
const ClaimRequest = z.strictObject({ requestId: UuidV1, leaseSeconds: z.number().int().min(10).max(3600) });
const FinishRequest = z.strictObject({
  fence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  result: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("succeeded"), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
    z.strictObject({ kind: z.literal("failed"), code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/) }),
  ]),
});

/** The deployment must supply a verifier backed by its trusted OIDC/JWKS authority. */
export interface LabIdentityAuthenticator {
  authenticate(request: IncomingMessage): Promise<
    | { kind: "authenticated"; principal: LabPrincipal }
    | { kind: "unauthenticated" }
    | { kind: "unavailable" }
  >;
}

export type LabMachineAuthenticationResult =
  | { kind: "authenticated"; principal: LabMachinePrincipal }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" };

export interface LabMachineIdentityAuthenticator {
  authenticateMachine(request: IncomingMessage): Promise<LabMachineAuthenticationResult>;
}

export function createLabHttpServer(input: {
  store: LabStore;
  authenticator: LabIdentityAuthenticator;
  machineAuthenticator: LabMachineIdentityAuthenticator;
  onInternalError?: (requestId: string, errorKind: "Error" | "AggregateError" | "TypeError" | "RangeError") => void;
}): Server {
  return createServer((request, response) => {
    const requestId = randomUUID();
    void handleRequest(request, response, requestId, input).catch((error: unknown) => {
      const failure = mapFailure(error);
      if (failure.status >= 500) input.onInternalError?.(requestId, safeErrorKind(error));
      sendJson(response, failure.status, { error: { code: failure.code, requestId } });
    });
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  requestId: string,
  input: { store: LabStore; authenticator: LabIdentityAuthenticator; machineAuthenticator: LabMachineIdentityAuthenticator; onInternalError?: (requestId: string, errorKind: "Error" | "AggregateError" | "TypeError" | "RangeError") => void },
): Promise<void> {
  if (request.method === "GET" && request.url === "/lab/v1/health") {
    request.resume();
    const ready = await input.store.checkReady();
    sendJson(response, ready ? 200 : 503, { status: ready ? "ready" : "unavailable", service: "n4-13", requestId });
    return;
  }
  if (!request.url || request.url.length > 2048) {
    request.resume();
    sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
    return;
  }

  const claimMatch = /^\/lab\/v1\/studies\/([^/]+)\/trials\/claim$/u.exec(request.url);
  const finishMatch = /^\/lab\/v1\/studies\/([^/]+)\/trials\/([^/]+)\/finish$/u.exec(request.url);
  const gradeMatch = /^\/lab\/v1\/packets\/([^/]+)\/grades$/u.exec(request.url);
  if (request.method === "POST" && gradeMatch) {
    const packetId = UuidV1.safeParse(gradeMatch[1]);
    if (!packetId.success) {
      request.resume();
      sendJson(response, 400, { error: { code: "GRADE_INVALID", requestId } });
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendJson(response, body.reason === "too_large" ? 413 : body.reason === "unsupported_media" ? 415 : 400,
        { error: { code: body.reason === "too_large" ? "BODY_TOO_LARGE" : body.reason === "unsupported_media" ? "UNSUPPORTED_MEDIA_TYPE" : "INVALID_REQUEST", requestId } });
      return;
    }
    const parsedGrade = EvaluationLabGradeEnvelopeV1.safeParse(body.value);
    if (!parsedGrade.success || parsedGrade.data.grade.packetId !== packetId.data) {
      sendJson(response, 400, { error: { code: "GRADE_INVALID", requestId } });
      return;
    }
    if (parsedGrade.data.grade.method === "B") {
      const authentication = await input.authenticator.authenticate(request);
      if (authentication.kind === "unavailable") {
        sendJson(response, 503, { error: { code: "AUTHORITY_UNAVAILABLE", requestId } });
        return;
      }
      if (authentication.kind === "unauthenticated") {
        sendJson(response, 401, { error: { code: "AUTH_REQUIRED", requestId } });
        return;
      }
      const result = await input.store.submitGrade({ envelope: parsedGrade.data,
        actor: { kind: "human", principal: authentication.principal } });
      sendJson(response, result.created ? 201 : 200, { schemaVersion: 1, ...result, requestId });
      return;
    }
    const machineAuthentication = await input.machineAuthenticator.authenticateMachine(request);
    if (machineAuthentication.kind === "unavailable") {
      sendJson(response, 503, { error: { code: "AUTHORITY_UNAVAILABLE", requestId } });
      return;
    }
    if (machineAuthentication.kind === "unauthenticated") {
      sendJson(response, 401, { error: { code: "AUTH_REQUIRED", requestId } });
      return;
    }
    const expectedStage = parsedGrade.data.grade.method === "A" ? "validation" : "judging";
    if (machineAuthentication.principal.stage !== expectedStage) {
      sendJson(response, 403, { error: { code: "FORBIDDEN", requestId } });
      return;
    }
    const result = await input.store.submitGrade({ envelope: parsedGrade.data,
      actor: { kind: "machine", principal: machineAuthentication.principal } });
    sendJson(response, result.created ? 201 : 200, { schemaVersion: 1, ...result, requestId });
    return;
  }
  if (request.method === "POST" && (claimMatch || finishMatch)) {
    const machineAuthentication = await input.machineAuthenticator.authenticateMachine(request);
    if (machineAuthentication.kind === "unavailable") {
      request.resume();
      sendJson(response, 503, { error: { code: "AUTHORITY_UNAVAILABLE", requestId } });
      return;
    }
    if (machineAuthentication.kind === "unauthenticated") {
      request.resume();
      sendJson(response, 401, { error: { code: "AUTH_REQUIRED", requestId } });
      return;
    }
    const worker = machineAuthentication.principal;
    if (worker.stage !== "generation") {
      request.resume();
      sendJson(response, 403, { error: { code: "FORBIDDEN", requestId } });
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendJson(response, body.reason === "too_large" ? 413 : body.reason === "unsupported_media" ? 415 : 400,
        { error: { code: body.reason === "too_large" ? "BODY_TOO_LARGE" : body.reason === "unsupported_media" ? "UNSUPPORTED_MEDIA_TYPE" : "INVALID_REQUEST", requestId } });
      return;
    }
    const studyId = UuidV1.safeParse(claimMatch?.[1] ?? finishMatch?.[1]);
    if (!studyId.success) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    if (claimMatch) {
      const parsed = ClaimRequest.safeParse(body.value);
      if (!parsed.success) {
        sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
        return;
      }
      const claim = await input.store.claimNextGenerationTrial({
        studyId: studyId.data, requestId: parsed.data.requestId, worker, leaseSeconds: parsed.data.leaseSeconds,
      });
      sendJson(response, 200, { schemaVersion: 1, claim, requestId });
      return;
    }
    const attemptId = UuidV1.safeParse(finishMatch?.[2]);
    const parsed = FinishRequest.safeParse(body.value);
    if (!attemptId.success || !parsed.success) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    await input.store.finishGenerationTrial({
      studyId: studyId.data, attemptId: attemptId.data, fence: parsed.data.fence,
      worker, result: parsed.data.result,
    });
    sendJson(response, 200, { schemaVersion: 1, outcomeRecorded: true, requestId });
    return;
  }

  const authentication = await input.authenticator.authenticate(request);
  if (authentication.kind === "unavailable") {
    request.resume();
    sendJson(response, 503, { error: { code: "AUTHORITY_UNAVAILABLE", requestId } });
    return;
  }
  if (authentication.kind === "unauthenticated") {
    request.resume();
    sendJson(response, 401, { error: { code: "AUTH_REQUIRED", requestId } });
    return;
  }
  const principal = authentication.principal;
  const requestUrl = new URL(request.url, "http://n4-13.local");
  const studyReadMatch = /^\/lab\/v1\/studies\/([^/]+)$/u.exec(requestUrl.pathname);
  const eventsReadMatch = /^\/lab\/v1\/studies\/([^/]+)\/events$/u.exec(requestUrl.pathname);
  if (request.method === "GET" && studyReadMatch) {
    request.resume();
    const studyId = UuidV1.safeParse(studyReadMatch[1]);
    if (!studyId.success || [...requestUrl.searchParams.keys()].length > 0) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    const study = await input.store.readStudy(studyId.data, principal);
    sendJson(response, 200, { schemaVersion: 1, study, requestId });
    return;
  }
  if (request.method === "GET" && eventsReadMatch) {
    request.resume();
    const studyId = UuidV1.safeParse(eventsReadMatch[1]);
    const allowed = new Set(["afterSequence", "limit"]);
    const keys = [...requestUrl.searchParams.keys()];
    const afterValues = requestUrl.searchParams.getAll("afterSequence");
    const limitValues = requestUrl.searchParams.getAll("limit");
    const limitText = limitValues[0] ?? "50";
    if (!studyId.success || keys.some((key) => !allowed.has(key)) || afterValues.length > 1 || limitValues.length > 1
      || !/^(?:-1|0|[1-9][0-9]{0,18})$/u.test(afterValues[0] ?? "-1")
      || !/^(?:[1-9][0-9]{0,2})$/u.test(limitText) || Number(limitText) > 100) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    const page = await input.store.readStudyEvents({ studyId: studyId.data,
      afterSequence: afterValues[0] ?? "-1", limit: Number(limitText), actor: principal });
    sendJson(response, 200, { schemaVersion: 1, ...page, requestId });
    return;
  }
  if (request.method !== "POST") {
    request.resume();
    sendJson(response, 404, { error: { code: "NOT_FOUND", requestId } });
    return;
  }
  const body = await readJsonBody(request);
  if (!body.ok) {
    sendJson(response, body.reason === "too_large" ? 413 : body.reason === "unsupported_media" ? 415 : 400,
      { error: { code: body.reason === "too_large" ? "BODY_TOO_LARGE" : body.reason === "unsupported_media" ? "UNSUPPORTED_MEDIA_TYPE" : "INVALID_REQUEST", requestId } });
    return;
  }

  if (request.method === "POST" && request.url === "/lab/v1/registrations") {
    const parsed = RegistrationRequest.safeParse(body.value);
    if (!parsed.success) {
      sendJson(response, 400, { error: { code: "REGISTRATION_INVALID", requestId } });
      return;
    }
    const result = await input.store.registerStudy(parsed.data.registration, principal);
    sendJson(response, result.created ? 201 : 200, { schemaVersion: 1, ...result, requestId });
    return;
  }

  const assignmentMatch = /^\/lab\/v1\/studies\/([^/]+)\/assignments$/u.exec(request.url);
  if (request.method === "POST" && assignmentMatch) {
    const studyId = UuidV1.safeParse(assignmentMatch[1]);
    const parsed = EvaluationLabAssignmentImportV1.safeParse(body.value);
    if (!studyId.success || !parsed.success) {
      sendJson(response, 400, { error: { code: "ASSIGNMENT_IMPORT_INVALID", requestId } });
      return;
    }
    const result = await input.store.importAssignments(studyId.data, parsed.data, principal);
    sendJson(response, result.created ? 201 : 200, { schemaVersion: 1, ...result, requestId });
    return;
  }

  const approvalMatch = /^\/lab\/v1\/studies\/([^/]+)\/approvals$/u.exec(request.url);
  if (request.method === "POST" && approvalMatch) {
    const studyId = UuidV1.safeParse(approvalMatch[1]);
    const parsed = ApprovalRequest.safeParse(body.value);
    if (!studyId.success || !parsed.success) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    const result = await input.store.approveControl({
      studyId: studyId.data, action: parsed.data.action as LabControlAction, actor: principal,
    });
    sendJson(response, result.created ? 201 : 200, { schemaVersion: 1, ...result, requestId });
    return;
  }

  const eventMatch = /^\/lab\/v1\/studies\/([^/]+)\/events$/u.exec(request.url);
  if (request.method === "POST" && eventMatch) {
    const studyId = UuidV1.safeParse(eventMatch[1]);
    const parsed = EventRequest.safeParse(body.value);
    if (!studyId.success || !parsed.success) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    const event = parsed.data.event as Record<string, unknown> | null;
    if (typeof event !== "object" || event === null || event.studyId !== studyId.data) {
      sendJson(response, 400, { error: { code: "INVALID_REQUEST", requestId } });
      return;
    }
    const result = await input.store.appendEvent(event, principal);
    sendJson(response, result.created ? 201 : 200, { schemaVersion: 1, ...result, requestId });
    return;
  }

  sendJson(response, 404, { error: { code: "NOT_FOUND", requestId } });
}

async function readJsonBody(request: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; reason: "invalid" | "too_large" | "unsupported_media" }> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    request.resume();
    return { ok: false, reason: "unsupported_media" };
  }
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    request.resume();
    return { ok: false, reason: "too_large" };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; }
    else if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) return { ok: false, reason: "too_large" };
  try { return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }; }
  catch { return { ok: false, reason: "invalid" }; }
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  if (response.headersSent) return;
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-request-id": (value as { requestId?: string; error?: { requestId?: string } }).requestId
      ?? (value as { error?: { requestId?: string } }).error?.requestId ?? "",
  });
  response.end(body);
}

function mapFailure(error: unknown): { status: number; code: string } {
  const code = error instanceof Error ? error.message : "";
  if (["N4_13_DUTY_FORBIDDEN", "N4_13_PRINCIPAL_INACTIVE", "N4_13_PRINCIPAL_NOT_IN_STUDY",
    "N4_13_PRINCIPAL_ROSTER_MISMATCH", "N4_13_DEPLOYMENT_IDENTITY_MISMATCH", "N4_13_TENANT_MISMATCH",
    "N4_13_CONTROL_APPROVER_FORBIDDEN", "N4_13_CONTROL_APPROVAL_REQUIRED", "N4_13_EVENT_DUTY_FORBIDDEN",
    "N4_13_WORKER_DEPLOYMENT_FORBIDDEN", "N4_13_GRADE_ISSUER_FORBIDDEN", "N4_13_GRADE_REVIEWER_CONFLICTED",
    "N4_13_GRADE_REVIEWER_NOT_ASSIGNED", "N4_13_GRADE_SIGNATURE_FORBIDDEN"].includes(code)) {
    return { status: 403, code: "FORBIDDEN" };
  }
  if (["N4_13_STUDY_NOT_FOUND", "N4_13_GRADE_PACKET_NOT_FOUND", "N4_13_GRADE_SIGNING_KEY_NOT_FOUND"].includes(code)) {
    return { status: 404, code: "NOT_FOUND" };
  }
  if (["N4_13_REGISTRATION_CONFLICT", "N4_13_IDEMPOTENCY_CONFLICT", "N4_13_EVENT_CHAIN_CONFLICT",
    "N4_13_STUDY_STATE_CONFLICT", "N4_13_TWO_PERSON_CONTROL_INCOMPLETE", "N4_13_CONTROL_APPROVAL_CONFLICT",
    "N4_13_REGISTRATION_DIGEST_MISMATCH", "N4_13_ASSIGNMENT_REGISTRATION_MISMATCH",
    "N4_13_ASSIGNMENT_IMPORT_CONFLICT", "N4_13_STUDY_STATE_CONFLICT", "N4_13_ASSIGNMENT_ROSTER_NOT_READY",
    "N4_13_TRIAL_GRID_INCOMPLETE", "N4_13_TRIAL_LEASE_FENCED", "N4_13_GRADE_REVISION_CONFLICT",
    "N4_13_GRADE_RIGHTS_EPOCH_STALE"].includes(code)) return { status: 409, code: "CONFLICT" };
  if (code === "N4_13_GRADE_AUTHORITY_NOT_READY") return { status: 503, code: "AUTHORITY_UNAVAILABLE" };
  if (code === "N4_13_GRADE_EVIDENCE_UNAUTHORIZED") return { status: 422, code: "GRADE_EVIDENCE_INVALID" };
  if (["N4_13_REGISTRATION_INVALID", "N4_13_EVENT_INVALID", "N4_13_EVENT_PAGE_INVALID", "N4_13_ACTOR_MISMATCH",
    "N4_13_REGISTRATION_EVENT_INVALID", "N4_13_ASSIGNMENT_IMPORT_INVALID", "N4_13_WORKER_CLAIM_INVALID",
    "N4_13_WORKER_RESULT_INVALID", "N4_13_GRADE_INVALID"].includes(code)) return { status: 400, code: "INVALID_REQUEST" };
  return { status: 500, code: "LAB_INTERNAL_ERROR" };
}

function safeErrorKind(error: unknown): "Error" | "AggregateError" | "TypeError" | "RangeError" {
  if (error instanceof AggregateError) return "AggregateError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  return "Error";
}
