import { ExecutionSendPermitV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const InputV1 = z.strictObject({
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  executionJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  permitId: z.uuid(),
  attemptId: z.uuid(),
  requestProofDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

const ReceiptV1 = z.discriminatedUnion("outcome", [
  z.strictObject({ schemaVersion: z.literal(1), outcome: z.literal("denied") }),
  z.strictObject({
    schemaVersion: z.literal(1),
    outcome: z.literal("consumed"),
    consumedAtUtc: z.iso.datetime(),
  }),
]);

const IssueInputV1 = z.strictObject({
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  executionJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  attemptId: z.uuid(),
  requestProofDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

const IssueReceiptV1 = z.discriminatedUnion("outcome", [
  z.strictObject({ schemaVersion: z.literal(1), outcome: z.literal("denied") }),
  z.strictObject({
    schemaVersion: z.literal(1),
    outcome: z.literal("issued"),
    permit: ExecutionSendPermitV1,
  }),
]);

export type ExecutionSendPermitConsumeQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ receipt?: unknown }> }>;

export type ExecutionSendPermitIssueQueryV1 = ExecutionSendPermitConsumeQueryV1;

/** Issues exactly one permit in PostgreSQL; never retries an ambiguous receipt. */
export async function issueExecutionSendPermitV1(input: {
  query: ExecutionSendPermitIssueQueryV1;
  request: unknown;
}): Promise<{ outcome: "issued"; permit: z.infer<typeof ExecutionSendPermitV1> } | { outcome: "denied" }> {
  const parsed = IssueInputV1.safeParse(input.request);
  if (!parsed.success) return { outcome: "denied" };
  const request = parsed.data;
  const result = await input.query(
    "select private.issue_execution_send_permit_with_endpoint($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text) as receipt",
    [request.workerId, request.workspaceId, request.executionJobId, request.leaseFence,
      request.attemptId, request.requestProofDigest],
  );
  const receipt = IssueReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success) throw new Error("EXECUTION_SEND_PERMIT_ISSUE_RECEIPT_INVALID");
  if (receipt.data.outcome === "denied") return { outcome: "denied" };
  const permit = receipt.data.permit;
  if (permit.workerId !== request.workerId || permit.workspaceId !== request.workspaceId
    || permit.attemptId !== request.attemptId || permit.requestProofDigest !== request.requestProofDigest
    || permit.leaseFence !== request.leaseFence) {
    throw new Error("EXECUTION_SEND_PERMIT_ISSUE_SCOPE_MISMATCH");
  }
  return { outcome: "issued", permit };
}

/** Bind permit issuance to one prepared attempt and its current queue lease. */
export function createExecutionSendPermitIssuerV1(input: {
  query: ExecutionSendPermitIssueQueryV1;
  workerId: string;
  workspaceId: string;
  executionJobId: string;
  leaseFence: string;
  attemptId: string;
}) {
  const context = z.strictObject({
    workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), attemptId: z.uuid(),
  }).safeParse(input);
  if (!context.success) throw new Error("EXECUTION_SEND_PERMIT_ISSUE_CONTEXT_INVALID");
  return async (request: { workerId: string; leaseFence: string; requestProofDigest: string; signal: AbortSignal }) => {
    if (!(request.signal instanceof AbortSignal) || request.signal.aborted
      || request.workerId !== context.data.workerId || request.leaseFence !== context.data.leaseFence) {
      return { outcome: "denied" as const };
    }
    // Do not retry if cancellation or transport loss makes the acknowledgement uncertain.
    const receipt = await issueExecutionSendPermitV1({ query: input.query, request: {
      workerId: context.data.workerId,
      workspaceId: context.data.workspaceId,
      executionJobId: context.data.executionJobId,
      leaseFence: context.data.leaseFence,
      attemptId: context.data.attemptId,
      requestProofDigest: request.requestProofDigest,
    } });
    if (request.signal.aborted) return { outcome: "denied" as const };
    return receipt;
  };
}

/** Calls the worker-only atomic DB command. A malformed or missing receipt fails closed. */
export async function consumeExecutionSendPermitV1(input: {
  query: ExecutionSendPermitConsumeQueryV1;
  request: unknown;
}): Promise<{ outcome: "consumed"; consumedAtUtc: string } | { outcome: "denied" }> {
  const parsed = InputV1.safeParse(input.request);
  if (!parsed.success) return { outcome: "denied" };
  const request = parsed.data;
  const result = await input.query(
    "select private.consume_execution_send_permit($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::uuid,$7::text) as receipt",
    [request.workerId, request.workspaceId, request.executionJobId, request.leaseFence,
      request.permitId, request.attemptId, request.requestProofDigest],
  );
  const receipt = ReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success) throw new Error("EXECUTION_SEND_PERMIT_RECEIPT_INVALID");
  if (receipt.data.outcome === "denied") return { outcome: "denied" };
  return { outcome: "consumed", consumedAtUtc: receipt.data.consumedAtUtc };
}

/** Binds the DB consumer to one claimed queue lease before handing it to a provider adapter. */
export function createExecutionSendPermitConsumerV1(input: {
  query: ExecutionSendPermitConsumeQueryV1;
  workerId: string;
  workspaceId: string;
  executionJobId: string;
  leaseFence: string;
  attemptId: string;
}) {
  const context = z.strictObject({
    workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), attemptId: z.uuid(),
  }).safeParse(input);
  if (!context.success) throw new Error("EXECUTION_SEND_PERMIT_CONTEXT_INVALID");
  return async (request: {
    permitId: string;
    workerId: string;
    leaseFence: string;
    requestProofDigest: string;
    signal: AbortSignal;
  }): Promise<{ outcome: "consumed"; consumedAtUtc: string } | { outcome: "denied" }> => {
    if (!(request.signal instanceof AbortSignal) || request.signal.aborted
      || request.workerId !== context.data.workerId || request.leaseFence !== context.data.leaseFence) {
      return { outcome: "denied" };
    }
    const result = await consumeExecutionSendPermitV1({
      query: input.query,
      request: {
        workerId: context.data.workerId,
        workspaceId: context.data.workspaceId,
        executionJobId: context.data.executionJobId,
        leaseFence: context.data.leaseFence,
        permitId: request.permitId,
        attemptId: context.data.attemptId,
        requestProofDigest: request.requestProofDigest,
      },
    });
    // A committed but unacknowledged permit is not a reason to send. The lease
    // remains consumed and requires reconciliation after the caller's timeout.
    if (request.signal.aborted) return { outcome: "denied" };
    return result;
  };
}
