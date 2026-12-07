BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'noitra_n4_13_service') THEN
    CREATE ROLE noitra_n4_13_service
      NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'noitra_n4_13_service'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'N4_13_SERVICE_GROUP_ROLE_UNSAFE';
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA n4_13 TO noitra_n4_13_service;
GRANT SELECT ON n4_13.principals, n4_13.authenticated_principals,
  n4_13.deployment_identities TO noitra_n4_13_service;
GRANT SELECT, INSERT, UPDATE ON n4_13.studies TO noitra_n4_13_service;
GRANT SELECT, INSERT ON n4_13.events TO noitra_n4_13_service;
GRANT SELECT, INSERT, UPDATE ON n4_13.control_approvals TO noitra_n4_13_service;
GRANT SELECT, INSERT, UPDATE ON n4_13.outbox TO noitra_n4_13_service;
GRANT USAGE, SELECT ON SEQUENCE n4_13.outbox_outbox_id_seq TO noitra_n4_13_service;

COMMIT;
