import type { Pool } from "pg";
import { z } from "zod";
import {
  claimExecutionNodeRouteJobV1,
  readExecutionNodeRouteJobV1,
  recoverExpiredExecutionNodeRouteJobsV1,
} from "./execution-node-queue.js";
import type { ExecutionNodeQueueQueryV1 } from "./execution-node-queue.js";
import { startExecutionNodeRouteLeaseHeartbeatV1 } from "./execution-node-route-lease.js";

const AuthorizationReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  routeJobId: z.uuid(),
  authorizationDigest: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.literal("authorized"),
  replayed: z.boolean(),
});

/** Persist one dependent-node authorization from immutable route and artifact evidence. */
export async function processOneExecutionNodeRouteV1(input: {
  pool: Pool;
  workerId: string;
  leaseSeconds: number;
}): Promise<boolean> {
  const query: ExecutionNodeQueueQueryV1 = async (sql, values) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ job?: unknown; inputs?: unknown; lease?: unknown; recovered?: unknown }> };
  };

  await recoverExpiredExecutionNodeRouteJobsV1({ query, batchSize: 20 });
  const claim = await claimExecutionNodeRouteJobV1({
    query,
    workerId: input.workerId,
    leaseSeconds: input.leaseSeconds,
  });
  if (!claim) return false;

  const heartbeat = startExecutionNodeRouteLeaseHeartbeatV1({
    pool: input.pool,
    workerId: input.workerId,
    claim,
    leaseSeconds: input.leaseSeconds,
  });
  try {
    const source = await readExecutionNodeRouteJobV1({ query, workerId: input.workerId, claim });
    heartbeat.assertCurrent();
    const result = await input.pool.query<{ receipt: unknown }>(
      "select private.authorize_execution_node_route_job_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as receipt",
      [input.workerId, claim.workspaceId, claim.routeJobId, claim.leaseFence],
    );
    heartbeat.assertCurrent();
    const receipt = AuthorizationReceiptV1.safeParse(result.rows[0]?.receipt);
    if (!receipt.success || receipt.data.routeJobId !== claim.routeJobId) {
      throw new Error("EXECUTION_NODE_ROUTE_AUTHORIZATION_RECEIPT_INVALID");
    }
    console.info(JSON.stringify({
      level: "info",
      event: "execution_node_route_authorized",
      routeJobId: claim.routeJobId,
      executionJobId: claim.executionJobId,
      nodeId: claim.nodeId,
      authorizationDigest: receipt.data.authorizationDigest,
      replayed: receipt.data.replayed,
      predecessorArtifactCount: source.predecessorArtifacts.length,
    }));
    return true;
  } catch (error) {
    const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.message)
      ? error.message : "EXECUTION_NODE_ROUTE_AUTHORIZATION_FAILED";
    console.error(JSON.stringify({
      level: "error",
      event: "execution_node_route_authorization_attempt_failed",
      routeJobId: claim.routeJobId,
      executionJobId: claim.executionJobId,
      nodeId: claim.nodeId,
      attempt: claim.attempt,
      reasonCode,
    }));
    // Leaving the fenced claim to expire lets the SQL recovery policy decide
    // whether to retry or terminalize it; the worker never clears a live lease.
    return true;
  } finally {
    await heartbeat.stop();
  }
}
