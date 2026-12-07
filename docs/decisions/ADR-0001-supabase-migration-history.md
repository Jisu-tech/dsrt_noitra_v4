# ADR-0001: Supabase migration history and source numbering

**Status:** Proposed; owner review required before applying migrations to a shared or production database  
**Date:** 20 November 2026

## Context

The Supabase CLI expects migration files in `<timestamp>_<name>.sql` form and compares migration timestamps with database history. The repository initially used four-digit prefixes. Supabase's local Docker database is not reachable in this environment, and no remote project is linked in this checkout. The owner confirmed the target project is new and empty and intends to apply the current files through SQL Editor.

The engineering documents also reuse logical migration numbers: N4-02 already occupies local implementation slots through 0014, while N4-03 specifies 0010–0012, N4-04 specifies 0013–0016, N4-05 specifies 0017–0019, and the N4-06 provider registry specifies 0020–0023.

## Decision proposal

1. Use monotonically increasing 14-digit UTC timestamps as the Supabase migration identifiers. Preserve the source logical identifier in the filename suffix when implementing a document's migration.
2. Keep the current 14 migrations in their existing order and preserve their SQL contents. Their timestamped filenames begin at `20261120000001` and end at `20261120000014`.
3. Map the next source migrations to local timestamp order as follows:

| Source logical migration | Proposed local filename |
| --- | --- |
| N4-03 `0010_assessment_policies` | `20261120000015_0010_assessment_policies.sql` |
| N4-03 `0011_assessment_stage` | `20261120000016_0011_assessment_stage.sql` |
| N4-03 `0012_assessment_integration` | `20261120000017_0012_assessment_integration.sql` |
| N4-04 `0013_context_sources` | `20261120000018_0013_context_sources.sql` |
| N4-04 `0014_history_and_memory` | `20261120000019_0014_history_and_memory.sql` |
| N4-04 `0015_context_packs` | `20261120000020_0015_context_packs.sql` |
| N4-04 `0016_context_commands` | `20261120000021_0016_context_commands.sql` |
| N4-05 `0017_planning_catalog` | `20261120000022_0017_planning_catalog.sql` |
| N4-05 `0018_planning_results` | `20261120000023_0018_planning_results.sql` |
| N4-05 `0019_planning_commands` | `20261120000024_0019_planning_commands.sql` |
| N4-06 registry `0020_registry_observations` | `20261120000025_0020_registry_observations.sql` |
| N4-06 registry `0021_registry_revisions` | `20261120000026_0021_registry_revisions.sql` |
| N4-06 registry `0022_registry_access` | `20261120000027_0022_registry_access.sql` |
| N4-06 registry `0023_registry_publication` | `20261120000028_0023_registry_publication.sql` |

These names are a local sequencing proposal, not approval of the underlying database schema. The N4-06 reasoning proposal and the draft E2-04 database contract remain subject to the authority review recorded in `BUILD_PLAN.md`.

## Consequences and controls

- Do not reuse or renumber a timestamp after that migration has been applied anywhere.
- Before shared or production use, first inspect any existing Supabase project's migration history. If any old files were applied remotely, stop and reconcile the old names with the applied history; do not treat the timestamp rename as a deployable forward migration. Then review the complete chain, obtain the owner's source/schema decisions, and validate clean install plus upgrade paths on real PostgreSQL/Supabase.
- The source logical IDs stay traceable in suffixes and the requirement matrix; only the Supabase timestamp controls application order.
- A local CLI check currently stops at a refused connection to `127.0.0.1:54322`; migration syntax and grants remain runtime-unqualified. External project history is unknown.

## Evidence

- [Supabase local migration guide](https://supabase.com/docs/guides/local-development/database-migrations) specifies timestamped migration filenames.
- The N4-03, N4-04, N4-05, and N4-06 registry migration tables are recorded in the Drive source authority register in `BUILD_PLAN.md`.
- Proposed registry migration files `20261120000025_0020_registry_observations.sql` through `20261120000028_0023_registry_publication.sql` are authored against the existing N4-01 catalog tables. They remain unapplied and have not been qualified against PostgreSQL/Supabase; the preceding local migration slots 0010–0019 are still absent.
- SHA-256 hashes for all 14 SQL files matched the pre-rename external verification copy after the filename normalization.
