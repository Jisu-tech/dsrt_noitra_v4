import { closeVerifierDatabaseV1, verifierDatabaseQueryV1 } from "./database.js";
import { validateEvaluationVerifierDatabaseIdentityV1 } from "./verifier-identity.js";

try {
  const supabaseUrl = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "");
  const projectRef = supabaseUrl.hostname.split(".")[0] ?? "";
  const result = await verifierDatabaseQueryV1(
    `select session_user::text as login,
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
      has_function_privilege('noitra_worker_login', 'private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])', 'execute') as worker_can_persist_signed_assessment`,
    [],
  );
  const projection = result.rows[0] as unknown as Record<string, unknown> | undefined;
  const identity = validateEvaluationVerifierDatabaseIdentityV1(projection, projectRef);
  if (!identity) {
    const fields = [
      "login", "effective_role", "verifier_membership", "worker_membership", "web_membership",
      "can_resolve_verifier_secret", "can_persist_signed_assessment", "can_claim_evaluation_verifier_job",
      "can_renew_evaluation_verifier_job", "can_authorize_evaluation_verifier_assessment",
      "can_persist_authorized_evaluation_verifier_assessment", "can_read_evaluation_gate_policy",
      "can_read_evaluation_predicate_configs", "can_read_evaluation_deliverable_sources",
      "can_read_evaluation_context_pack", "can_read_context_fragment", "direct_context_pack_read",
      "can_read_evaluation_verifier_revision_bindings", "vault_secret_relation_exists", "direct_vault_read",
      "worker_can_request_evaluation_verifier_job", "worker_can_persist_signed_assessment",
    ];
    const observed = Object.fromEntries(fields.flatMap((field) => projection && field in projection
      ? [[field, projection[field]]] : []));
    process.stderr.write(`${JSON.stringify({ event: "verifier_database_identity_check_failed",
      code: "VERIFIER_DATABASE_PRIVILEGES_INVALID", observed })}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify({ event: "verifier_database_identity_validated", ...identity })}\n`);
  }
} catch (error) {
  const messageCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
    ? error.message : undefined;
  const databaseCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined;
  const transportCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string"
    && ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "EACCES",
      "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(error.code) ? error.code : undefined;
  const code = messageCode ?? databaseCode ?? transportCode ?? "VERIFIER_DATABASE_IDENTITY_CHECK_FAILED";
  process.stderr.write(`${JSON.stringify({ event: "verifier_database_identity_check_failed", code })}\n`);
  process.exitCode = 1;
} finally {
  await closeVerifierDatabaseV1();
}
