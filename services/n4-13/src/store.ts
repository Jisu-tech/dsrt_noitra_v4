import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { EvaluationLabAssignmentImportV1, EvaluationLabEventEnvelopeV1, EvaluationLabGradeEnvelopeV1,
  EvaluationLabRegistrationV1, UuidV1 } from "@noitra/contracts/v1";
import { digestJson } from "@noitra/admission";
import { evaluationLabEventDigestV1, sealEvaluationLabEventV1, verifyEvaluationLabRegistrationV1 } from "@noitra/evaluation";
import { authorizeEvaluationLabGradeV1 } from "./grade-signature.js";

export type LabPrincipal = {
  principalId: string;
  tenantId: string;
  duty: string;
};

export type LabControlAction = "seal_benchmark" | "unblind" | "publish_report";

export type LabDeploymentPrincipal = {
  stage: "generation" | "validation" | "judging" | "adjudication" | "accounting";
  deploymentIdentity: string;
};

export type LabMachinePrincipal = LabDeploymentPrincipal & { tenantId: string; authUserId: string };
export type LabGradeActor = { kind: "human"; principal: LabPrincipal }
  | { kind: "machine"; principal: LabMachinePrincipal };

export class LabStore {
  readonly #pool: Pool;

  private constructor(pool: Pool) { this.#pool = pool; }

  static async connect(input: { databaseUrl: string; caFile: string; servingDatabaseUrls: readonly string[] }): Promise<LabStore> {
    const ca = await readFile(input.caFile, "utf8");
    const url = new URL(input.databaseUrl);
    if (!validDatabaseName(url)
      || !url.hostname || !url.username || !url.password) throw new Error("N4_13_DATABASE_URL_INVALID");
    if (input.servingDatabaseUrls.length === 0 || input.servingDatabaseUrls.some((servingUrl) => sameDatabaseTarget(url, new URL(servingUrl)))) {
      throw new Error("N4_13_DATABASE_MUST_BE_INDEPENDENT");
    }
    const pool = new Pool({ connectionString: input.databaseUrl, ssl: { ca, rejectUnauthorized: true },
      max: 4, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000,
      statement_timeout: 10000, lock_timeout: 2000, idle_in_transaction_session_timeout: 15000 });
    try {
      const readiness = await pool.query<{ database_name: string; database_role: string; server_version_num: string; schema_ready: boolean; role_safe: boolean; grants_ready: boolean }>(
        `SELECT current_database() AS database_name, current_user AS database_role,
          current_setting('server_version_num') AS server_version_num,
          to_regclass('n4_13.studies') IS NOT NULL
          AND to_regclass('n4_13.events') IS NOT NULL
          AND to_regclass('n4_13.assignment_manifests') IS NOT NULL
          AND to_regclass('n4_13.assignment_units') IS NOT NULL
          AND to_regclass('n4_13.trials') IS NOT NULL
          AND to_regclass('n4_13.trial_attempts') IS NOT NULL
          AND to_regclass('n4_13.principals') IS NOT NULL
          AND to_regclass('n4_13.deployment_identities') IS NOT NULL
          AND to_regclass('n4_13.deployment_authentications') IS NOT NULL
          AND to_regclass('n4_13.machine_events') IS NOT NULL
          AND to_regclass('n4_13.machine_outbox') IS NOT NULL
          AND to_regclass('n4_13.grade_rights_epochs') IS NOT NULL
          AND to_regclass('n4_13.grade_packets') IS NOT NULL
          AND to_regclass('n4_13.grade_reviewer_assignments') IS NOT NULL
          AND to_regclass('n4_13.grade_signing_keys') IS NOT NULL
          AND to_regclass('n4_13.grades') IS NOT NULL
          AND to_regclass('n4_13.grade_outbox') IS NOT NULL AS schema_ready,
          NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
            AND NOT role.rolreplication AND NOT role.rolbypassrls AS role_safe,
          has_schema_privilege(current_user, 'n4_13', 'USAGE')
            AND pg_has_role(current_user, 'noitra_n4_13_service', 'USAGE')
            AND has_table_privilege(current_user, 'n4_13.principals', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.authenticated_principals', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.deployment_identities', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.deployment_authentications', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.studies', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.studies', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.studies', 'UPDATE')
            AND has_table_privilege(current_user, 'n4_13.events', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.events', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.control_approvals', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.control_approvals', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.control_approvals', 'UPDATE')
            AND has_table_privilege(current_user, 'n4_13.outbox', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.outbox', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.outbox', 'UPDATE')
            AND has_table_privilege(current_user, 'n4_13.assignment_units', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.assignment_units', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.assignment_manifests', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.assignment_manifests', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.trials', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.trials', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.trials', 'UPDATE')
            AND has_table_privilege(current_user, 'n4_13.trial_attempts', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.trial_attempts', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.trial_attempts', 'UPDATE')
            AND has_table_privilege(current_user, 'n4_13.machine_events', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.machine_events', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.machine_outbox', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.machine_outbox', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.machine_outbox', 'UPDATE')
            AND has_table_privilege(current_user, 'n4_13.grade_rights_epochs', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.grade_packets', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.grade_reviewer_assignments', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.grade_signing_keys', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.grades', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.grades', 'INSERT')
            AND has_table_privilege(current_user, 'n4_13.grade_outbox', 'SELECT')
            AND has_table_privilege(current_user, 'n4_13.grade_outbox', 'INSERT')
            AND has_sequence_privilege(current_user, 'n4_13.outbox_outbox_id_seq', 'USAGE')
            AND has_sequence_privilege(current_user, 'n4_13.machine_outbox_outbox_id_seq', 'USAGE')
            AND has_sequence_privilege(current_user, 'n4_13.grade_outbox_outbox_id_seq', 'USAGE') AS grants_ready
         FROM pg_catalog.pg_roles AS role WHERE role.rolname = current_user`);
      const row = readiness.rows[0];
      if (!row || Number(row.server_version_num) < 160000 || !row.schema_ready || !row.role_safe || !row.grants_ready) {
        throw new Error("N4_13_DATABASE_ROLE_SCHEMA_OR_GRANTS_NOT_READY");
      }
      return new LabStore(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  async close(): Promise<void> { await this.#pool.end(); }

  /** Read a tenant-scoped study projection without exposing task or corpus contents. */
  async readStudy(studyId: string, actor: LabPrincipal) {
    if (!UuidV1.safeParse(studyId).success) throw new Error("N4_13_STUDY_NOT_FOUND");
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await setTenantContext(client, actor.tenantId);
      await assertActivePrincipal(client, actor);
      const result = await client.query<{ registration: unknown; registration_digest: Buffer; state: string;
        registered_at_utc: string; registered_by: string; next_event_sequence: string; head_event_digest: Buffer | null }>(
        `SELECT registration, registration_digest, state, registered_at_utc::text, registered_by,
           next_event_sequence::text, head_event_digest
         FROM n4_13.studies WHERE tenant_id = $1 AND study_id = $2`, [actor.tenantId, studyId]);
      const row = result.rows[0];
      if (!row) throw new Error("N4_13_STUDY_NOT_FOUND");
      const registration = EvaluationLabRegistrationV1.safeParse(row.registration);
      if (!registration.success || !verifyEvaluationLabRegistrationV1(registration.data)
        || !registration.data.principals.some((item) =>
        item.principalId === actor.principalId && item.duty === actor.duty)) {
        throw new Error("N4_13_PRINCIPAL_NOT_IN_STUDY");
      }
      if (registration.data.registrationDigest !== row.registration_digest.toString("hex")) {
        throw new Error("N4_13_REGISTRATION_DIGEST_MISMATCH");
      }
      const counts = await client.query<{ state: string; count: string }>(
        `SELECT state, count(*)::text AS count FROM n4_13.trials
         WHERE study_id = $1 GROUP BY state ORDER BY state`, [studyId]);
      await client.query("COMMIT");
      return {
        studyId, tenantId: actor.tenantId, state: row.state,
        registration: registration.data,
        registeredAtUtc: row.registered_at_utc, registeredBy: row.registered_by,
        eventHead: { nextSequence: row.next_event_sequence, digest: row.head_event_digest?.toString("hex") ?? null },
        trialCounts: Object.fromEntries(counts.rows.map((item) => [item.state, Number(item.count)])),
      };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  /** Read a bounded, digest-verified page of the content-free human event ledger. */
  async readStudyEvents(input: { studyId: string; afterSequence: string; limit: number; actor: LabPrincipal }) {
    if (!UuidV1.safeParse(input.studyId).success || !/^(?:-1|0|[1-9][0-9]{0,18})$/u.test(input.afterSequence)
      || BigInt(input.afterSequence) > 9_223_372_036_854_775_807n
      || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new Error("N4_13_EVENT_PAGE_INVALID");
    }
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await setTenantContext(client, input.actor.tenantId);
      await assertActivePrincipal(client, input.actor);
      const study = await client.query<{ registration: unknown; registration_digest: Buffer }>(
        `SELECT registration, registration_digest FROM n4_13.studies WHERE tenant_id = $1 AND study_id = $2`,
        [input.actor.tenantId, input.studyId]);
      const registration = EvaluationLabRegistrationV1.safeParse(study.rows[0]?.registration);
      if (!registration.success || !verifyEvaluationLabRegistrationV1(registration.data)
        || registration.data.registrationDigest !== study.rows[0]?.registration_digest.toString("hex")) {
        throw new Error("N4_13_STUDY_NOT_FOUND");
      }
      if (!registration.data.principals.some((item) =>
        item.principalId === input.actor.principalId && item.duty === input.actor.duty)) {
        throw new Error("N4_13_PRINCIPAL_NOT_IN_STUDY");
      }
      const rows = await client.query<{ event_id: string; sequence: string; event_type: string;
        actor_principal_id: string; idempotency_key: string; payload_digest: Buffer;
        previous_event_digest: Buffer | null; event_digest: Buffer; occurred_at_utc: string }>(
        `SELECT event_id, sequence::text, event_type, actor_principal_id, idempotency_key,
        payload_digest, previous_event_digest, event_digest,
        to_char(occurred_at_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at_utc
         FROM n4_13.events WHERE study_id = $1 AND sequence > $2::bigint
         ORDER BY sequence ASC LIMIT $3`, [input.studyId, input.afterSequence, input.limit + 1]);
      const hasMore = rows.rows.length > input.limit;
      const page = rows.rows.slice(0, input.limit).map((row) => ({
        schemaVersion: 1 as const, eventId: row.event_id, studyId: input.studyId,
        sequence: row.sequence, eventType: row.event_type,
        actorPrincipalId: row.actor_principal_id, idempotencyKey: row.idempotency_key,
        payloadDigest: row.payload_digest.toString("hex"),
        previousEventDigest: row.previous_event_digest?.toString("hex") ?? null,
        occurredAtUtc: row.occurred_at_utc, digest: row.event_digest.toString("hex"),
      }));
      if (page.length > 0) {
        const firstSequence = BigInt(page[0]!.sequence);
        let expectedPrevious: string | null = null;
        if (firstSequence > 0n) {
          const predecessor = await client.query<{ event_digest: Buffer }>(
            `SELECT event_digest FROM n4_13.events WHERE study_id = $1 AND sequence = $2::bigint`,
            [input.studyId, (firstSequence - 1n).toString()]);
          expectedPrevious = predecessor.rows[0]?.event_digest.toString("hex") ?? null;
        }
        let expectedSequence = firstSequence;
        for (const event of page) {
          const parsed = EvaluationLabEventEnvelopeV1.safeParse(event);
          if (!parsed.success || BigInt(parsed.data.sequence) !== expectedSequence
            || evaluationLabEventDigestV1(parsed.data) !== parsed.data.digest
            || parsed.data.previousEventDigest !== expectedPrevious) {
            throw new Error("N4_13_EVENT_CHAIN_CONFLICT");
          }
          expectedPrevious = parsed.data.digest;
          expectedSequence += 1n;
        }
      }
      await client.query("COMMIT");
      return { events: page, hasMore,
        nextAfterSequence: page.at(-1)?.sequence ?? input.afterSequence };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  async checkReady(): Promise<boolean> {
    const result = await this.#pool.query<{ ready: boolean }>(
      `SELECT to_regclass('n4_13.studies') IS NOT NULL
        AND to_regclass('n4_13.events') IS NOT NULL
        AND to_regclass('n4_13.assignment_manifests') IS NOT NULL
        AND to_regclass('n4_13.assignment_units') IS NOT NULL
        AND to_regclass('n4_13.trials') IS NOT NULL
        AND to_regclass('n4_13.trial_attempts') IS NOT NULL
        AND to_regclass('n4_13.principals') IS NOT NULL
        AND to_regclass('n4_13.deployment_identities') IS NOT NULL
        AND to_regclass('n4_13.deployment_authentications') IS NOT NULL
        AND to_regclass('n4_13.machine_events') IS NOT NULL
        AND to_regclass('n4_13.machine_outbox') IS NOT NULL
        AND to_regclass('n4_13.grade_rights_epochs') IS NOT NULL
        AND to_regclass('n4_13.grade_packets') IS NOT NULL
        AND to_regclass('n4_13.grade_reviewer_assignments') IS NOT NULL
        AND to_regclass('n4_13.grade_signing_keys') IS NOT NULL
        AND to_regclass('n4_13.grades') IS NOT NULL
        AND to_regclass('n4_13.grade_outbox') IS NOT NULL AS ready`);
    return result.rows[0]?.ready === true;
  }

  async resolveAuthenticatedPrincipal(authUserId: string): Promise<LabPrincipal | null> {
    const result = await this.#pool.query<{ principal_id: string; tenant_id: string; duty: string }>(
      `SELECT principal_id, tenant_id, duty FROM n4_13.authenticated_principals
       WHERE principal_id = $1`, [authUserId]);
    const row = result.rows[0];
    return row ? { principalId: row.principal_id, tenantId: row.tenant_id, duty: row.duty } : null;
  }

  async resolveAuthenticatedDeployment(authUserId: string): Promise<LabMachinePrincipal | null> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setAuthUserContext(client, authUserId);
      const result = await client.query<{ tenant_id: string; stage: LabDeploymentPrincipal["stage"]; deployment_identity: string }>(
        `SELECT a.tenant_id, a.stage, a.deployment_identity
         FROM n4_13.deployment_authentications a
         JOIN n4_13.deployment_identities d USING (stage, deployment_identity)
         WHERE a.auth_user_id = $1 AND a.revoked_at_utc IS NULL AND d.revoked_at_utc IS NULL`, [authUserId]);
      await client.query("COMMIT");
      const row = result.rows[0];
      return row ? { authUserId, tenantId: row.tenant_id, stage: row.stage, deploymentIdentity: row.deployment_identity } : null;
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  /** Internal worker claim boundary. The caller identity must come from a verified machine authenticator. */
  async claimNextGenerationTrial(input: {
    studyId: string; requestId: string; worker: LabMachinePrincipal; leaseSeconds: number;
  }): Promise<null | {
    attemptId: string; studyId: string; unitId: string; armId: string; taskRevisionId: string;
    scenarioRevisionId: string; replicateOrdinal: number; fence: string; attemptNumber: number;
    leaseExpiresAtUtc: string;
  }> {
    if (input.worker.stage !== "generation" || !UuidV1.safeParse(input.requestId).success || !Number.isInteger(input.leaseSeconds)
      || input.leaseSeconds < 10 || input.leaseSeconds > 3600) throw new Error("N4_13_WORKER_CLAIM_INVALID");
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, input.worker.tenantId);
      await assertAuthenticatedDeployment(client, input.worker);
      const studyResult = await client.query<{ registration: unknown; state: string }>(
        `SELECT registration, state FROM n4_13.studies WHERE tenant_id = $1 AND study_id = $2 FOR UPDATE`,
        [input.worker.tenantId, input.studyId],
      );
      if (!studyResult.rowCount) throw new Error("N4_13_STUDY_NOT_FOUND");
      const registration = EvaluationLabRegistrationV1.parse(studyResult.rows[0]!.registration);
      if (registration.deploymentIdentities
        .every((identity) => identity.stage !== input.worker.stage || identity.deploymentIdentity !== input.worker.deploymentIdentity)) {
        throw new Error("N4_13_WORKER_DEPLOYMENT_FORBIDDEN");
      }

      // Expired leases are inconclusive: a crashed worker may have sent the provider request.
      // Never automatically resubmit an ambiguous request and risk duplicate provider billing.
      const expired = await client.query<{ attempt_id: string; unit_id: string; arm_id: string; fence: string; deployment_identity: string }>(
        `SELECT t.study_id, t.unit_id, t.arm_id, t.fence::text, a.attempt_id, a.deployment_identity
         FROM n4_13.trials t JOIN n4_13.trial_attempts a
           ON a.study_id = t.study_id AND a.unit_id = t.unit_id AND a.arm_id = t.arm_id AND a.fence = t.fence
         WHERE t.study_id = $1 AND t.state = 'leased' AND t.lease_expires_at_utc <= clock_timestamp()
           AND a.state = 'leased'
         ORDER BY t.lease_expires_at_utc, t.unit_id, t.arm_id
         LIMIT 100 FOR UPDATE OF t, a SKIP LOCKED`, [input.studyId]);
      for (const lease of expired.rows) {
        await client.query(
          `UPDATE n4_13.trial_attempts SET state = 'expired', completed_at_utc = clock_timestamp(),
             failure_code = 'LEASE_EXPIRED_OUTCOME_UNKNOWN'
           WHERE attempt_id = $1 AND state = 'leased'`, [lease.attempt_id]);
        await client.query(
          `UPDATE n4_13.trials SET state = 'inconclusive', lease_owner = NULL,
             lease_expires_at_utc = NULL, updated_at_utc = clock_timestamp()
           WHERE study_id = $1 AND unit_id = $2 AND arm_id = $3 AND fence = $4 AND state = 'leased'`,
          [input.studyId, lease.unit_id, lease.arm_id, lease.fence]);
        await appendMachineEvent(client, {
          studyId: input.studyId, attemptId: lease.attempt_id, eventType: "trial_lease_expired",
          worker: { stage: "generation", deploymentIdentity: lease.deployment_identity }, fence: lease.fence,
          payload: { outcome: "inconclusive", reason: "LEASE_EXPIRED_OUTCOME_UNKNOWN" },
        });
      }
      const previousClaim = await client.query<{
        attempt_id: string; unit_id: string; arm_id: string; attempt_number: number; fence: string;
        task_revision_id: string; scenario_revision_id: string; replicate_ordinal: number;
        lease_expires_at_utc: string; lease_live: boolean; cancel_requested_at_utc: string | null;
      }>(
        `SELECT a.attempt_id, t.unit_id, t.arm_id, a.attempt_number, a.fence::text,
           u.task_revision_id, u.scenario_revision_id, u.replicate_ordinal,
           t.lease_expires_at_utc::text, t.lease_expires_at_utc > clock_timestamp() AS lease_live,
           t.cancel_requested_at_utc::text
         FROM n4_13.trial_attempts a JOIN n4_13.trials t
           ON t.study_id = a.study_id AND t.unit_id = a.unit_id AND t.arm_id = a.arm_id
         JOIN n4_13.assignment_units u USING (study_id, unit_id)
         WHERE a.deployment_identity = $1 AND a.claim_request_id = $2 AND a.study_id = $3`,
        [input.worker.deploymentIdentity, input.requestId, input.studyId],
      );
      if (previousClaim.rowCount) {
        const previous = previousClaim.rows[0]!;
        if (previous.lease_live && previous.cancel_requested_at_utc === null) {
          await client.query("COMMIT");
          return { attemptId: previous.attempt_id, studyId: input.studyId, unitId: previous.unit_id,
            armId: previous.arm_id, taskRevisionId: previous.task_revision_id,
            scenarioRevisionId: previous.scenario_revision_id, replicateOrdinal: previous.replicate_ordinal,
            fence: previous.fence, attemptNumber: previous.attempt_number,
            leaseExpiresAtUtc: previous.lease_expires_at_utc };
        }
        await client.query("COMMIT");
        return null;
      }
      if (studyResult.rows[0]!.state !== "running") {
        await client.query("COMMIT");
        return null;
      }

      const active = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM n4_13.trials
         WHERE study_id = $1 AND state = 'leased' AND lease_expires_at_utc > clock_timestamp()`, [input.studyId]);
      if (Number(active.rows[0]?.count ?? 0) >= registration.resourceLimits.maximumConcurrentTrials) {
        await client.query("COMMIT");
        return null;
      }
      const selected = await client.query<{
        unit_id: string; arm_id: string; attempt_count: number; fence: string;
        task_revision_id: string; scenario_revision_id: string; replicate_ordinal: number;
      }>(
        `SELECT t.unit_id, t.arm_id, t.attempt_count, t.fence::text,
           u.task_revision_id, u.scenario_revision_id, u.replicate_ordinal
         FROM n4_13.trials t JOIN n4_13.assignment_units u USING (study_id, unit_id)
         WHERE t.study_id = $1 AND t.state = 'queued' AND t.attempt_count < $2
         ORDER BY u.start_order, array_position(u.arm_order, t.arm_id)
         LIMIT 1 FOR UPDATE OF t SKIP LOCKED`,
        [input.studyId, registration.resourceLimits.maximumAttemptsPerUnit],
      );
      if (!selected.rowCount) {
        await client.query("COMMIT");
        return null;
      }
      const trial = selected.rows[0]!;
      const claimed = await client.query<{ fence: string; attempt_count: number; lease_expires_at_utc: string }>(
        `UPDATE n4_13.trials SET state = 'leased', attempt_count = attempt_count + 1,
           fence = fence + 1, lease_owner = $4,
           lease_expires_at_utc = clock_timestamp() + ($5::integer * interval '1 second'),
           updated_at_utc = clock_timestamp()
         WHERE study_id = $1 AND unit_id = $2 AND arm_id = $3
         RETURNING fence::text, attempt_count, lease_expires_at_utc::text`,
        [input.studyId, trial.unit_id, trial.arm_id, input.worker.deploymentIdentity, input.leaseSeconds],
      );
      const claim = claimed.rows[0]!;
      const attemptId = randomUUID();
      await client.query(
        `INSERT INTO n4_13.trial_attempts
          (attempt_id, study_id, unit_id, arm_id, attempt_number, fence, deployment_identity, claim_request_id,
           state, lease_expires_at_utc)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'leased',$9)`,
        [attemptId, input.studyId, trial.unit_id, trial.arm_id, claim.attempt_count, claim.fence,
          input.worker.deploymentIdentity, input.requestId, claim.lease_expires_at_utc],
      );
      await appendMachineEvent(client, {
        studyId: input.studyId, attemptId, eventType: "trial_leased", worker: input.worker,
        fence: claim.fence,
        payload: { attemptNumber: claim.attempt_count, leaseExpiresAtUtc: claim.lease_expires_at_utc,
          unitId: trial.unit_id, armId: trial.arm_id },
      });
      await client.query("COMMIT");
      return {
        attemptId, studyId: input.studyId, unitId: trial.unit_id, armId: trial.arm_id,
        taskRevisionId: trial.task_revision_id, scenarioRevisionId: trial.scenario_revision_id,
        replicateOrdinal: trial.replicate_ordinal, fence: claim.fence, attemptNumber: claim.attempt_count,
        leaseExpiresAtUtc: claim.lease_expires_at_utc,
      };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  /** Complete only the live lease that owns the current fence; stale workers cannot write results. */
  async finishGenerationTrial(input: {
    studyId: string; attemptId: string; fence: string; worker: LabMachinePrincipal;
    result: { kind: "succeeded"; digest: string } | { kind: "failed"; code: string };
  }): Promise<void> {
    if (input.worker.stage !== "generation" || !/^[1-9][0-9]{0,18}$/u.test(input.fence)
      || (input.result.kind === "succeeded" && !/^[0-9a-f]{64}$/u.test(input.result.digest))
      || (input.result.kind === "failed" && !/^[A-Z][A-Z0-9_]{0,63}$/u.test(input.result.code))) {
      throw new Error("N4_13_WORKER_RESULT_INVALID");
    }
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, input.worker.tenantId);
      await assertAuthenticatedDeployment(client, input.worker);
      const result = await client.query<{
        unit_id: string; arm_id: string; state: string; lease_owner: string | null;
        lease_live: boolean; attempt_state: string; deployment_identity: string;
      }>(
        `SELECT t.unit_id, t.arm_id, t.state, t.lease_owner,
           t.lease_expires_at_utc > clock_timestamp() AS lease_live,
           a.state AS attempt_state, a.deployment_identity
         FROM n4_13.trials t JOIN n4_13.trial_attempts a
           ON a.study_id = t.study_id AND a.unit_id = t.unit_id AND a.arm_id = t.arm_id AND a.fence = t.fence
         JOIN n4_13.studies s USING (study_id)
         WHERE s.tenant_id = $1 AND t.study_id = $2 AND a.attempt_id = $3 AND t.fence = $4
           AND a.deployment_identity = $5
         FOR UPDATE OF t, a`, [input.worker.tenantId, input.studyId, input.attemptId, input.fence, input.worker.deploymentIdentity]);
      const lease = result.rows[0];
      if (!lease || lease.state !== "leased" || lease.attempt_state !== "leased"
        || lease.lease_owner !== input.worker.deploymentIdentity
        || !lease.lease_live) {
        throw new Error("N4_13_TRIAL_LEASE_FENCED");
      }
      const succeeded = input.result.kind === "succeeded";
      const resultDigest = input.result.kind === "succeeded" ? Buffer.from(input.result.digest, "hex") : null;
      const failureCode = input.result.kind === "failed" ? input.result.code : null;
      await client.query(
        `UPDATE n4_13.trial_attempts SET state = $2, completed_at_utc = clock_timestamp(),
           result_digest = $3, failure_code = $4 WHERE attempt_id = $1 AND state = 'leased'`,
        [input.attemptId, succeeded ? "succeeded" : "failed", resultDigest, failureCode],
      );
      await client.query(
        `UPDATE n4_13.trials SET state = $4, lease_owner = NULL, lease_expires_at_utc = NULL,
           updated_at_utc = clock_timestamp()
         WHERE study_id = $1 AND unit_id = $2 AND arm_id = $3 AND fence = $5 AND state = 'leased'`,
        [input.studyId, lease.unit_id, lease.arm_id, succeeded ? "succeeded" : "failed", input.fence],
      );
      const machineResult = input.result.kind === "succeeded"
        ? { eventType: "trial_generation_succeeded" as const, payload: { outcome: "succeeded", resultDigest: input.result.digest } }
        : { eventType: "trial_generation_failed" as const, payload: { outcome: "failed", failureCode: input.result.code } };
      await appendMachineEvent(client, {
        studyId: input.studyId, attemptId: input.attemptId, eventType: machineResult.eventType,
        worker: input.worker, fence: input.fence, payload: machineResult.payload,
      });
      await client.query("COMMIT");
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  /** Persist one independently signed grade after resolving all authority in this lab database. */
  async submitGrade(input: { envelope: unknown; actor: LabGradeActor }): Promise<{ created: boolean; digest: string }> {
    const parsed = EvaluationLabGradeEnvelopeV1.safeParse(input.envelope);
    if (!parsed.success) throw new Error("N4_13_GRADE_INVALID");
    const envelope = parsed.data;
    const grade = envelope.grade;
    const actor = input.actor;
    const actorTenantId = actor.principal.tenantId;
    if (actorTenantId !== envelope.tenantId) throw new Error("N4_13_TENANT_MISMATCH");
    if (grade.method === "B") {
      if (actor.kind !== "human" || actor.principal.principalId !== grade.issuer) {
        throw new Error("N4_13_GRADE_ISSUER_FORBIDDEN");
      }
    } else {
      const expectedStage = grade.method === "A" ? "validation" : "judging";
      if (actor.kind !== "machine" || actor.principal.stage !== expectedStage
        || actor.principal.authUserId !== grade.issuer) throw new Error("N4_13_GRADE_ISSUER_FORBIDDEN");
    }

    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, envelope.tenantId);
      // Rights, assignment, key and packet updates take this same tenant lock.
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 13013))",
        [envelope.tenantId]);
      await client.query(
        "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text || ':' || $2::text, 13014))",
        [grade.packetId, grade.issuer],
      );
      if (actor.kind === "human") {
        await assertActivePrincipal(client, actor.principal);
      } else {
        await assertAuthenticatedDeployment(client, actor.principal);
      }

      const authority = await client.query<{
        study_id: string; tenant_id: string; packet_digest: Buffer; rubric_digest: Buffer; packet_rights_epoch: string;
        authorized_evidence: unknown; current_rights_epoch: string | null;
        assignment_id: string | null; assignment_role: string | null; assignment_conflict: boolean | null;
        key_id: string | null; key_issuer: string | null; key_algorithm: string | null;
        public_key_spki_base64url: string | null; valid_from_utc: string | null;
        valid_until_utc: string | null; revoked_at_utc: string | null;
        registration: unknown;
      }>(
        `SELECT p.study_id, p.tenant_id, p.packet_digest, p.rubric_digest,
           p.rights_epoch::text AS packet_rights_epoch, p.authorized_evidence,
           r.rights_epoch::text AS current_rights_epoch,
           a.assignment_id, a.role AS assignment_role, a.conflict_of_interest AS assignment_conflict,
           k.key_id, k.issuer AS key_issuer, k.algorithm AS key_algorithm,
           k.public_key_spki_base64url,
           to_char(k.valid_from_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_from_utc,
           to_char(k.valid_until_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until_utc,
           CASE WHEN k.revoked_at_utc IS NULL THEN NULL
             ELSE to_char(k.revoked_at_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS revoked_at_utc,
           s.registration
         FROM n4_13.grade_packets p
         JOIN n4_13.studies s ON s.study_id = p.study_id AND s.tenant_id = p.tenant_id
         LEFT JOIN n4_13.grade_rights_epochs r ON r.tenant_id = p.tenant_id
         LEFT JOIN n4_13.grade_reviewer_assignments a ON a.tenant_id = p.tenant_id
           AND a.packet_id = p.packet_id AND a.issuer = $3 AND a.revoked_at_utc IS NULL
         LEFT JOIN n4_13.grade_signing_keys k ON k.tenant_id = p.tenant_id
           AND k.key_id = $4 AND k.issuer = $3
         WHERE p.tenant_id = $1 AND p.packet_id = $2`,
        [envelope.tenantId, grade.packetId, grade.issuer, envelope.signature.keyId],
      );
      const row = authority.rows[0];
      if (!row) throw new Error("N4_13_GRADE_PACKET_NOT_FOUND");
      if (!row.current_rights_epoch) throw new Error("N4_13_GRADE_AUTHORITY_NOT_READY");
      if (!row.assignment_id || !row.assignment_role) throw new Error("N4_13_GRADE_REVIEWER_NOT_ASSIGNED");
      if (row.assignment_conflict) throw new Error("N4_13_GRADE_REVIEWER_CONFLICTED");
      if (actor.kind === "human") {
        const registration = EvaluationLabRegistrationV1.safeParse(row.registration);
        if (!registration.success || !verifyEvaluationLabRegistrationV1(registration.data)
          || !registration.data.principals.some((principal) => principal.principalId === actor.principal.principalId
            && principal.duty === actor.principal.duty)) throw new Error("N4_13_PRINCIPAL_NOT_IN_STUDY");
        const assignedDuty = row.assignment_role === "domain_reviewer" ? "domain_reviewer"
          : row.assignment_role === "adjudicator" ? "evaluation_lead" : null;
        if (!assignedDuty || actor.principal.duty !== assignedDuty) throw new Error("N4_13_GRADE_ISSUER_FORBIDDEN");
      } else {
        const registration = EvaluationLabRegistrationV1.safeParse(row.registration);
        if (!registration.success || !verifyEvaluationLabRegistrationV1(registration.data)
          || row.assignment_role !== (grade.method === "A" ? "objective_validator" : "model_judge")
          || !registration.data.deploymentIdentities.some((deployment) =>
            deployment.stage === actor.principal.stage
              && deployment.deploymentIdentity === actor.principal.deploymentIdentity)) {
          throw new Error("N4_13_GRADE_ISSUER_FORBIDDEN");
        }
      }
      if (!row.key_id || !row.key_issuer || !row.key_algorithm || !row.public_key_spki_base64url
        || !row.valid_from_utc || !row.valid_until_utc) throw new Error("N4_13_GRADE_SIGNING_KEY_NOT_FOUND");

      const trustedPacket = {
        tenantId: row.tenant_id,
        packetId: grade.packetId,
        packetDigest: row.packet_digest.toString("hex"),
        rubricDigest: row.rubric_digest.toString("hex"),
        rightsEpoch: row.packet_rights_epoch,
        evidence: row.authorized_evidence,
      };
      const trustedAssignment = {
        tenantId: row.tenant_id,
        packetId: grade.packetId,
        issuer: grade.issuer,
        role: row.assignment_role,
        active: true,
        conflictOfInterest: row.assignment_conflict,
      };
      const trustedKey = {
        keyId: row.key_id,
        issuer: row.key_issuer,
        algorithm: row.key_algorithm,
        publicKeySpkiBase64Url: row.public_key_spki_base64url,
        validFromUtc: row.valid_from_utc,
        validUntilUtc: row.valid_until_utc,
        revokedAtUtc: row.revoked_at_utc,
      };
      const authorization = authorizeEvaluationLabGradeV1({ envelope,
        parseEnvelope: (value) => {
          const result = EvaluationLabGradeEnvelopeV1.safeParse(value);
          return result.success ? result.data : null;
        }, packet: trustedPacket, assignment: trustedAssignment, key: trustedKey,
        currentRightsEpoch: row.current_rights_epoch, nowUtc: new Date().toISOString() });
      if (!authorization.ok) {
        if (authorization.reason === "PACKET_UNAUTHORIZED") throw new Error("N4_13_GRADE_PACKET_NOT_FOUND");
        if (authorization.reason === "REVIEWER_UNASSIGNED") throw new Error("N4_13_GRADE_REVIEWER_NOT_ASSIGNED");
        if (authorization.reason === "EVIDENCE_OUTSIDE_PACKET") throw new Error("N4_13_GRADE_EVIDENCE_UNAUTHORIZED");
        if (authorization.reason === "RIGHTS_EPOCH_STALE") throw new Error("N4_13_GRADE_RIGHTS_EPOCH_STALE");
        if (authorization.reason === "KEY_NOT_VALID" || authorization.reason === "IDENTITY_MISMATCH"
          || authorization.reason === "SIGNATURE_INVALID") throw new Error("N4_13_GRADE_SIGNATURE_FORBIDDEN");
        throw new Error("N4_13_GRADE_AUTHORITY_NOT_READY");
      }

      const envelopeDigest = digestJson(envelope);
      const replay = await client.query<{ envelope_digest: Buffer }>(
        `SELECT envelope_digest FROM n4_13.grades
         WHERE tenant_id = $1 AND packet_id = $2 AND issuer = $3 AND revision = $4`,
        [envelope.tenantId, grade.packetId, grade.issuer, grade.revision],
      );
      if (replay.rowCount) {
        if (replay.rows[0]!.envelope_digest.toString("hex") !== envelopeDigest) {
          throw new Error("N4_13_GRADE_REVISION_CONFLICT");
        }
        await client.query("COMMIT");
        return { created: false, digest: envelopeDigest };
      }
      const latest = await client.query<{ revision: number; envelope_digest: Buffer }>(
        `SELECT revision, envelope_digest FROM n4_13.grades
         WHERE tenant_id = $1 AND packet_id = $2 AND issuer = $3 ORDER BY revision DESC LIMIT 1`,
        [envelope.tenantId, grade.packetId, grade.issuer],
      );
      if (!latest.rowCount) {
        if (grade.revision !== 1 || grade.supersedes !== undefined) throw new Error("N4_13_GRADE_REVISION_CONFLICT");
      } else if (grade.revision !== latest.rows[0]!.revision + 1
        || grade.supersedes !== latest.rows[0]!.envelope_digest.toString("hex")) {
        throw new Error("N4_13_GRADE_REVISION_CONFLICT");
      }

      await client.query(
        `INSERT INTO n4_13.grades
          (tenant_id, study_id, packet_id, issuer, revision, method, q, score, critical,
           packet_digest, rubric_digest, rights_epoch, envelope, envelope_digest, supersedes_digest)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15)`,
        [envelope.tenantId, row.study_id, grade.packetId, grade.issuer, grade.revision, grade.method, grade.q,
          grade.score, grade.critical, Buffer.from(envelope.packetDigest, "hex"), Buffer.from(grade.rubricDigest, "hex"),
          envelope.rightsEpoch, JSON.stringify(envelope), Buffer.from(envelopeDigest, "hex"),
          grade.supersedes ? Buffer.from(grade.supersedes, "hex") : null],
      );
      await client.query(
        `INSERT INTO n4_13.grade_outbox (tenant_id, packet_id, issuer, revision)
         VALUES ($1,$2,$3,$4)`, [envelope.tenantId, grade.packetId, grade.issuer, grade.revision],
      );
      await client.query("COMMIT");
      return { created: true, digest: envelopeDigest };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  async approveControl(input: { studyId: string; action: LabControlAction; actor: LabPrincipal }): Promise<{ created: boolean; approvalCount: number }> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, input.actor.tenantId);
      await assertActivePrincipal(client, input.actor);
      const result = await client.query<{ registration: unknown; registration_digest: Buffer }>(
        `SELECT registration, registration_digest FROM n4_13.studies WHERE tenant_id = $1 AND study_id = $2 FOR UPDATE`, [input.actor.tenantId, input.studyId]);
      if (!result.rowCount) throw new Error("N4_13_STUDY_NOT_FOUND");
      const registration = EvaluationLabRegistrationV1.parse(result.rows[0]!.registration);
      const control = registration.twoPersonControls.find((item) => item.action === input.action);
      if (!control || !control.principalIds.includes(input.actor.principalId)) throw new Error("N4_13_CONTROL_APPROVER_FORBIDDEN");
      const registrationDigest = Buffer.from(registration.registrationDigest, "hex");
      if (!registrationDigest.equals(result.rows[0]!.registration_digest)) throw new Error("N4_13_REGISTRATION_DIGEST_MISMATCH");
      const previous = await client.query<{ registration_digest: Buffer }>(
        `SELECT registration_digest FROM n4_13.control_approvals
         WHERE study_id = $1 AND action = $2 AND principal_id = $3 FOR UPDATE`,
        [input.studyId, input.action, input.actor.principalId],
      );
      if (previous.rowCount && !previous.rows[0]!.registration_digest.equals(registrationDigest)) {
        throw new Error("N4_13_CONTROL_APPROVAL_CONFLICT");
      }
      const created = !previous.rowCount;
      if (created) await client.query(
        `INSERT INTO n4_13.control_approvals (study_id, action, principal_id, registration_digest)
         VALUES ($1, $2, $3, $4)`, [input.studyId, input.action, input.actor.principalId, registrationDigest]);
      const approvals = await client.query<{ principal_id: string }>(
        `SELECT principal_id FROM n4_13.control_approvals
         WHERE study_id = $1 AND action = $2 AND registration_digest = $3 AND consumed_by_event_id IS NULL ORDER BY principal_id`,
        [input.studyId, input.action, registrationDigest],
      );
      await client.query("COMMIT");
      return { created, approvalCount: approvals.rowCount ?? 0 };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  async importAssignments(studyId: string, value: unknown, actor: LabPrincipal): Promise<{ created: boolean; unitCount: number }> {
    const parsed = EvaluationLabAssignmentImportV1.safeParse(value);
    if (!parsed.success || actor.duty !== "benchmark_steward") throw new Error("N4_13_ASSIGNMENT_IMPORT_INVALID");
    const { input, materialization } = parsed.data;
    const arms = [...input.armIds].sort();
    const units = [...input.units].sort((left, right) => left.unitId.localeCompare(right.unitId));
    const unitsById = new Map(units.map((unit) => [unit.unitId, unit]));
    const assignmentBody = {
      schemaVersion: materialization.schemaVersion,
      studyId: materialization.studyId,
      assignmentMethod: materialization.assignmentMethod,
      inputDigest: materialization.inputDigest,
      seedCommitment: materialization.seedCommitment,
      assignments: materialization.assignments,
    };
    const normalizedInputDigest = digestJson({ ...input, armIds: arms, units });
    const normalizedAssignments = [...materialization.assignments].sort((left, right) =>
      left.stratumId.localeCompare(right.stratumId) || left.startOrder - right.startOrder);
    if (studyId !== input.studyId || studyId !== materialization.studyId
      || materialization.inputDigest !== normalizedInputDigest
      || digestJson(assignmentBody) !== materialization.digest
      || new Set(arms).size !== arms.length
      || unitsById.size !== units.length
      || new Set(units.map((unit) => `${unit.taskRevisionId}\u0000${unit.replicateOrdinal}\u0000${unit.scenarioRevisionId}`)).size !== units.length
      || new Set(normalizedAssignments.map((row) => row.unitId)).size !== units.length
      || normalizedAssignments.length !== units.length
      || normalizedAssignments.some((assignment) => {
        const unit = unitsById.get(assignment.unitId);
        return !unit || unit.stratumId !== assignment.stratumId || assignment.armOrder.length !== arms.length
          || [...assignment.armOrder].sort().some((armId, index) => armId !== arms[index]);
      })) throw new Error("N4_13_ASSIGNMENT_IMPORT_INVALID");

    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, actor.tenantId);
      await assertActivePrincipal(client, actor);
      const study = await client.query<{ registration: unknown; state: string }>(
        `SELECT registration, state FROM n4_13.studies WHERE tenant_id = $1 AND study_id = $2 FOR UPDATE`,
        [actor.tenantId, studyId],
      );
      if (!study.rowCount) throw new Error("N4_13_STUDY_NOT_FOUND");
      const registration = EvaluationLabRegistrationV1.parse(study.rows[0]!.registration);
      if (!registration.principals.some((principal) => principal.principalId === actor.principalId && principal.duty === actor.duty)
        || registration.assignmentDigest !== materialization.digest
        || registration.assignmentSeedCommitment !== materialization.seedCommitment
        || registration.arms.map((arm) => arm.armId).sort().join("\u0000") !== arms.join("\u0000")
        || units.length > registration.resourceLimits.maximumUnits
        || units.length < registration.statisticalPlan.minimumPairedUnits) throw new Error("N4_13_ASSIGNMENT_REGISTRATION_MISMATCH");
      const previous = await client.query<{ assignment_digest: Buffer; unit_count: number }>(
        `SELECT assignment_digest, unit_count FROM n4_13.assignment_manifests WHERE study_id = $1`, [studyId]);
      if (previous.rowCount) {
        if (previous.rows[0]!.assignment_digest.toString("hex") !== materialization.digest
          || previous.rows[0]!.unit_count !== units.length) throw new Error("N4_13_ASSIGNMENT_IMPORT_CONFLICT");
        await client.query("COMMIT");
        return { created: false, unitCount: units.length };
      }
      if (study.rows[0]!.state !== "registered") throw new Error("N4_13_STUDY_STATE_CONFLICT");
      await client.query(
        `INSERT INTO n4_13.assignment_manifests
          (study_id, assignment_digest, input_digest, seed_commitment, unit_count)
         VALUES ($1,$2,$3,$4,$5)`,
        [studyId, Buffer.from(materialization.digest, "hex"), Buffer.from(materialization.inputDigest, "hex"),
          Buffer.from(materialization.seedCommitment, "hex"), units.length],
      );
      for (const assignment of normalizedAssignments) {
        const unit = unitsById.get(assignment.unitId)!;
        await client.query(
          `INSERT INTO n4_13.assignment_units
            (study_id, unit_id, stratum_id, task_revision_id, scenario_revision_id, replicate_ordinal,
             sequence_ordinal, start_order, arm_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [studyId, unit.unitId, unit.stratumId, unit.taskRevisionId, unit.scenarioRevisionId,
            unit.replicateOrdinal, assignment.sequenceOrdinal, assignment.startOrder, assignment.armOrder],
        );
      }
      await client.query("COMMIT");
      return { created: true, unitCount: units.length };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  async registerStudy(value: unknown, actor: LabPrincipal): Promise<{ created: boolean; studyId: string; registrationDigest: string }> {
    const parsed = EvaluationLabRegistrationV1.safeParse(value);
    if (!parsed.success || !verifyEvaluationLabRegistrationV1(parsed.data)) throw new Error("N4_13_REGISTRATION_INVALID");
    if (actor.duty !== "benchmark_steward") throw new Error("N4_13_DUTY_FORBIDDEN");
    const registration = parsed.data;
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, actor.tenantId);
      await assertActivePrincipal(client, actor);
      if (registration.tenantId !== actor.tenantId) throw new Error("N4_13_TENANT_MISMATCH");
      if (!registration.principals.some((principal) => principal.principalId === actor.principalId
        && principal.duty === actor.duty)) throw new Error("N4_13_PRINCIPAL_NOT_IN_STUDY");
      const enrolled = await client.query<{ principal_id: string; duty: string }>(
        `SELECT principal_id, duty FROM n4_13.principals
         WHERE tenant_id = $1 AND principal_id = ANY($2::uuid[]) AND revoked_at_utc IS NULL ORDER BY principal_id`,
        [registration.tenantId, registration.principals.map((p) => p.principalId)],
      );
      if (enrolled.rowCount !== registration.principals.length || enrolled.rows.some((row) => {
        const declared = registration.principals.find((p) => p.principalId === row.principal_id);
        return !declared || declared.duty !== row.duty;
      })) throw new Error("N4_13_PRINCIPAL_ROSTER_MISMATCH");
      const deployments = await client.query<{ stage: string; deployment_identity: string }>(
        `SELECT stage, deployment_identity FROM n4_13.deployment_identities
         WHERE stage = ANY($1::text[]) AND revoked_at_utc IS NULL ORDER BY stage`,
        [registration.deploymentIdentities.map((deployment) => deployment.stage)],
      );
      if (deployments.rowCount !== registration.deploymentIdentities.length || deployments.rows.some((row) => {
        const declared = registration.deploymentIdentities.find((deployment) => deployment.stage === row.stage);
        return !declared || declared.deploymentIdentity !== row.deployment_identity;
      })) throw new Error("N4_13_DEPLOYMENT_IDENTITY_MISMATCH");

      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 13))", [registration.studyId]);
      const existing = await client.query<{ registration_digest: Buffer }>(
        "SELECT registration_digest FROM n4_13.studies WHERE tenant_id = $1 AND study_id = $2 FOR UPDATE", [registration.tenantId, registration.studyId]);
      const digest = Buffer.from(registration.registrationDigest, "hex");
      if (existing.rowCount) {
        if (!existing.rows[0]!.registration_digest.equals(digest)) throw new Error("N4_13_REGISTRATION_CONFLICT");
        await client.query("COMMIT");
        return { created: false, studyId: registration.studyId, registrationDigest: registration.registrationDigest };
      }
      await client.query(
        `INSERT INTO n4_13.studies (study_id, tenant_id, registration_id, registration_digest, registration, registered_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [registration.studyId, registration.tenantId, registration.registrationId, digest, JSON.stringify(registration), actor.principalId],
      );
      const registeredEvent = sealEvaluationLabEventV1({
        schemaVersion: 1,
        eventId: randomUUID(),
        studyId: registration.studyId,
        sequence: "0",
        eventType: "study_registered",
        actorPrincipalId: actor.principalId,
        idempotencyKey: `study_registered:${registration.registrationId}`,
        payloadDigest: registration.registrationDigest,
        previousEventDigest: null,
        occurredAtUtc: new Date().toISOString(),
      });
      if (!registeredEvent) throw new Error("N4_13_REGISTRATION_EVENT_INVALID");
      const registrationEventDigest = Buffer.from(registeredEvent.digest, "hex");
      await client.query(
        `INSERT INTO n4_13.events
          (event_id, study_id, sequence, event_type, actor_principal_id, idempotency_key,
           payload_digest, previous_event_digest, event_digest, occurred_at_utc)
         VALUES ($1,$2,0,$3,$4,$5,$6,NULL,$7,$8)`,
        [registeredEvent.eventId, registeredEvent.studyId, registeredEvent.eventType, registeredEvent.actorPrincipalId,
          registeredEvent.idempotencyKey, Buffer.from(registeredEvent.payloadDigest, "hex"), registrationEventDigest,
          registeredEvent.occurredAtUtc],
      );
      await client.query(
        `UPDATE n4_13.studies SET next_event_sequence = 1, head_event_digest = $2 WHERE study_id = $1`,
        [registration.studyId, registrationEventDigest],
      );
      await client.query("INSERT INTO n4_13.outbox (event_id) VALUES ($1)", [registeredEvent.eventId]);
      await client.query("COMMIT");
      return { created: true, studyId: registration.studyId, registrationDigest: registration.registrationDigest };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }

  async appendEvent(value: unknown, actor: LabPrincipal): Promise<{ created: boolean; eventDigest: string; sequence: string }> {
    const parsed = EvaluationLabEventEnvelopeV1.safeParse(value);
    if (!parsed.success || evaluationLabEventDigestV1(parsed.data) !== parsed.data.digest) throw new Error("N4_13_EVENT_INVALID");
    const event = parsed.data;
    if (event.actorPrincipalId !== actor.principalId) throw new Error("N4_13_ACTOR_MISMATCH");
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantContext(client, actor.tenantId);
      await assertActivePrincipal(client, actor);
      const existing = await client.query<{ event_digest: Buffer; sequence: string }>(
        `SELECT e.event_digest, e.sequence FROM n4_13.events AS e
         JOIN n4_13.studies AS s USING (study_id)
         WHERE s.tenant_id = $1 AND e.study_id = $2 AND e.idempotency_key = $3`,
        [actor.tenantId, event.studyId, event.idempotencyKey],
      );
      const digest = Buffer.from(event.digest, "hex");
      if (existing.rowCount) {
        if (!existing.rows[0]!.event_digest.equals(digest)) throw new Error("N4_13_IDEMPOTENCY_CONFLICT");
        await client.query("COMMIT");
        return { created: false, eventDigest: event.digest, sequence: existing.rows[0]!.sequence };
      }
      const study = await client.query<{ next_event_sequence: string; head_event_digest: Buffer | null; registration: unknown; state: string }>(
        `SELECT next_event_sequence, head_event_digest, registration, state FROM n4_13.studies
         WHERE tenant_id = $1 AND study_id = $2 FOR UPDATE`,
        [actor.tenantId, event.studyId],
      );
      if (!study.rowCount) throw new Error("N4_13_STUDY_NOT_FOUND");
      const current = study.rows[0]!;
      const replay = await client.query<{ event_digest: Buffer; sequence: string }>(
        `SELECT e.event_digest, e.sequence FROM n4_13.events AS e
         JOIN n4_13.studies AS s USING (study_id)
         WHERE s.tenant_id = $1 AND e.study_id = $2 AND e.idempotency_key = $3`,
        [actor.tenantId, event.studyId, event.idempotencyKey],
      );
      if (replay.rowCount) {
        if (!replay.rows[0]!.event_digest.equals(digest)) throw new Error("N4_13_IDEMPOTENCY_CONFLICT");
        await client.query("COMMIT");
        return { created: false, eventDigest: event.digest, sequence: replay.rows[0]!.sequence };
      }
      if (event.sequence !== current.next_event_sequence
        || event.previousEventDigest !== (current.head_event_digest?.toString("hex") ?? null)) {
        throw new Error("N4_13_EVENT_CHAIN_CONFLICT");
      }
      const registration = EvaluationLabRegistrationV1.parse(current.registration);
      if (event.eventType === "benchmark_sealed") {
        const manifest = await client.query<{ unit_count: number; assignment_digest: Buffer }>(
          `SELECT m.unit_count, m.assignment_digest FROM n4_13.assignment_manifests m
           WHERE m.study_id = $1`, [event.studyId]);
        const roster = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM n4_13.assignment_units WHERE study_id = $1`, [event.studyId]);
        const unitCount = Number(roster.rows[0]?.count ?? 0);
        if (!manifest.rowCount || manifest.rows[0]!.unit_count !== unitCount
          || manifest.rows[0]!.assignment_digest.toString("hex") !== registration.assignmentDigest
          || unitCount < registration.statisticalPlan.minimumPairedUnits
          || unitCount > registration.resourceLimits.maximumUnits) throw new Error("N4_13_ASSIGNMENT_ROSTER_NOT_READY");
      }
      if (event.eventType === "trial_scheduled") {
        if (current.state !== "sealed") throw new Error("N4_13_STUDY_STATE_CONFLICT");
        const imported = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM n4_13.assignment_units u
           JOIN n4_13.assignment_manifests m USING (study_id)
           WHERE u.study_id = $1 AND m.assignment_digest = $2 AND m.unit_count = (
             SELECT count(*) FROM n4_13.assignment_units WHERE study_id = $1
           )`, [event.studyId, Buffer.from(registration.assignmentDigest, "hex")]);
        const unitCount = Number(imported.rows[0]?.count ?? 0);
        if (unitCount < registration.statisticalPlan.minimumPairedUnits
          || unitCount > registration.resourceLimits.maximumUnits) throw new Error("N4_13_ASSIGNMENT_ROSTER_NOT_READY");
        const arms = registration.arms.map((arm) => arm.armId);
        const scheduled = await client.query(
          `INSERT INTO n4_13.trials (study_id, unit_id, arm_id)
           SELECT assignment.study_id, assignment.unit_id, arm.arm_id
           FROM n4_13.assignment_units AS assignment
           CROSS JOIN unnest($2::text[]) AS arm(arm_id)
           WHERE assignment.study_id = $1
           ORDER BY assignment.start_order, array_position(assignment.arm_order, arm.arm_id)`,
          [event.studyId, arms],
        );
        if (scheduled.rowCount !== unitCount * arms.length) throw new Error("N4_13_TRIAL_GRID_INCOMPLETE");
      }
      const registeredActor = registration.principals.find((principal) => principal.principalId === actor.principalId);
      if (!registeredActor || registeredActor.duty !== actor.duty) throw new Error("N4_13_PRINCIPAL_NOT_IN_STUDY");
      if (event.eventType === "study_registered" || !eventDutyAllowed(event.eventType, actor.duty)) {
        throw new Error("N4_13_EVENT_DUTY_FORBIDDEN");
      }
      const nextState = nextStudyState(event.eventType, current.state);
      if (nextState === null) throw new Error("N4_13_STUDY_STATE_CONFLICT");
      const requiredAction = controlActionForEvent(event.eventType);
      let approvedPrincipals: string[] = [];
      if (requiredAction) {
        const control = registration.twoPersonControls.find((item) => item.action === requiredAction);
        if (!control || !control.principalIds.includes(actor.principalId)) throw new Error("N4_13_CONTROL_APPROVAL_REQUIRED");
        const approvals = await client.query<{ principal_id: string }>(
          `SELECT principal_id FROM n4_13.control_approvals
           WHERE study_id = $1 AND action = $2 AND registration_digest = $3 AND consumed_by_event_id IS NULL
           ORDER BY principal_id FOR UPDATE`,
          [event.studyId, requiredAction, Buffer.from(registration.registrationDigest, "hex")],
        );
        approvedPrincipals = approvals.rows.map((row) => row.principal_id);
        if (approvedPrincipals.length !== 2 || control.principalIds.some((id) => !approvedPrincipals.includes(id))) {
          throw new Error("N4_13_TWO_PERSON_CONTROL_INCOMPLETE");
        }
      }

      await client.query(
        `INSERT INTO n4_13.events
          (event_id, study_id, sequence, event_type, actor_principal_id, idempotency_key,
           payload_digest, previous_event_digest, event_digest, occurred_at_utc)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [event.eventId, event.studyId, event.sequence, event.eventType, event.actorPrincipalId, event.idempotencyKey,
          Buffer.from(event.payloadDigest, "hex"), event.previousEventDigest ? Buffer.from(event.previousEventDigest, "hex") : null,
          digest, event.occurredAtUtc],
      );
      await client.query(
        `UPDATE n4_13.studies SET next_event_sequence = next_event_sequence + 1,
          head_event_digest = $2, state = $3 WHERE study_id = $1`, [event.studyId, digest, nextState]);
      if (requiredAction) await client.query(
        `UPDATE n4_13.control_approvals SET consumed_by_event_id = $3
         WHERE study_id = $1 AND action = $2 AND consumed_by_event_id IS NULL`,
        [event.studyId, requiredAction, event.eventId]);
      if (event.eventType === "study_cancelled") {
        await client.query(
          `UPDATE n4_13.trials SET state = 'cancelled', lease_owner = NULL,
             lease_expires_at_utc = NULL, updated_at_utc = clock_timestamp()
           WHERE study_id = $1 AND state = 'queued'`, [event.studyId]);
        await client.query(
          `UPDATE n4_13.trials SET cancel_requested_at_utc = clock_timestamp(), updated_at_utc = clock_timestamp()
           WHERE study_id = $1 AND state IN ('leased', 'running', 'validating', 'judging', 'review', 'accounting')`,
          [event.studyId]);
      }
      await client.query("INSERT INTO n4_13.outbox (event_id) VALUES ($1)", [event.eventId]);
      await client.query("COMMIT");
      return { created: true, eventDigest: event.digest, sequence: event.sequence };
    } catch (error) {
      await rollback(client, error);
      throw error;
    } finally { client.release(); }
  }
}

function eventDutyAllowed(eventType: string, duty: string): boolean {
  const allowed: Record<string, readonly string[]> = {
    benchmark_sealed: ["benchmark_steward"],
    trial_scheduled: ["trial_operator"],
    human_review_recorded: ["domain_reviewer"],
    study_unblinded: ["release_approver"],
    report_published: ["release_approver"],
    study_cancelled: ["trial_operator", "release_approver"],
  };
  return allowed[eventType]?.includes(duty) ?? false;
}

function sameDatabaseTarget(left: URL, right: URL): boolean {
  if (!validDatabaseName(right)) {
    throw new Error("N4_13_SERVING_DATABASE_URL_INVALID");
  }
  const port = (url: URL) => url.port || "5432";
  return left.hostname.toLowerCase() === right.hostname.toLowerCase()
    && port(left) === port(right) && left.pathname === right.pathname;
}

function validDatabaseName(url: URL): boolean {
  return /^(postgres|postgresql):$/u.test(url.protocol)
    && /^\/[A-Za-z0-9_.-]{1,63}$/u.test(url.pathname);
}

function controlActionForEvent(eventType: string): LabControlAction | null {
  if (eventType === "benchmark_sealed") return "seal_benchmark";
  if (eventType === "study_unblinded") return "unblind";
  if (eventType === "report_published") return "publish_report";
  return null;
}

function nextStudyState(eventType: string, currentState: string): string | null {
  if (eventType === "benchmark_sealed") return currentState === "registered" ? "sealed" : null;
  if (eventType === "trial_scheduled") return currentState === "sealed" || currentState === "running" ? "running" : null;
  if (eventType === "trial_finalized") return currentState === "running" ? "running" : null;
  if (eventType === "study_unblinded") return currentState === "finalized" ? "unblinded" : null;
  if (eventType === "report_published") return currentState === "unblinded" ? "published" : null;
  if (eventType === "study_cancelled") return ["registered", "sealed", "running", "finalized"].includes(currentState) ? "cancelled" : null;
  return ["sealed", "running", "finalized"].includes(currentState) ? currentState : null;
}

async function assertActivePrincipal(client: PoolClient, actor: LabPrincipal): Promise<void> {
  const result = await client.query(
    `SELECT 1 FROM n4_13.principals
     WHERE tenant_id = $1 AND principal_id = $2 AND duty = $3 AND revoked_at_utc IS NULL`,
    [actor.tenantId, actor.principalId, actor.duty],
  );
  if (!result.rowCount) throw new Error("N4_13_PRINCIPAL_INACTIVE");
}

async function appendMachineEvent(client: PoolClient, input: {
  studyId: string; attemptId: string; eventType:
    "trial_leased" | "trial_lease_expired" | "trial_generation_succeeded" | "trial_generation_failed";
  worker: LabDeploymentPrincipal; fence: string; payload: Record<string, unknown>;
}): Promise<void> {
  const machineEventId = randomUUID();
  const occurredAtUtc = new Date().toISOString();
  const payloadDigest = digestJson(input.payload);
  const eventDigest = digestJson({
    schemaVersion: 1,
    domain: "DSRT-NOITRA-N4-N4-13-MACHINE-EVENT-V1",
    machineEventId,
    studyId: input.studyId,
    attemptId: input.attemptId,
    eventType: input.eventType,
    stage: input.worker.stage,
    deploymentIdentity: input.worker.deploymentIdentity,
    fence: input.fence,
    payloadDigest,
    occurredAtUtc,
  });
  await client.query(
    `INSERT INTO n4_13.machine_events
      (machine_event_id, study_id, attempt_id, event_type, stage, deployment_identity,
       fence, payload_digest, event_digest, occurred_at_utc)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [machineEventId, input.studyId, input.attemptId, input.eventType, input.worker.stage,
      input.worker.deploymentIdentity, input.fence, Buffer.from(payloadDigest, "hex"),
      Buffer.from(eventDigest, "hex"), occurredAtUtc],
  );
  await client.query("INSERT INTO n4_13.machine_outbox (machine_event_id) VALUES ($1)", [machineEventId]);
}

async function assertActiveDeployment(client: PoolClient, actor: LabDeploymentPrincipal): Promise<void> {
  const result = await client.query(
    `SELECT 1 FROM n4_13.deployment_identities
     WHERE stage = $1 AND deployment_identity = $2 AND revoked_at_utc IS NULL`,
    [actor.stage, actor.deploymentIdentity],
  );
  if (!result.rowCount) throw new Error("N4_13_WORKER_DEPLOYMENT_FORBIDDEN");
}

async function assertAuthenticatedDeployment(client: PoolClient, actor: LabMachinePrincipal): Promise<void> {
  await setAuthUserContext(client, actor.authUserId);
  const authorized = await client.query(
    `SELECT 1 FROM n4_13.deployment_authentications
     WHERE auth_user_id = $1 AND tenant_id = $2 AND stage = $3 AND deployment_identity = $4
       AND revoked_at_utc IS NULL`,
    [actor.authUserId, actor.tenantId, actor.stage, actor.deploymentIdentity],
  );
  if (!authorized.rowCount) throw new Error("N4_13_WORKER_DEPLOYMENT_FORBIDDEN");
  await assertActiveDeployment(client, actor);
}

async function setTenantContext(client: PoolClient, tenantId: string): Promise<void> {
  await client.query("SELECT set_config('n4_13.tenant_id', $1, true)", [tenantId]);
}

async function setAuthUserContext(client: PoolClient, authUserId: string): Promise<void> {
  await client.query("SELECT set_config('n4_13.auth_user_id', $1, true)", [authUserId]);
}

async function rollback(client: PoolClient, cause: unknown): Promise<void> {
  try { await client.query("ROLLBACK"); }
  catch (rollbackError) { throw new AggregateError([cause, rollbackError], "N4_13_TRANSACTION_AND_ROLLBACK_FAILED"); }
}
