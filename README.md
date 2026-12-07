# DSRT AI Noitra N4

Noitra N4 is the DSRT AI model-amplification system. It combines a deliberately simple chat experience with policy-controlled assessment, context preparation, planning, route selection, execution, evaluation, and accounting. The repository contains substantial production-oriented foundations, but the complete live model lifecycle is **not yet released**. Do not present fixture activity as a model response or claim a cost reduction without measured evidence.

## Current verified state

- Hosted Supabase project `moikmkmowvizespxikas` runs PostgreSQL 17.12 with **247 migrations**, through `20261204000043` (verified 5 Dec 2026).
- The latest strict-TLS hosted login check passed for the restricted web and worker roles and confirmed the owner workspace projection. The five required private Storage buckets were checked in the prior hosted setup audit.
- Docker Desktop is running. The Noitra app container is healthy and the verifier container is running; the app publishes only to loopback port 3001. The latest status endpoint check at `http://localhost:3001/api/v1/system/status` reports the database ready, worker available, and `modelExecutionAvailable=false` (`MODEL_EXECUTION_NOT_RELEASED`). Use `http://localhost:3001` as the app origin; `127.0.0.1:3000` is a different, old development origin and is rejected by same-origin checks. Do not start a second dev server while Docker is running: `npm run dev` now checks the configured app port and exits before building if Noitra or another service already owns it.
- The independent N4-13 lab runs separately on local PostgreSQL 17.11. Migration 007 is now applied there; its read-only audit verifies seven migration checksums, strict TLS, the restricted service login, forced tenant RLS, and immutable grade guards. No study or grade records exist, so this is schema/role qualification only.
- Supabase Auth redirect settings for port 3001 still need owner verification. Password recovery or email confirmation may not return to the app until `http://localhost:3001/auth/confirm` and `http://localhost:3001/auth/callback*` are allowed. The sign-in page now gives clearer guidance for known confirmation, password, and rate-limit errors; its current signed-out state does not prove the owner can authenticate.
- The hosted route audit found no approved executable provider route. The release gate correctly prevents model calls. A saved BYOK key and discovered account model still require model identity review, route authorization, adapter qualification, spending controls, settlement, and publication evidence.
- The latest root production build passed the migration/security guards, all workspace builds, Next.js optimized compilation, types, static generation, and tracing. The recursive workspace behavior suite passed 225 tests, and five isolated PostgreSQL 17 rollback qualifications passed. The local Docker image and app/verifier containers were also started. These checks do not qualify live provider execution or amplification benefit.
- Seven text-only SSE inference surfaces have implementation paths: OpenAI, Anthropic, Fireworks, xAI, Cohere, Mistral, and OpenRouter. These are source adapters, not production-qualified routes.
- Provider inference, a genuine amplified response, independent paired evaluation, and any cost reduction are **not yet demonstrated**. Keep the release gate closed and do not report simulated measurements as actual results.

The dated evidence and phase checklist are maintained in [BUILD_PLAN.md](BUILD_PLAN.md). Treat that file's newest section as current; older sections are historical snapshots.

The requirement traceability record is in [docs/requirements-traceability.md](docs/requirements-traceability.md), and the phase summary is in [docs/BUILD_CHECKLIST.md](docs/BUILD_CHECKLIST.md). The latest hosted schema deployment was limited to the two qualified evaluated-publication migrations; the model-send gate and Auth configuration were unchanged.

## Prerequisites

- Node.js `24.18.0` (pinned in `.node-version` and `.nvmrc`)
- pnpm `10.34.9` (pinned in `package.json`)
- Git
- Docker Desktop with its Linux engine for local Supabase
- A Supabase project for hosted sign-in, workspace data, and private Storage

## Local setup

1. Install the pinned dependencies:

   ```powershell
   corepack prepare pnpm@10.34.9 --activate
   pnpm install --frozen-lockfile
   ```

2. Copy `.env.example` to `.env` and `.env.worker.example` to `.env.worker`. Keep credentials in these ignored files. Never put service-role keys in a `NEXT_PUBLIC_*` variable or paste secrets into chat. For the local Docker profile, set `NOITRA_DOCKER_DNS_SERVER` to a resolver IP reachable from Docker if Docker Desktop's embedded DNS cannot resolve Supabase; on Windows, `Get-DnsClientServerAddress` shows the configured resolver addresses.

3. Fill the Supabase URL and publishable key, web and worker restricted database URLs, Storage broker configuration, and strict-TLS CA path as documented in [the hosted login guide](docs/setup/supabase-application-logins.md). Use the project’s existing private buckets; the current hosted project has all five configured.

4. Check the hosted connections and Storage configuration:

   ```powershell
   pnpm db:check-hosted-logins
   pnpm db:check-hosted-storage-buckets
   pnpm db:audit-hosted-route-registry
   pnpm db:audit-hosted-execution-settlement
   ```

5. Start the local fixture interface and worker together:

   ```powershell
   pnpm dev:fixture
   ```

   Open `http://localhost:3001`. Use **Create an account** if you do not have an account; confirm the email before signing in. If you already have an account but forgot its password, choose **Forgot your password?** on the sign-in screen and follow the email link in the same browser. Supabase Auth must allow `http://localhost:3001/auth/confirm` and `http://localhost:3001/auth/callback*`. The sign-in and workspace pages rely on the connected Supabase Auth project and database. The launcher keeps Next.js development output and temporary files under `C:\Users\jisum\Documents\Codex\noitra-runtime-cache`, outside the repository. Set `NOITRA_CODEX_CACHE_DIR` to select a different external location. It refuses an occupied port and runs with model execution disabled.

For the hosted-Supabase live profile, ensure `.env` explicitly has `NOITRA_PRODUCT_PROFILE=live`, `NOITRA_EXECUTION_PROFILE=live`, and `NOITRA_WORK_BYOK_PROFILE=enabled`; `.env.worker` must use the live product/execution profile while keeping `NOITRA_MODEL_EXECUTION_PROFILE=disabled`. Build first with `pnpm build`, then run the production profile from a terminal on the same desktop where you will open the app:

```powershell
pnpm start:live
```

The production launcher serves the prebuilt web app and worker, keeps temporary files outside the repository, and refuses to start if required live settings are missing. Open `http://localhost:3001/sign-in` and leave the terminal running. This canonical host matches `APP_ORIGIN` so confirmation and recovery cookies use one browser origin. It does not enable model execution.

For development with the hosted-Supabase live profile, use an isolated port/cache pair:

```powershell
$env:PORT='3120'
$env:NOITRA_NEXT_DEV_DIST_DIR='.next-dev-fixture'
$env:NOITRA_CODEX_CACHE_DIR='C:\Users\jisum\Documents\Codex\noitra-runtime-cache'
$env:NOITRA_STORAGE_BROKER_PORT='45120'
pnpm dev:live
```

Open `http://127.0.0.1:3120/sign-in` and leave the terminal open. The app's email-confirmation and password-recovery callbacks use `APP_ORIGIN`; Supabase Auth must allow `http://localhost:3001/auth/confirm` and `http://localhost:3001/auth/callback*` (or the matching origin when using another port). If the terminal listener is not reachable from desktop Chrome, use the loopback-only Docker profile instead:

```powershell
pnpm dev:live:docker
```

   It serves `http://localhost:3001/sign-in` when Docker is healthy. Before relying on signup confirmation or password recovery, Supabase Auth must allow `http://localhost:3001/auth/confirm` and `http://localhost:3001/auth/callback*`; verify these settings in the hosted dashboard. Docker publishes only to host loopback, mounts `.env`, `.env.worker`, and the strict-TLS CA read-only, and keeps runtime cache data in the external Codex cache. Docker marks the app healthy only after the live status endpoint reports database and worker readiness with model execution disabled. This profile still refuses model inference until route authorization and global release qualifications pass. Do not replay migrations manually in the SQL Editor. As of 7 Dec 2026, hosted Supabase is at 270 migrations through `20261207000005_owner_account_model_lifecycle_authority.sql`. For future schema changes, review and qualify the exact pending files, inspect the Supabase CLI dry run, and use the repository’s guarded migration workflow.

## BYOK setup and release boundary

Provider keys are verified against provider model-list endpoints and stored through the server-side credential path; the browser does not retain the key. Account-listed models do not automatically become executable Noitra routes. A workspace owner must review the source-bound model identity set and add a provider key. Route authority, credential entitlement, policy, tariff, exact endpoint, data-class permission, one-use send permits, cancellation/recovery, settlement, and result publication must also qualify before any task text can be sent to a provider.

The current UI supports identity review and provider-key configuration, but **the hosted project has no approved executable routes**. Use the app for account and setup work; model inference and raw-versus-amplified comparisons remain unavailable until the release evidence is complete. The global `MODEL_EXECUTION_RELEASED_V1` gate remains closed.

## Development checks

```powershell
pnpm db:check-migrations
pnpm typecheck
pnpm lint
pnpm build
```

These checks cover migration naming and safety guards, workspace TypeScript, web lint, compilation, and production route generation. They do not replace runtime security qualification, provider conformance, independently evaluated quality results, billing reconciliation, or deployment monitoring.

## Repository layout

- `apps/web`: Next.js chat, authentication, settings, and HTTP boundary.
- `apps/worker`: leased queue consumers, isolated Storage broker, routing, credential, execution, and evaluation components.
- `packages/contracts`: strict versioned API and execution schemas.
- `packages/admission`: canonical JSON, request bounds, and integrity digests.
- `packages/persistence`: separate web and worker database pools.
- `packages/planning`, `packages/execution`, `packages/evaluation`: bounded routing, provider protocol, and evidence/accounting logic.
- `supabase/migrations`: ordered schema, policy, privilege, and RPC changes.
- `docs/`: architecture, qualification evidence, operator procedures, and requirements traceability.


