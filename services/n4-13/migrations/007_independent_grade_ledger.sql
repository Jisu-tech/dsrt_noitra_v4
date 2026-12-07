BEGIN;

ALTER TABLE n4_13.studies
  ADD CONSTRAINT studies_id_tenant_unique UNIQUE (study_id, tenant_id);
ALTER TABLE n4_13.trial_attempts
  ADD CONSTRAINT trial_attempts_study_attempt_unique UNIQUE (study_id, attempt_id);

CREATE TABLE n4_13.grade_rights_epochs (
  tenant_id uuid PRIMARY KEY,
  rights_epoch bigint NOT NULL CHECK (rights_epoch >= 0),
  updated_at_utc timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION n4_13.lock_grade_tenant_authority()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.tenant_id::text, 13013));
  RETURN NEW;
END;
$$;

CREATE FUNCTION n4_13.guard_grade_rights_epoch_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.tenant_id::text, 13013));
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.rights_epoch <= OLD.rights_epoch THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'N4_13_GRADE_RIGHTS_EPOCH_MUST_ADVANCE';
  END IF;
  NEW.updated_at_utc := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER grade_rights_epoch_enrollment_lock
BEFORE INSERT ON n4_13.grade_rights_epochs
FOR EACH ROW EXECUTE FUNCTION n4_13.lock_grade_tenant_authority();
CREATE TRIGGER grade_rights_epoch_advance_only
BEFORE UPDATE ON n4_13.grade_rights_epochs
FOR EACH ROW EXECUTE FUNCTION n4_13.guard_grade_rights_epoch_update();
CREATE TRIGGER grade_rights_epoch_no_delete
BEFORE DELETE ON n4_13.grade_rights_epochs
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

CREATE TABLE n4_13.grade_packets (
  packet_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  study_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  packet_digest bytea NOT NULL CHECK (octet_length(packet_digest) = 32),
  rubric_digest bytea NOT NULL CHECK (octet_length(rubric_digest) = 32),
  rights_epoch bigint NOT NULL CHECK (rights_epoch >= 0),
  result_digest bytea NOT NULL CHECK (octet_length(result_digest) = 32),
  authorized_evidence jsonb NOT NULL CHECK (
    jsonb_typeof(authorized_evidence) = 'array' AND jsonb_array_length(authorized_evidence) BETWEEN 0 AND 512
  ),
  created_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (packet_id, tenant_id),
  FOREIGN KEY (study_id, tenant_id) REFERENCES n4_13.studies(study_id, tenant_id),
  FOREIGN KEY (study_id, attempt_id) REFERENCES n4_13.trial_attempts(study_id, attempt_id)
);

CREATE FUNCTION n4_13.guard_grade_packet_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  attempt_state text;
  attempt_result_digest bytea;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.tenant_id::text, 13013));
  SELECT state, result_digest INTO attempt_state, attempt_result_digest
    FROM n4_13.trial_attempts WHERE study_id = NEW.study_id AND attempt_id = NEW.attempt_id;
  IF attempt_state IS DISTINCT FROM 'succeeded'
    OR attempt_result_digest IS DISTINCT FROM NEW.result_digest
    OR NOT NEW.authorized_evidence @> jsonb_build_array(jsonb_build_object('digest', encode(NEW.result_digest, 'hex'))) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'N4_13_GRADE_PACKET_SOURCE_INVALID';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM n4_13.grade_rights_epochs r
    WHERE r.tenant_id = NEW.tenant_id AND r.rights_epoch = NEW.rights_epoch
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'N4_13_GRADE_PACKET_RIGHTS_EPOCH_INVALID';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grade_packets_source_guard
BEFORE INSERT ON n4_13.grade_packets
FOR EACH ROW EXECUTE FUNCTION n4_13.guard_grade_packet_insert();
CREATE TRIGGER grade_packets_immutable
BEFORE UPDATE OR DELETE ON n4_13.grade_packets
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

CREATE TABLE n4_13.grade_reviewer_assignments (
  assignment_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  packet_id uuid NOT NULL,
  issuer uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('objective_validator', 'domain_reviewer', 'model_judge', 'adjudicator')),
  conflict_of_interest boolean NOT NULL DEFAULT false,
  assigned_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at_utc timestamptz,
  FOREIGN KEY (packet_id, tenant_id) REFERENCES n4_13.grade_packets(packet_id, tenant_id),
  CHECK (revoked_at_utc IS NULL OR revoked_at_utc >= assigned_at_utc)
);
CREATE UNIQUE INDEX grade_reviewer_assignments_active_idx
  ON n4_13.grade_reviewer_assignments (tenant_id, packet_id, issuer) WHERE revoked_at_utc IS NULL;

CREATE FUNCTION n4_13.guard_grade_reviewer_assignment_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.tenant_id::text, 13013));
  IF NEW.assignment_id IS DISTINCT FROM OLD.assignment_id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.packet_id IS DISTINCT FROM OLD.packet_id
    OR NEW.issuer IS DISTINCT FROM OLD.issuer
    OR NEW.role IS DISTINCT FROM OLD.role
    OR NEW.conflict_of_interest IS DISTINCT FROM OLD.conflict_of_interest
    OR NEW.assigned_at_utc IS DISTINCT FROM OLD.assigned_at_utc
    OR OLD.revoked_at_utc IS NOT NULL OR NEW.revoked_at_utc IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'N4_13_GRADE_REVIEWER_ASSIGNMENT_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grade_reviewer_assignments_revoke_only
BEFORE UPDATE ON n4_13.grade_reviewer_assignments
FOR EACH ROW EXECUTE FUNCTION n4_13.guard_grade_reviewer_assignment_update();
CREATE TRIGGER grade_reviewer_assignments_enrollment_lock
BEFORE INSERT ON n4_13.grade_reviewer_assignments
FOR EACH ROW EXECUTE FUNCTION n4_13.lock_grade_tenant_authority();
CREATE TRIGGER grade_reviewer_assignments_no_delete
BEFORE DELETE ON n4_13.grade_reviewer_assignments
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

CREATE TABLE n4_13.grade_signing_keys (
  tenant_id uuid NOT NULL,
  key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 128),
  issuer uuid NOT NULL,
  algorithm text NOT NULL CHECK (algorithm = 'Ed25519'),
  public_key_spki_base64url text NOT NULL CHECK (public_key_spki_base64url ~ '^[A-Za-z0-9_-]{59}$'),
  valid_from_utc timestamptz NOT NULL,
  valid_until_utc timestamptz NOT NULL,
  revoked_at_utc timestamptz,
  created_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, key_id),
  UNIQUE (tenant_id, issuer, key_id),
  CHECK (valid_until_utc > valid_from_utc),
  CHECK (revoked_at_utc IS NULL OR revoked_at_utc >= created_at_utc)
);

CREATE FUNCTION n4_13.guard_grade_signing_key_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.tenant_id::text, 13013));
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.key_id IS DISTINCT FROM OLD.key_id
    OR NEW.issuer IS DISTINCT FROM OLD.issuer
    OR NEW.algorithm IS DISTINCT FROM OLD.algorithm
    OR NEW.public_key_spki_base64url IS DISTINCT FROM OLD.public_key_spki_base64url
    OR NEW.valid_from_utc IS DISTINCT FROM OLD.valid_from_utc
    OR NEW.valid_until_utc IS DISTINCT FROM OLD.valid_until_utc
    OR NEW.created_at_utc IS DISTINCT FROM OLD.created_at_utc
    OR OLD.revoked_at_utc IS NOT NULL OR NEW.revoked_at_utc IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'N4_13_GRADE_SIGNING_KEY_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grade_signing_keys_revoke_only
BEFORE UPDATE ON n4_13.grade_signing_keys
FOR EACH ROW EXECUTE FUNCTION n4_13.guard_grade_signing_key_update();
CREATE TRIGGER grade_signing_keys_enrollment_lock
BEFORE INSERT ON n4_13.grade_signing_keys
FOR EACH ROW EXECUTE FUNCTION n4_13.lock_grade_tenant_authority();
CREATE TRIGGER grade_signing_keys_no_delete
BEFORE DELETE ON n4_13.grade_signing_keys
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

CREATE TABLE n4_13.grades (
  tenant_id uuid NOT NULL,
  study_id uuid NOT NULL,
  packet_id uuid NOT NULL,
  issuer uuid NOT NULL,
  revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  method text NOT NULL CHECK (method IN ('A', 'B', 'C')),
  q smallint CHECK (q IN (0, 1)),
  score numeric CHECK (score BETWEEN 0 AND 1),
  critical boolean,
  packet_digest bytea NOT NULL CHECK (octet_length(packet_digest) = 32),
  rubric_digest bytea NOT NULL CHECK (octet_length(rubric_digest) = 32),
  rights_epoch bigint NOT NULL CHECK (rights_epoch >= 0),
  envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
  envelope_digest bytea NOT NULL CHECK (octet_length(envelope_digest) = 32),
  supersedes_digest bytea CHECK (supersedes_digest IS NULL OR octet_length(supersedes_digest) = 32),
  recorded_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (packet_id, issuer, revision),
  UNIQUE (tenant_id, envelope_digest),
  UNIQUE (tenant_id, packet_id, issuer, revision),
  FOREIGN KEY (study_id, tenant_id) REFERENCES n4_13.studies(study_id, tenant_id),
  FOREIGN KEY (packet_id, tenant_id) REFERENCES n4_13.grade_packets(packet_id, tenant_id),
  CHECK ((revision = 1) = (supersedes_digest IS NULL)),
  CHECK (q IS NOT NULL OR score IS NULL OR method = 'C'),
  CHECK (method <> 'C' OR (q IS NULL AND critical IS NULL)),
  CHECK (envelope ->> 'schema' = 'urn:noitra:n4-13:grade:v1'),
  CHECK (envelope ->> 'tenantId' = tenant_id::text),
  CHECK (envelope ->> 'rightsEpoch' = rights_epoch::text),
  CHECK (envelope ->> 'packetDigest' = encode(packet_digest, 'hex')),
  CHECK (envelope #>> '{grade,packetId}' = packet_id::text),
  CHECK (envelope #>> '{grade,issuer}' = issuer::text),
  CHECK (envelope #>> '{grade,revision}' = revision::text),
  CHECK (envelope #>> '{grade,rubricDigest}' = encode(rubric_digest, 'hex')),
  CHECK (envelope #>> '{grade,method}' = method),
  CHECK (envelope #>> '{grade,q}' IS NOT DISTINCT FROM q::text),
  CHECK (envelope #>> '{grade,score}' IS NOT DISTINCT FROM score::text),
  CHECK (envelope #>> '{grade,critical}' IS NOT DISTINCT FROM critical::text)
);

CREATE FUNCTION n4_13.guard_grade_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_revision integer;
  previous_digest bytea;
  packet n4_13.grade_packets%ROWTYPE;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.tenant_id::text, 13013));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.packet_id::text || ':' || NEW.issuer::text, 13014));
  SELECT * INTO packet FROM n4_13.grade_packets
    WHERE tenant_id = NEW.tenant_id AND packet_id = NEW.packet_id;
  IF NOT FOUND OR packet.study_id <> NEW.study_id OR packet.packet_digest <> NEW.packet_digest
    OR packet.rubric_digest <> NEW.rubric_digest OR packet.rights_epoch <> NEW.rights_epoch THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'N4_13_GRADE_PACKET_BINDING_INVALID';
  END IF;
  SELECT revision, envelope_digest INTO previous_revision, previous_digest
    FROM n4_13.grades WHERE packet_id = NEW.packet_id AND issuer = NEW.issuer
    ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.revision <> 1 OR NEW.supersedes_digest IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'N4_13_GRADE_REVISION_CHAIN_INVALID';
    END IF;
  ELSIF NEW.revision <> previous_revision + 1 OR NEW.supersedes_digest IS DISTINCT FROM previous_digest THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'N4_13_GRADE_REVISION_CHAIN_INVALID';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grades_revision_guard
BEFORE INSERT ON n4_13.grades
FOR EACH ROW EXECUTE FUNCTION n4_13.guard_grade_insert();
CREATE TRIGGER grades_immutable
BEFORE UPDATE OR DELETE ON n4_13.grades
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

CREATE TABLE n4_13.grade_outbox (
  outbox_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  packet_id uuid NOT NULL,
  issuer uuid NOT NULL,
  revision integer NOT NULL,
  created_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at_utc timestamptz,
  delivery_attempts integer NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  UNIQUE (packet_id, issuer, revision),
  FOREIGN KEY (packet_id, tenant_id) REFERENCES n4_13.grade_packets(packet_id, tenant_id),
  FOREIGN KEY (tenant_id, packet_id, issuer, revision)
    REFERENCES n4_13.grades(tenant_id, packet_id, issuer, revision)
);
CREATE INDEX grade_outbox_pending_idx ON n4_13.grade_outbox (outbox_id) WHERE delivered_at_utc IS NULL;

ALTER TABLE n4_13.grade_rights_epochs ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_rights_epochs FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_packets ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_packets FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_reviewer_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_reviewer_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_signing_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_signing_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grades ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grades FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.grade_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY grade_rights_epochs_tenant_scope ON n4_13.grade_rights_epochs
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY grade_packets_tenant_scope ON n4_13.grade_packets
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY grade_reviewer_assignments_tenant_scope ON n4_13.grade_reviewer_assignments
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY grade_signing_keys_tenant_scope ON n4_13.grade_signing_keys
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY grades_tenant_scope ON n4_13.grades
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY grade_outbox_tenant_scope ON n4_13.grade_outbox
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);

REVOKE ALL ON n4_13.grade_rights_epochs, n4_13.grade_packets,
  n4_13.grade_reviewer_assignments, n4_13.grade_signing_keys,
  n4_13.grades, n4_13.grade_outbox FROM PUBLIC;
GRANT SELECT ON n4_13.grade_rights_epochs, n4_13.grade_packets,
  n4_13.grade_reviewer_assignments, n4_13.grade_signing_keys TO noitra_n4_13_service;
GRANT SELECT, INSERT ON n4_13.grades TO noitra_n4_13_service;
GRANT SELECT, INSERT ON n4_13.grade_outbox TO noitra_n4_13_service;
GRANT USAGE, SELECT ON SEQUENCE n4_13.grade_outbox_outbox_id_seq TO noitra_n4_13_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON SEQUENCES FROM PUBLIC;

COMMIT;
