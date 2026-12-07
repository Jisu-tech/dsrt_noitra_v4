BEGIN;

ALTER TABLE n4_13.deployment_identities
  ADD CONSTRAINT deployment_identities_stage_name_unique UNIQUE (stage, deployment_identity);

CREATE TABLE n4_13.deployment_authentications (
  auth_user_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  stage text NOT NULL,
  deployment_identity text NOT NULL,
  activated_at_utc timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at_utc timestamptz,
  FOREIGN KEY (stage, deployment_identity)
    REFERENCES n4_13.deployment_identities(stage, deployment_identity),
  CHECK (revoked_at_utc IS NULL OR revoked_at_utc >= activated_at_utc)
);

CREATE UNIQUE INDEX deployment_authentications_tenant_stage_active_idx
  ON n4_13.deployment_authentications (tenant_id, stage) WHERE revoked_at_utc IS NULL;
CREATE INDEX deployment_authentications_identity_idx
  ON n4_13.deployment_authentications (stage, deployment_identity) WHERE revoked_at_utc IS NULL;

ALTER TABLE n4_13.deployment_authentications ENABLE ROW LEVEL SECURITY;
ALTER TABLE n4_13.deployment_authentications FORCE ROW LEVEL SECURITY;
CREATE POLICY deployment_authentications_subject_scope ON n4_13.deployment_authentications
  USING (auth_user_id = NULLIF(current_setting('n4_13.auth_user_id', true), '')::uuid)
  WITH CHECK (auth_user_id = NULLIF(current_setting('n4_13.auth_user_id', true), '')::uuid);

CREATE FUNCTION n4_13.reject_human_machine_identity_overlap()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  subject_id uuid;
BEGIN
  subject_id := CASE WHEN TG_TABLE_NAME = 'principals' THEN NEW.principal_id ELSE NEW.auth_user_id END;
  PERFORM pg_advisory_xact_lock(hashtextextended(subject_id::text, 13014));
  IF TG_TABLE_NAME = 'principals' THEN
    IF EXISTS (SELECT 1 FROM n4_13.deployment_authentications WHERE auth_user_id = subject_id) THEN
      RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'N4_13_HUMAN_MACHINE_IDENTITY_OVERLAP';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM n4_13.principals WHERE principal_id = subject_id) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'N4_13_HUMAN_MACHINE_IDENTITY_OVERLAP';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER deployment_authentication_identity_separation
BEFORE INSERT OR UPDATE OF auth_user_id ON n4_13.deployment_authentications
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_human_machine_identity_overlap();
CREATE TRIGGER principal_identity_separation
BEFORE INSERT OR UPDATE OF principal_id ON n4_13.principals
FOR EACH ROW EXECUTE FUNCTION n4_13.reject_human_machine_identity_overlap();

REVOKE ALL ON n4_13.deployment_authentications FROM PUBLIC;
GRANT SELECT ON n4_13.deployment_authentications TO noitra_n4_13_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA n4_13 REVOKE ALL ON TABLES FROM PUBLIC;

COMMIT;
