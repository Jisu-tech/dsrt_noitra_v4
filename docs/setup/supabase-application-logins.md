# Supabase application database logins

This setup is for a private development/preview project only after the approved migration sequence has completed and its grants have been qualified. It is not a recovery step for a failed migration. Keep the project private; the current runtime is fixture-only and refuses production mode.

The application expects two distinct database logins:

- `noitra_web_login` for the web API, inheriting only the capabilities granted to `noitra_web`.
- `noitra_worker_login` for the worker, inheriting only the capabilities granted to `noitra_worker`.

Do not use the project `postgres`, `service_role`, or a Supabase secret key as either application credential. Generate different random passwords for the two logins, keep them in a password manager, and never commit them or place them in `NEXT_PUBLIC_*` variables. Supabase documents custom database roles and recommends creating a separate user for each service; PostgreSQL 17 supports per-membership `INHERIT` and `SET` options. [Supabase role documentation](https://supabase.com/docs/guides/database/postgres/roles), [PostgreSQL 17 `GRANT`](https://www.postgresql.org/docs/17/sql-grant.html).

## Create the logins after migration qualification

Replace each password placeholder with a separately generated password before running this SQL as the project database administrator. Do not save the filled-in SQL in the repository.

```sql
create role noitra_web_login
  login inherit password '<GENERATED_WEB_DATABASE_PASSWORD>';
create role noitra_worker_login
  login inherit password '<GENERATED_WORKER_DATABASE_PASSWORD>';

grant noitra_web to noitra_web_login with inherit true, set false;
grant noitra_worker to noitra_worker_login with inherit true, set false;
```

If either login already exists, stop and inspect its current attributes and memberships before changing it. Do not blindly rerun these statements or reset an existing password.

`INHERIT TRUE` lets each login call routines granted to its capability role without changing `current_user`. `SET FALSE` prevents the application from switching into the capability role. The login roles must not receive `BYPASSRLS`, `CREATEROLE`, `SUPERUSER`, `ADMIN OPTION`, or membership in each other's capability role.

## Verify permissions

Run this as the administrator after creating the roles. Each schema/function capability should be `true`; each `can_set_capability_role` and `web_direct_run_table_read` value should be `false`.

```sql
select
  has_schema_privilege('noitra_web_login', 'private', 'usage') as web_private_schema_usage,
  has_function_privilege('noitra_web_login', 'private.get_entry(uuid,uuid)', 'execute') as can_read_entry,
  has_function_privilege('noitra_web_login', 'private.get_run(uuid,uuid,uuid)', 'execute') as can_read_run,
  has_function_privilege('noitra_web_login', 'private.create_work_quote(uuid,uuid,jsonb,text,text)', 'execute') as can_quote_work,
  has_function_privilege('noitra_web_login', 'private.admit_fixture_work(uuid,uuid,jsonb,uuid,text,text,text,text)', 'execute') as can_admit_fixture_work,
  pg_has_role('noitra_web_login', 'noitra_web', 'SET') as web_can_set_capability_role,
  has_table_privilege('noitra_web_login', 'public.runs', 'select') as web_direct_run_table_read,
  has_schema_privilege('noitra_worker_login', 'private', 'usage') as worker_private_schema_usage,
  has_function_privilege('noitra_worker_login', 'private.claim_fixture_job(uuid,integer)', 'execute') as worker_can_claim_fixture,
  has_function_privilege('noitra_worker_login', 'private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint)', 'execute') as worker_can_complete_fixture,
  pg_has_role('noitra_worker_login', 'noitra_worker', 'SET') as worker_can_set_capability_role;
```

Add worker intake routine checks only after the specific intake migration signatures have been qualified. This check proves catalog ACLs only; it does not prove tenant isolation, RLS behavior, transaction safety, or correct worker operation.

## Configure connection strings

Copy the endpoint, port, pooler mode, and username exactly from the Supabase Dashboard’s **Connect** dialog. Put the web connection string in ignored `.env` as `WEB_DATABASE_URL`; it must use `noitra_web_login`. Put the worker connection string in ignored `.env.worker` as `WORKER_DATABASE_URL`; it must use `noitra_worker_login`. Never copy the project `postgres` URL into either application variable. With Supabase’s shared pooler, the username includes the project reference (`[ROLE].[PROJECT-REF]`); use the dashboard value rather than assembling the host or username. For long-lived Node connection pools, use Direct when its hostname resolves and the network supports it. If the direct hostname does not resolve or the host is IPv4-only, use the Session Pooler URL shown by Supabase Connect. Use Transaction Pooler for short-lived/serverless connections only when the runtime and driver support its constraints. [Supabase connection documentation](https://supabase.com/docs/guides/database/connecting-to-postgres).

The web login screen also requires PostgreSQL. A successful email/password sign-in followed by “Workspace database connection failed” means Auth succeeded and the app’s server-side PostgreSQL lookup failed. Check the server log’s request reference and sanitized network/database code. For `ENOTFOUND`, copy the exact Session Pooler endpoint from Supabase Connect into `WEB_DATABASE_URL`; keep the role as `noitra_web_login` and keep its password private. The worker separately requires `noitra_worker_login`; a `postgres` username in `.env.worker` is invalid for the worker application.
The application pools apply bounded PostgreSQL statement, lock, idle-transaction, connection-acquisition, and idle-connection timeouts. The defaults are 10 seconds for statements, 2 seconds for locks, 15 seconds for idle transactions, 5 seconds for connection acquisition, and 30 seconds for idle connections. The default maximum is 8 web connections and 4 worker connections **per process**. Set `NOITRA_WEB_DB_POOL_MAX` and `NOITRA_WORKER_DB_POOL_MAX` for the target host and replica count; the maximum allowed value is 24 per process. The shared timeout variables are configurable within validated bounds and must be the same in `.env` and `.env.worker`. Calculate aggregate connections across all application replicas before deployment; these defaults are not a statement of the project's available connection capacity. Pool and timeout values do not replace database statement-level policy or production load qualification.

The local-only `scripts/provision-local.mjs` provisions these roles for loopback Supabase. It deliberately rejects remote database URLs and must not be used against the hosted project. Do not deploy the current fixture runtime to production; production requires the approved durable orchestration, live credential brokerage, provider settlement, independent evaluation, and release gates listed in `BUILD_PLAN.md`.
