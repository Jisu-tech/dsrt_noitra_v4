BEGIN;

CREATE TABLE n4_13.assignment_manifests (
  study_id uuid PRIMARY KEY REFERENCES n4_13.studies(study_id),
  assignment_digest bytea NOT NULL CHECK (octet_length(assignment_digest) = 32),
  input_digest bytea NOT NULL CHECK (octet_length(input_digest) = 32),
  seed_commitment bytea NOT NULL CHECK (octet_length(seed_commitment) = 32),
  unit_count integer NOT NULL CHECK (unit_count BETWEEN 2 AND 100000),
  imported_at_utc timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE n4_13.assignment_units (
  study_id uuid NOT NULL REFERENCES n4_13.assignment_manifests(study_id),
  unit_id uuid NOT NULL,
  stratum_id text NOT NULL CHECK (length(stratum_id) BETWEEN 1 AND 128),
  task_revision_id text NOT NULL CHECK (length(task_revision_id) BETWEEN 1 AND 128),
  scenario_revision_id text NOT NULL CHECK (length(scenario_revision_id) BETWEEN 1 AND 128),
  replicate_ordinal integer NOT NULL CHECK (replicate_ordinal BETWEEN 1 AND 1000000),
  sequence_ordinal integer NOT NULL CHECK (sequence_ordinal BETWEEN 0 AND 1000000),
  start_order integer NOT NULL CHECK (start_order BETWEEN 1 AND 100000),
  arm_order text[] NOT NULL CHECK (cardinality(arm_order) = 2),
  created_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (study_id, unit_id),
  UNIQUE (study_id, stratum_id, start_order),
  CHECK (arm_order[1] <> arm_order[2])
);

CREATE TABLE n4_13.trials (
  study_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  arm_id text NOT NULL CHECK (length(arm_id) BETWEEN 1 AND 128),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued', 'leased', 'running', 'validating', 'judging', 'review', 'accounting',
    'succeeded', 'failed', 'inconclusive', 'cancelled'
  )),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  fence bigint NOT NULL DEFAULT 0 CHECK (fence >= 0),
  lease_owner text,
  lease_expires_at_utc timestamptz,
  updated_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (study_id, unit_id, arm_id),
  FOREIGN KEY (study_id, unit_id) REFERENCES n4_13.assignment_units(study_id, unit_id),
  CHECK ((state IN ('leased', 'running', 'validating', 'judging', 'review', 'accounting')) = (lease_owner IS NOT NULL)),
  CHECK ((lease_owner IS NULL) = (lease_expires_at_utc IS NULL))
);

CREATE INDEX trials_queue_idx ON n4_13.trials (study_id, state, updated_at_utc, unit_id, arm_id)
  WHERE state = 'queued';
CREATE INDEX trials_expired_lease_idx ON n4_13.trials (lease_expires_at_utc)
  WHERE lease_expires_at_utc IS NOT NULL;

GRANT SELECT, INSERT ON n4_13.assignment_units TO noitra_n4_13_service;
GRANT SELECT, INSERT ON n4_13.assignment_manifests TO noitra_n4_13_service;
GRANT SELECT, INSERT, UPDATE ON n4_13.trials TO noitra_n4_13_service;

ALTER TABLE n4_13.assignment_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.assignment_manifests FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.assignment_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.assignment_units FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.trials ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.trials FORCE ROW LEVEL SECURITY;

CREATE POLICY assignment_manifests_tenant_scope ON n4_13.assignment_manifests
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = assignment_manifests.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = assignment_manifests.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));
CREATE POLICY assignment_units_tenant_scope ON n4_13.assignment_units
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = assignment_units.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = assignment_units.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));
CREATE POLICY trials_tenant_scope ON n4_13.trials
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = trials.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = trials.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));

CREATE TRIGGER assignment_manifests_immutable
BEFORE UPDATE OR DELETE ON n4_13.assignment_manifests
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();
CREATE TRIGGER assignment_units_immutable
BEFORE UPDATE OR DELETE ON n4_13.assignment_units
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

REVOKE ALL ON n4_13.assignment_manifests, n4_13.assignment_units, n4_13.trials FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON TABLES FROM PUBLIC;

COMMIT;
