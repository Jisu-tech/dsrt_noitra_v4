BEGIN;

ALTER TABLE n4_13.trial_attempts ADD COLUMN claim_request_id uuid;
UPDATE n4_13.trial_attempts SET claim_request_id = attempt_id WHERE claim_request_id IS NULL;
ALTER TABLE n4_13.trial_attempts ALTER COLUMN claim_request_id SET NOT NULL;
CREATE UNIQUE INDEX trial_attempts_claim_request_idx
  ON n4_13.trial_attempts (deployment_identity, claim_request_id);

CREATE TABLE n4_13.machine_events (
  machine_event_id uuid PRIMARY KEY,
  study_id uuid NOT NULL REFERENCES n4_13.studies(study_id),
  attempt_id uuid NOT NULL REFERENCES n4_13.trial_attempts(attempt_id),
  event_type text NOT NULL CHECK (event_type IN (
    'trial_leased', 'trial_lease_expired', 'trial_generation_succeeded', 'trial_generation_failed'
  )),
  stage text NOT NULL CHECK (stage = 'generation'),
  deployment_identity text NOT NULL CHECK (length(deployment_identity) BETWEEN 1 AND 128),
  fence bigint NOT NULL CHECK (fence > 0),
  payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
  event_digest bytea NOT NULL CHECK (octet_length(event_digest) = 32),
  occurred_at_utc timestamptz NOT NULL,
  stored_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (attempt_id, event_type)
);

CREATE TABLE n4_13.machine_outbox (
  outbox_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  machine_event_id uuid NOT NULL UNIQUE REFERENCES n4_13.machine_events(machine_event_id),
  created_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at_utc timestamptz,
  delivery_attempts integer NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0)
);

CREATE INDEX machine_events_study_time_idx ON n4_13.machine_events (study_id, occurred_at_utc, machine_event_id);
CREATE INDEX machine_outbox_pending_idx ON n4_13.machine_outbox (outbox_id) WHERE delivered_at_utc IS NULL;

ALTER TABLE n4_13.machine_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.machine_events FORCE ROW LEVEL SECURITY;
ALTER TABLE n4_13.machine_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.machine_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY machine_events_tenant_scope ON n4_13.machine_events
  USING (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = machine_events.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.studies s WHERE s.study_id = machine_events.study_id
    AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));
CREATE POLICY machine_outbox_tenant_scope ON n4_13.machine_outbox
  USING (EXISTS (SELECT 1 FROM n4_13.machine_events e JOIN n4_13.studies s USING (study_id)
    WHERE e.machine_event_id = machine_outbox.machine_event_id
      AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM n4_13.machine_events e JOIN n4_13.studies s USING (study_id)
    WHERE e.machine_event_id = machine_outbox.machine_event_id
      AND s.tenant_id = NULLIF(current_setting('n4_13.tenant_id', true), '')::uuid));

CREATE TRIGGER machine_events_immutable
BEFORE UPDATE OR DELETE ON n4_13.machine_events
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_immutable_mutation();

REVOKE ALL ON n4_13.machine_events, n4_13.machine_outbox FROM PUBLIC;
GRANT SELECT, INSERT ON n4_13.machine_events TO noitra_n4_13_service;
GRANT SELECT, INSERT, UPDATE ON n4_13.machine_outbox TO noitra_n4_13_service;
GRANT USAGE, SELECT ON SEQUENCE n4_13.machine_outbox_outbox_id_seq TO noitra_n4_13_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON SEQUENCES FROM PUBLIC;

COMMIT;
