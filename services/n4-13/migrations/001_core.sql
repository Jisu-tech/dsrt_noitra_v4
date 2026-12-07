BEGIN;

CREATE SCHEMA IF NOT EXISTS n4_13;
REVOKE ALL ON SCHEMA n4_13 FROM PUBLIC;

CREATE TABLE n4_13.principals (
  principal_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  duty text NOT NULL CHECK (duty IN (
    'benchmark_steward', 'trial_operator', 'finops', 'evaluation_lead',
    'domain_reviewer', 'statistician', 'release_approver'
  )),
  activated_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at_utc timestamptz,
  CHECK (revoked_at_utc IS NULL OR revoked_at_utc >= activated_at_utc)
);

CREATE TABLE n4_13.deployment_identities (
  stage text PRIMARY KEY CHECK (stage IN ('generation', 'validation', 'judging', 'adjudication', 'accounting')),
  deployment_identity text NOT NULL UNIQUE CHECK (length(deployment_identity) BETWEEN 1 AND 128),
  activated_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at_utc timestamptz,
  CHECK (revoked_at_utc IS NULL OR revoked_at_utc >= activated_at_utc)
);

CREATE TABLE n4_13.studies (
  study_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  registration_id uuid NOT NULL UNIQUE,
  registration_digest bytea NOT NULL CHECK (octet_length(registration_digest) = 32),
  registration jsonb NOT NULL CHECK (jsonb_typeof(registration) = 'object'),
  state text NOT NULL DEFAULT 'registered' CHECK (state IN (
    'registered', 'sealed', 'running', 'finalized', 'unblinded', 'published', 'cancelled'
  )),
  next_event_sequence bigint NOT NULL DEFAULT 0 CHECK (next_event_sequence >= 0),
  head_event_digest bytea,
  registered_by uuid NOT NULL REFERENCES n4_13.principals(principal_id),
  registered_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (head_event_digest IS NULL OR octet_length(head_event_digest) = 32)
);

CREATE TABLE n4_13.events (
  event_id uuid PRIMARY KEY,
  study_id uuid NOT NULL REFERENCES n4_13.studies(study_id),
  sequence bigint NOT NULL CHECK (sequence >= 0),
  event_type text NOT NULL CHECK (event_type IN (
    'study_registered', 'benchmark_sealed', 'trial_scheduled', 'trial_leased',
    'generation_recorded', 'validation_recorded', 'judgment_recorded',
    'human_review_recorded', 'accounting_posted', 'trial_finalized',
    'study_unblinded', 'report_published', 'study_cancelled'
  )),
  actor_principal_id uuid NOT NULL REFERENCES n4_13.principals(principal_id),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 16 AND 256),
  payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
  previous_event_digest bytea,
  event_digest bytea NOT NULL CHECK (octet_length(event_digest) = 32),
  occurred_at_utc timestamptz NOT NULL,
  stored_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (study_id, sequence),
  UNIQUE (study_id, idempotency_key),
  CHECK (previous_event_digest IS NULL OR octet_length(previous_event_digest) = 32),
  CHECK ((sequence = 0) = (previous_event_digest IS NULL))
);

CREATE TABLE n4_13.control_approvals (
  study_id uuid NOT NULL REFERENCES n4_13.studies(study_id),
  action text NOT NULL CHECK (action IN ('seal_benchmark', 'unblind', 'publish_report')),
  principal_id uuid NOT NULL REFERENCES n4_13.principals(principal_id),
  registration_digest bytea NOT NULL CHECK (octet_length(registration_digest) = 32),
  approved_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  consumed_by_event_id uuid UNIQUE REFERENCES n4_13.events(event_id),
  PRIMARY KEY (study_id, action, principal_id)
);

CREATE TABLE n4_13.outbox (
  outbox_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE REFERENCES n4_13.events(event_id),
  created_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at_utc timestamptz,
  delivery_attempts integer NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0)
);

CREATE INDEX events_study_sequence_idx ON n4_13.events (study_id, sequence DESC);
CREATE INDEX outbox_pending_idx ON n4_13.outbox (outbox_id) WHERE delivered_at_utc IS NULL;

CREATE VIEW n4_13.authenticated_principals WITH (security_invoker = false) AS
  SELECT principal_id, tenant_id, duty
  FROM n4_13.principals
  WHERE revoked_at_utc IS NULL;

ALTER TABLE n4_13.principals ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.studies ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.studies FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.events FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.control_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.control_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY principals_tenant_scope ON n4_13.principals
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY studies_tenant_scope ON n4_13.studies
  USING (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid);
CREATE POLICY events_tenant_scope ON n4_13.events
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = events.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = events.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));
CREATE POLICY approvals_tenant_scope ON n4_13.control_approvals
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = control_approvals.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = control_approvals.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));
CREATE POLICY outbox_tenant_scope ON n4_13.outbox
  USING (EXISTS (SELECT 1 FROM n4_13.events e JOIN n4_13.studies s USING (study_id)
    WHERE e.event_id = outbox.event_id AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.events e JOIN n4_13.studies s USING (study_id)
    WHERE e.event_id = outbox.event_id AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));

CREATE FUNCTION n4_13.reject_immutable_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'N4_13_IMMUTABLE_RECORD';
END;
$$;

CREATE TRIGGER events_immutable
BEFORE UPDATE OR DELETE ON n4_13.events
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

CREATE FUNCTION n4_13.reject_registration_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.registration_id IS DISTINCT FROM OLD.registration_id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.registration_digest IS DISTINCT FROM OLD.registration_digest
    OR NEW.registration IS DISTINCT FROM OLD.registration
    OR NEW.study_id IS DISTINCT FROM OLD.study_id
    OR NEW.registered_by IS DISTINCT FROM OLD.registered_by
    OR NEW.registered_at_utc IS DISTINCT FROM OLD.registered_at_utc THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'N4_13_REGISTRATION_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER studies_registration_immutable
BEFORE UPDATE ON n4_13.studies
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_registration_mutation();

REVOKE ALL ON ALL TABLES IN SCHEMA n4_13 FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA n4_13 FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA n4_13 FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON FUNCTIONS FROM PUBLIC;

COMMIT;
