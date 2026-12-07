import { randomUUID } from "node:crypto";
import { closeDatabases, database } from "@noitra/persistence";
import { FixtureJobClaimV1 } from "@noitra/contracts/v1";
import { workerRuntimeConfig } from "@noitra/runtime-config";
import { processOneAssessmentOrchestrationJob } from "./assessment-runner.js";
import { processOneContextOrchestrationJob } from "./context-runner.js";
import { processOnePlanningJob } from "./planning-runner.js";
import { processOneRoutingJobV2 } from "./routing-worker.js";
import { processOneExecutionNodeV2 } from "./execution-node-consumer-v2.js";
import { processOneExecutionNodeRouteV1 } from "./execution-node-route-consumer-v1.js";
import { reapExpiredExecutionCredentialLeasesV1 } from "./execution-credential-lease-reaper.js";
import { processOneProviderBillingImportJobV1 } from "./provider-billing-jobs.js";
import { enqueueDueRegistrySyncJobsV1, processOneRegistryScanJobV1 } from "./registry-scan-worker.js";
import { processOneEvaluationVerifierBootstrapJobV1 } from "./evaluation-verifier-bootstrap-queue.js";
import { processOneEvaluatedResultPublicationJobV1 } from "./evaluated-result-publication-queue.js";
import { startWorkerPresenceHeartbeatV1 } from "./worker-presence.js";
import { closeStorageBroker, deleteOneQueuedIntakeObject, processOneIntakeNormalizationJob,
  processOneIntakeScanJob, recoverOnePreparedUpload, startStorageBroker } from "./storage-broker.js";

const workerId = randomUUID();
const shutdownController = new AbortController();
const CREDENTIAL_LEASE_REAPER_INTERVAL_MS = 30_000;
let nextCredentialLeaseReapAt = 0;
let nextRegistryScheduleAt = 0;
let failurePhase = "worker_startup";
const workerPresenceLifecycle: { stop?: () => Promise<void> } = {};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function run(signal: AbortSignal): Promise<void> {
  failurePhase = "worker_config";
  const config = workerRuntimeConfig(process.env);
  if (config.NOITRA_EXECUTION_PROFILE === "disabled") {
    console.info(JSON.stringify({ level: "info", event: "worker_disabled", reason: "EXECUTION_PROFILE_DISABLED" }));
    return;
  }
  failurePhase = "worker_database_connect";
  const pool = database("worker");
  await pool.query("select 1");
  failurePhase = "storage_broker_start";
  const storageBrokerEnabled = (await startStorageBroker(pool)) !== null;
  if (config.NOITRA_MODEL_EXECUTION_PROFILE === "enabled" && !storageBrokerEnabled) {
    throw new Error("MODEL_EXECUTION_STORAGE_BROKER_UNAVAILABLE");
  }
  if (config.NOITRA_EVALUATION_PIPELINE_PROFILE === "enabled" && !storageBrokerEnabled) {
    throw new Error("EVALUATION_PIPELINE_STORAGE_BROKER_UNAVAILABLE");
  }
  failurePhase = "worker_presence_start";
  workerPresenceLifecycle.stop = await startWorkerPresenceHeartbeatV1({ pool, workerId });
  console.info(JSON.stringify({ level: "info", event: "worker_ready", workerId,
    executionProfile: config.NOITRA_EXECUTION_PROFILE,
    assessmentProfile: config.NOITRA_ASSESSMENT_PROFILE,
    planningProfile: config.NOITRA_PLANNING_PROFILE,
    routingProfile: config.NOITRA_ROUTING_PROFILE,
    evaluationPipelineProfile: config.NOITRA_EVALUATION_PIPELINE_PROFILE,
    billingImportProfile: config.NOITRA_BILLING_IMPORT_PROFILE,
    registryScanProfile: config.NOITRA_REGISTRY_SCAN_PROFILE,
    modelExecutionProfile: config.NOITRA_MODEL_EXECUTION_PROFILE }));
  failurePhase = "worker_loop";
  if (config.NOITRA_BILLING_IMPORT_PROFILE === "enabled" && (!storageBrokerEnabled || !config.providerBillingImportLimits)) {
    throw new Error("PROVIDER_BILLING_IMPORT_PREREQUISITES_UNAVAILABLE");
  }
  if (config.NOITRA_REGISTRY_SCAN_PROFILE === "enabled" && !storageBrokerEnabled) {
    throw new Error("REGISTRY_SCAN_STORAGE_BROKER_UNAVAILABLE");
  }
  while (!signal.aborted) {
    if (storageBrokerEnabled) {
      if (config.NOITRA_INTAKE_PROFILE === "enabled") {
        await processOneIntakeScanJob(pool, workerId, { host: config.NOITRA_CLAMD_HOST!, port: config.NOITRA_CLAMD_PORT! });
        if (signal.aborted) break;
        await processOneIntakeNormalizationJob(pool, workerId);
      }
      if (signal.aborted) break;
      await recoverOnePreparedUpload(pool, workerId);
      if (signal.aborted) break;
      await deleteOneQueuedIntakeObject(pool, workerId);
    }
    if (config.NOITRA_ASSESSMENT_PROFILE === "deterministic") {
      await processOneAssessmentOrchestrationJob(pool, workerId);
      if (signal.aborted) break;
      await processOneContextOrchestrationJob(pool, workerId);
    }
    if (signal.aborted) break;
    if (config.NOITRA_PLANNING_PROFILE === "deterministic" && config.planningDeploymentLimits) {
      await processOnePlanningJob(pool, workerId, config.planningDeploymentLimits);
    }
    if (signal.aborted) break;
    if (config.NOITRA_ROUTING_PROFILE === "enabled") await processOneRoutingJobV2(pool, workerId);
    if (signal.aborted) break;
    if (config.NOITRA_REGISTRY_SCAN_PROFILE === "enabled") {
      if (Date.now() >= nextRegistryScheduleAt) {
        nextRegistryScheduleAt = Date.now() + 60_000;
        try {
          const schedule = await enqueueDueRegistrySyncJobsV1(pool);
          if (schedule.enqueuedCount > 0) {
            console.info(JSON.stringify({ level: "info", event: "registry_scan_slots_enqueued",
              slotAtUtc: schedule.slotAtUtc, approvedScopeCount: schedule.approvedScopeCount,
              enqueuedCount: schedule.enqueuedCount }));
          }
        } catch (error) {
          const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.message)
            ? error.message : "REGISTRY_SCAN_SCHEDULER_UNAVAILABLE";
          console.warn(JSON.stringify({ level: "warn", event: "registry_scan_scheduler_unavailable", code }));
        }
      }
      const scanned = await processOneRegistryScanJobV1({ pool, workerId, signal });
      if (scanned) continue;
    }
    if (signal.aborted) break;
    if (config.NOITRA_MODEL_EXECUTION_PROFILE === "enabled" && Date.now() >= nextCredentialLeaseReapAt) {
      const expired = await reapExpiredExecutionCredentialLeasesV1(pool);
      nextCredentialLeaseReapAt = Date.now() + CREDENTIAL_LEASE_REAPER_INTERVAL_MS;
      if (expired > 0) console.info(JSON.stringify({ level: "info", event: "execution_credential_leases_expired", count: expired }));
    }
    if (signal.aborted) break;
    if (config.NOITRA_EVALUATION_PIPELINE_PROFILE === "enabled") {
      const verifierBootstrap = await processOneEvaluationVerifierBootstrapJobV1({ pool,
        leaseSeconds: config.NOITRA_EXECUTION_NODE_LEASE_SECONDS });
      if (verifierBootstrap.status !== "idle") {
        console.info(JSON.stringify({
          level: verifierBootstrap.status === "queued" || verifierBootstrap.status === "deferred" ? "info" : "warn",
          event: "evaluation_verifier_bootstrap_processed", status: verifierBootstrap.status,
          ...(verifierBootstrap.status === "queued"
            ? { jobId: verifierBootstrap.jobId, replayed: verifierBootstrap.replayed }
            : verifierBootstrap.status === "deferred"
              ? { jobId: verifierBootstrap.jobId, reasonCode: verifierBootstrap.reason,
                availableAtUtc: verifierBootstrap.availableAtUtc }
              : verifierBootstrap.status === "dead_letter"
                ? { jobId: verifierBootstrap.jobId, reasonCode: verifierBootstrap.reason }
              : { reasonCode: verifierBootstrap.reason }),
        }));
        continue;
      }
    }
    if (signal.aborted) break;
    if (config.NOITRA_EVALUATION_PIPELINE_PROFILE === "enabled") {
      const publication = await processOneEvaluatedResultPublicationJobV1({ pool,
        leaseSeconds: config.NOITRA_EXECUTION_NODE_LEASE_SECONDS });
      if (publication.status !== "idle") {
        console.info(JSON.stringify({
          level: publication.status === "withheld" || publication.status === "dead_letter"
            || publication.status === "unavailable" ? "warn" : "info",
          event: "evaluated_result_publication_processed", status: publication.status,
          ...(publication.status === "published" || publication.status === "withheld"
            || publication.status === "deferred" || publication.status === "dead_letter"
            ? { jobId: publication.jobId } : {}),
          ...(publication.status === "withheld" || publication.status === "deferred"
            || publication.status === "dead_letter" ? { reasonCode: publication.reasonCode } : {}),
          ...(publication.status === "unavailable" ? { reasonCode: publication.reason } : {}),
        }));
        if (publication.status === "unavailable") await sleep(1_000, signal);
        continue;
      }
    }
    if (signal.aborted) break;
    if (config.NOITRA_MODEL_EXECUTION_PROFILE === "enabled" && config.executionStreamLimits) {
      const routeAuthorization = await processOneExecutionNodeRouteV1({
        pool,
        workerId,
        leaseSeconds: config.NOITRA_EXECUTION_NODE_LEASE_SECONDS,
      });
      if (routeAuthorization) continue;
    }
    if (signal.aborted) break;
    if (config.NOITRA_MODEL_EXECUTION_PROFILE === "enabled" && config.executionStreamLimits) {
      const execution = await processOneExecutionNodeV2({
        pool,
        workerId,
        leaseSeconds: config.NOITRA_EXECUTION_NODE_LEASE_SECONDS,
        streamLimits: config.executionStreamLimits,
        signal,
      });
      if (execution) {
        console.info(JSON.stringify({ level: execution.status === "failed" || execution.status === "recovery_required" ? "warn" : "info",
          // Node processing status is not provider-billing settlement.
          event: "model_execution_node_processed", status: execution.status,
          executionJobId: execution.executionJobId, nodeId: execution.nodeId,
          ...(execution.reasonCode ? { reasonCode: execution.reasonCode } : {}) }));
        continue;
      }
    }
    if (config.NOITRA_BILLING_IMPORT_PROFILE === "enabled" && config.providerBillingImportLimits) {
      const billing = await processOneProviderBillingImportJobV1({ pool, workerId,
        leaseSeconds: config.NOITRA_EXECUTION_NODE_LEASE_SECONDS,
        limits: config.providerBillingImportLimits, signal });
      if (billing.status !== "idle") {
        console.info(JSON.stringify({ level: billing.status === "deferred" ? "warn" : "info",
          event: "provider_billing_import_job_settled", status: billing.status,
          importId: billing.importId, ...(billing.reasonCode ? { reasonCode: billing.reasonCode } : {}),
          ...(billing.errorType ? { errorType: billing.errorType } : {}) }));
        continue;
      }
    }
    if (signal.aborted) break;
    if (config.NOITRA_EXECUTION_PROFILE !== "fixture") { await sleep(1_000, signal); continue; }
    const claimed = await pool.query<{ job: unknown }>("select private.claim_fixture_job($1::uuid,$2::integer) as job", [workerId, 30]);
    const rawJob = claimed.rows[0]?.job;
    if (rawJob === null || rawJob === undefined) { await sleep(1_000, signal); continue; }
    const parsedJob = FixtureJobClaimV1.safeParse(rawJob);
    if (!parsedJob.success) throw new Error("FIXTURE_CLAIM_INVALID");
    const job = parsedJob.data;
    try {
      await pool.query("select private.complete_fixture_job($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::bigint)", [
        workerId, job.workspaceId, job.runId, job.laneId, job.fence,
      ]);
    } catch (error) {
      if (error instanceof Error && error.message === "LEASE_LOST") {
        console.info(JSON.stringify({ level: "info", event: "fixture_lease_lost", runId: job.runId, laneKind: job.kind }));
        continue;
      }
      throw error;
    }
    console.info(JSON.stringify({ level: "info", event: "fixture_lane_settled", runId: job.runId, laneKind: job.kind }));
  }
}

process.once("SIGINT", () => shutdownController.abort(new Error("WORKER_SHUTDOWN_REQUESTED")));
process.once("SIGTERM", () => shutdownController.abort(new Error("WORKER_SHUTDOWN_REQUESTED")));

try {
  await run(shutdownController.signal);
} catch (error) {
  const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name)
    ? error.name : "UnknownError";
  const databaseCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code : undefined;
  const platformCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && ["EADDRINUSE", "EACCES", "EPERM", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT"].includes(error.code)
    ? error.code : undefined;
  const causeCode = typeof error === "object" && error !== null && "cause" in error
    && typeof error.cause === "object" && error.cause !== null && "code" in error.cause
    && typeof error.cause.code === "string"
    && ["EADDRINUSE", "EACCES", "EPERM", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(error.cause.code)
    ? error.cause.code : undefined;
  const failureCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/.test(error.message)
    ? error.message : undefined;
  console.error(JSON.stringify({ level: "error", event: "worker_stopped", code: "WORKER_FAILURE",
    phase: failurePhase, errorType, ...(failureCode ? { failureCode } : {}), ...(databaseCode ? { databaseCode } : {}),
    ...(platformCode ? { platformCode } : {}), ...(causeCode ? { causeCode } : {}) }));
  process.exitCode = 1;
} finally {
  shutdownController.abort();
  if (workerPresenceLifecycle.stop) {
    try { await workerPresenceLifecycle.stop(); }
    catch {
      console.error(JSON.stringify({ level: "error", event: "worker_presence_shutdown_failed", code: "WORKER_PRESENCE_RELEASE_FAILED" }));
      process.exitCode = 1;
    }
  }
  try { await closeStorageBroker(); }
  catch {
    console.error(JSON.stringify({ level: "error", event: "storage_broker_shutdown_failed", code: "BROKER_SHUTDOWN_FAILED" }));
    process.exitCode = 1;
  } finally {
    try { await closeDatabases(); }
    catch {
      console.error(JSON.stringify({ level: "error", event: "database_pool_shutdown_failed", code: "DATABASE_SHUTDOWN_FAILED" }));
      process.exitCode = 1;
    }
  }
}
