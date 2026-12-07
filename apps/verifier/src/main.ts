import { closeVerifierDatabaseV1, verifierDatabaseQueryV1 } from "./database.js";
import { runOneEvaluationVerifierJobV1 } from "./evaluation-job-runner.js";
import { validateEvaluationVerifierDatabaseIdentityV1 } from "./verifier-identity.js";

const IDENTITY_SQL = `select session_user::text as login,
  current_user::text as effective_role,
  pg_catalog.pg_has_role(session_user, 'noitra_verifier', 'member') as verifier_membership,
  pg_catalog.pg_has_role(session_user, 'noitra_worker', 'member') as worker_membership,
  pg_catalog.pg_has_role(session_user, 'noitra_web', 'member') as web_membership,
  has_function_privilege(session_user, 'private.resolve_evaluation_verifier_secret(text)', 'execute') as can_resolve_verifier_secret,
  has_function_privilege(session_user, 'private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])', 'execute') as can_persist_signed_assessment,
  has_function_privilege(session_user, 'private.claim_evaluation_verifier_job_v1(integer)', 'execute') as can_claim_evaluation_verifier_job,
  has_function_privilege(session_user, 'private.renew_evaluation_verifier_job_v1(uuid,bigint,integer)', 'execute') as can_renew_evaluation_verifier_job,
  has_function_privilege(session_user, 'private.authorize_evaluation_verifier_assessment_v1(uuid,bigint,text,text,text)', 'execute') as can_authorize_evaluation_verifier_assessment,
  has_function_privilege(session_user, 'private.persist_authorized_evaluation_verifier_assessment_v1(uuid,bigint,uuid,uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])', 'execute') as can_persist_authorized_evaluation_verifier_assessment,
  has_function_privilege(session_user, 'private.read_evaluation_gate_policy(text,text)', 'execute') as can_read_evaluation_gate_policy,
  has_function_privilege(session_user, 'private.read_evaluation_predicate_configs_v1(text[])', 'execute') as can_read_evaluation_predicate_configs,
  has_function_privilege(session_user, 'private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)', 'execute') as can_read_evaluation_deliverable_sources,
  has_function_privilege(session_user, 'private.read_evaluation_context_pack_v1(uuid,uuid,uuid)', 'execute') as can_read_evaluation_context_pack,
  has_function_privilege(session_user, 'private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)', 'execute') as can_read_context_fragment,
  coalesce((select has_table_privilege(session_user,c.oid,'select')
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='private' and c.relname='context_packs' limit 1),false) as direct_context_pack_read,
  has_function_privilege(session_user, 'private.read_evaluation_verifier_revision_bindings_v1(jsonb)', 'execute') as can_read_evaluation_verifier_revision_bindings,
  exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='vault' and c.relname='decrypted_secrets') as vault_secret_relation_exists,
  coalesce((select has_table_privilege(session_user,c.oid,'select')
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='vault' and c.relname='decrypted_secrets' limit 1),false) as direct_vault_read,
  has_function_privilege('noitra_worker_login', 'private.request_evaluation_verifier_job_v1(uuid,uuid,uuid)', 'execute') as worker_can_request_evaluation_verifier_job,
  has_function_privilege('noitra_worker_login', 'private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])', 'execute') as worker_can_persist_signed_assessment`;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function run(): Promise<void> {
  if (process.env.NOITRA_PRODUCT_PROFILE !== "live" || process.env.NODE_ENV !== "production") {
    throw new Error("VERIFIER_LIVE_PRODUCTION_PROFILE_REQUIRED");
  }
  const supabaseUrl = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "");
  const projectRef = supabaseUrl.hostname.split(".")[0] ?? "";
  const brokerUrl = new URL(process.env.NOITRA_STORAGE_BROKER_URL ?? "");
  const localBroker = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(brokerUrl.hostname);
  if ((brokerUrl.protocol !== "https:" && !(brokerUrl.protocol === "http:" && localBroker))
    || brokerUrl.username || brokerUrl.password || brokerUrl.search || brokerUrl.hash
    || Buffer.byteLength(process.env.NOITRA_VERIFIER_STORAGE_BROKER_TOKEN ?? "", "utf8") < 32) {
    throw new Error("VERIFIER_BROKER_CONFIGURATION_INVALID");
  }
  if (!process.env.NOITRA_DB_SSL_CA_FILE?.trim()) throw new Error("VERIFIER_DATABASE_TLS_CA_REQUIRED");
  const identityResult = await verifierDatabaseQueryV1(IDENTITY_SQL, []);
  const identity = validateEvaluationVerifierDatabaseIdentityV1(identityResult.rows[0], projectRef);
  if (!identity) throw new Error("VERIFIER_DATABASE_PRIVILEGES_INVALID");
  console.info(JSON.stringify({ level: "info", event: "evaluation_verifier_ready",
    databaseIdentity: identity.login, workerCanEnqueue: identity.workerCanRequestEvaluationVerifierJob }));

  const pollMs = Number(process.env.NOITRA_VERIFIER_POLL_INTERVAL_MS ?? "1000");
  if (!Number.isInteger(pollMs) || pollMs < 250 || pollMs > 30_000) {
    throw new Error("VERIFIER_POLL_INTERVAL_INVALID");
  }
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    while (!shutdown.signal.aborted) {
      let result;
      try {
        result = await runOneEvaluationVerifierJobV1({ leaseSeconds: 120 });
      } catch {
        result = { status: "unavailable" as const, reason: "CLAIM_UNAVAILABLE" as const };
      }
      if (result.status === "completed") {
        console.info(JSON.stringify({ level: "info", event: "evaluation_verifier_job_completed",
          jobId: result.jobId, evaluationId: result.assessment.evaluationId,
          overall: result.assessment.overall, interpretation: result.assessment.interpretation }));
      } else if (result.status === "deferred") {
        console.info(JSON.stringify({ level: "info", event: "evaluation_verifier_job_deferred",
          jobId: result.jobId, reasonCode: result.reason, availableAtUtc: result.availableAtUtc }));
      } else if (result.status === "failed") {
        console.warn(JSON.stringify({ level: "warn", event: "evaluation_verifier_job_failed",
          jobId: result.jobId, reasonCode: result.reason }));
      } else if (result.status === "unavailable") {
        console.warn(JSON.stringify({ level: "warn", event: "evaluation_verifier_job_unavailable",
          reason: result.reason }));
      }
      if (result.status !== "completed") await sleep(pollMs, shutdown.signal);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

try {
  await run();
} catch (error) {
  const reason = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
    ? error.message : "VERIFIER_STARTUP_FAILED";
  console.error(JSON.stringify({ level: "error", event: "evaluation_verifier_stopped", reason }));
  process.exitCode = 1;
} finally {
  await closeVerifierDatabaseV1();
}
