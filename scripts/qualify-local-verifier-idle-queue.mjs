import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = process.argv[2];
if (!projectId) throw new Error("QUALIFICATION_PROJECT_ID_REQUIRED");
const container = await assertLocalQualificationDatabase(projectId);
const migrations = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name))
  .sort();
const expectedVersion = migrations.at(-1)?.slice(0, 14);
if (!expectedVersion) throw new Error("MIGRATION_INVENTORY_EMPTY");

function runPsql(sql, { expectDenied = false } = {}) {
  return new Promise((resolveResult, rejectResult) => {
    const child = spawn("docker", ["exec", "-i", container, "psql", "-X", "-qAt",
      "-v", "ON_ERROR_STOP=1", "-U", "supabase_admin", "-d", "postgres"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 16_384) child.kill();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      if (Buffer.byteLength(stderr) > 16_384) child.kill();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectResult(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (expectDenied) {
        if (code === 0 || !stderr.includes("permission denied for function claim_evaluation_verifier_job_v1")) {
          rejectResult(new Error(`WEB_VERIFIER_CLAIM_DENIAL_UNEXPECTED:${stderr.trim() || `exit=${code}`}`));
          return;
        }
        resolveResult("WEB_VERIFIER_CLAIM_DENIED");
        return;
      }
      if (code !== 0) {
        rejectResult(new Error(`LOCAL_VERIFIER_QUALIFICATION_SQL_FAILED:${stderr.trim() || `exit=${code}`}`));
        return;
      }
      resolveResult(stdout.trim());
    });
    child.stdin.end(sql);
  });
}

const migrationHead = await runPsql(`
select split_part(current_setting('server_version'),'.',1)||'|'||
  (select count(*) from supabase_migrations.schema_migrations)::text||'|'||
  (select version from supabase_migrations.schema_migrations order by version desc limit 1);`);
const [major, count, version] = migrationHead.split("|");
if (major !== "17" || count !== String(migrations.length) || version !== expectedVersion) {
  throw new Error(`LOCAL_QUALIFICATION_DATABASE_HEAD_MISMATCH:${migrationHead.replaceAll("|", "/")}`);
}

const queues = await runPsql(`
select (select count(*) from private.evaluation_verifier_jobs where state in ('queued','leased'))::text||'|'||
  (select count(*) from private.evaluation_verifier_bootstrap_jobs where state in ('queued','leased'))::text;`);
if (queues !== "0|0") throw new Error(`LOCAL_VERIFIER_QUEUES_NOT_EMPTY:${queues}`);

const probeRole = `noitra_vq_probe_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
if (!/^noitra_vq_probe_[a-f0-9]{16}$/u.test(probeRole)) throw new Error("PROBE_ROLE_INVALID");
const identityProbe = await runPsql(`
begin;
set local lock_timeout='2s';
set local statement_timeout='5s';
create role ${probeRole} nologin;
grant noitra_verifier to ${probeRole};
set session authorization ${probeRole};
select case when pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
  and private.claim_evaluation_verifier_job_v1(60) is null
  then 'VERIFIER_MEMBER_IDLE_QUEUE_PASSED' else 'VERIFIER_MEMBER_IDLE_QUEUE_FAILED' end;
reset session authorization;
rollback;
select case when pg_catalog.to_regrole('${probeRole}') is null
  then 'PROBE_ROLE_ROLLBACK_PASSED' else 'PROBE_ROLE_REMAINS' end;`);
if (identityProbe !== "VERIFIER_MEMBER_IDLE_QUEUE_PASSED\nPROBE_ROLE_ROLLBACK_PASSED") {
  throw new Error(`LOCAL_VERIFIER_IDENTITY_PROBE_FAILED:${identityProbe}`);
}

await runPsql("set session authorization noitra_web; select private.claim_evaluation_verifier_job_v1(60);", {
  expectDenied: true,
});
const finalQueues = await runPsql(`
select (select count(*) from private.evaluation_verifier_jobs where state in ('queued','leased'))::text||'|'||
  (select count(*) from private.evaluation_verifier_bootstrap_jobs where state in ('queued','leased'))::text||'|'||
  (pg_catalog.to_regrole('${probeRole}') is null)::text;`);
if (finalQueues !== "0|0|true") throw new Error(`LOCAL_VERIFIER_POSTCONDITION_FAILED:${finalQueues}`);

console.log(`LOCAL_VERIFIER_IDLE_QUEUE_AND_WEB_DENIAL_PASSED; migration=${version}; no fixture or provider request; temporary identity rolled back`);
