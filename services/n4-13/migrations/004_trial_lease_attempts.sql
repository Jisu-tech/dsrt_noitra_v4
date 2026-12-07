BEGIN;

ALTER TABLE n4_13.trials ADD COLUMN cancel_requested_at_utc timestamptz;

CREATE TABLE n4_13.trial_attempts (
  attempt_id uuid PRIMARY KEY,
  study_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  arm_id text NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number BETWEEN 1 AND 20),
  fence bigint NOT NULL CHECK (fence > 0),
  deployment_identity text NOT NULL CHECK (length(deployment_identity) BETWEEN 1 AND 128),
  state text NOT NULL CHECK (state IN ('leased', 'succeeded', 'failed', 'expired', 'inconclusive', 'cancelled')),
  claimed_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_expires_at_utc timestamptz NOT NULL,
  completed_at_utc timestamptz,
  result_digest bytea,
  failure_code text,
  UNIQUE (study_id, unit_id, arm_id, fence),
  FOREIGN KEY (study_id, unit_id, arm_id) REFERENCES n4_13.trials(study_id, unit_id, arm_id),
  CHECK (lease_expires_at_utc > claimed_at_utc),
  CHECK (result_digest IS NULL OR octet_length(result_digest) = 32),
  CHECK ((state = 'leased') = (completed_at_utc IS NULL)),
  CHECK (state <> 'succeeded' OR result_digest IS NOT NULL),
  CHECK (state <> 'failed' OR failure_code IS NOT NULL),
  CHECK (state NOT IN ('expired', 'inconclusive', 'cancelled') OR result_digest IS NULL)
);

CREATE UNIQUE INDEX trial_attempts_active_trial_idx
  ON n4_13.trial_attempts (study_id, unit_id, arm_id) WHERE state = 'leased';
CREATE INDEX trial_attempts_history_idx
  ON n4_13.trial_attempts (study_id, unit_id, arm_id, attempt_number);

ALTER TABLE n4_13.trial_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.trial_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY trial_attempts_tenant_scope ON n4_13.trial_attempts
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = trial_attempts.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = trial_attempts.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));

CREATE FUNCTION n4_13.guard_trial_attempt_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
    OR NEW.study_id IS DISTINCT FROM OLD.study_id
    OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
    OR NEW.arm_id IS DISTINCT FROM OLD.arm_id
    OR NEW.attempt_number IS DISTINCT FROM OLD.attempt_number
    OR NEW.fence IS DISTINCT FROM OLD.fence
    OR NEW.deployment_identity IS DISTINCT FROM OLD.deployment_identity
    OR NEW.claimed_at_utc IS DISTINCT FROM OLD.claimed_at_utc
    OR NEW.lease_expires_at_utc IS DISTINCT FROM OLD.lease_expires_at_utc
    OR OLD.state <> 'leased'
    OR NEW.state NOT IN ('succeeded', 'failed', 'expired', 'inconclusive', 'cancelled') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'N4_13_TRIAL_ATTEMPT_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trial_attempts_guard_update
BEFORE UPDATE ON n4_13.trial_attempts
FOR EACH ROW EXECUTE FUNCTION n4_13.guard_trial_attempt_update();
CREATE TRIGGER trial_attempts_no_delete
BEFORE DELETE ON n4_13.trial_attempts
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

GRANT SELECT, INSERT, UPDATE ON n4_13.trial_attempts TO noitra_n4_13_service;
REVOKE ALL ON n4_13.trial_attempts FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON TABLES FROM PUBLIC;

COMMIT;
