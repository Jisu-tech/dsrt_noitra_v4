# BYOK route review queue

Provider model discovery confirms only that a model appears in the user's provider account. It does not approve an endpoint, adapter, model identity, capability limit, tariff, policy, credential entitlement, or route. A route-review request never authorizes inference by itself.

After qualifying and applying migration 164, operators can inspect pending requests with:

```powershell
pnpm db:list-byok-route-reviews
```

The migration can be qualified and applied with `pnpm db:qualify-hosted-byok-route-review-queue` and `pnpm db:push-hosted-byok-route-review-queue`. The push command performs a dry run and proceeds only when the exact expected migration is the sole pending item. It skips Vault synchronization, disables CLI telemetry/update checks, stores CLI state under the Codex cache directory, and then checks the hosted ledger, RPC grants, strict-TLS connection, and a read-only queue call.

The queue command requires `SUPABASE_PROJECT_REF`, matching `NOITRA_HOSTED_PROJECT_REF`, `SUPABASE_DB_ADMIN_URL`, and `NOITRA_DB_SSL_CA_FILE` in the ignored local `.env`. It checks the hosted PostgreSQL identity and project target and uses strict TLS. Supabase rejected `SET ROLE noitra_registry_operator` for the configured admin login, so this internal command invokes the dedicated read-only RPC directly as `postgres` inside a read-only transaction. The RPC remains separately granted to `noitra_registry_operator` for a future dedicated operator login; web, worker, and authenticated app roles cannot execute it. The command outputs request identifiers, provider/model IDs, the current credential epoch, and one of these outcomes:

- `available`: a current execution route already passes the same route-authority checks used by the model picker.
- `credential_stale`: the request's key was revoked, rotated, or is no longer provider-verified.
- `account_model_unavailable`: the provider account no longer reports the requested model as active.
- `registry_review_required`: no current executable route exists; registry evidence and policy approval still need review.

Results are paginated in stable `(requestedAtUtc, requestId)` order. Use `--limit` (1–100) and pass both cursor values from `nextCursor` on a subsequent invocation:

```powershell
pnpm db:list-byok-route-reviews --limit 25 --after-requested-at "<requestedAtUtc>" --after-request-id "<requestId>"
```

This command is read-only and intentionally does not populate registry data, approve a request, grant entitlement, enable a route, or send provider traffic. Migration 165 adds `private.issue_byok_credential_entitlement_v1`, which can issue a short-lived entitlement only after a request matches a complete, currently published evidence chain. It does not create that evidence chain. Route publication still requires official source evidence, a verified adapter and capability profile, current pricing and charge rules, an approved policy, and the existing immutable binding publisher. No provider values should be guessed or copied from an account's model list.

OpenRouter is registered separately as an aggregator and its account catalog is available through BYOK discovery. A model listed by OpenRouter does not inherit the upstream provider's route approval; endpoint/provider selection, fallback behavior, capability, price, policy, and entitlement must each be verified for the OpenRouter route itself. See the official [OpenRouter model-list API](https://openrouter.ai/docs/api/api-reference/models/get-models) and [current API-key endpoint](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key).
