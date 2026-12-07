import type { Pool } from "pg";

const REAPER_BATCH_SIZE = 100;

/** Expire bounded stale Vault lease metadata; this never reads or returns secrets. */
export async function reapExpiredExecutionCredentialLeasesV1(pool: Pick<Pool, "query">): Promise<number> {
  const result = await pool.query<{ expired: number }>(
    "select private.expire_execution_vault_credential_leases_v1($1::integer) as expired",
    [REAPER_BATCH_SIZE],
  );
  const expired = result.rows[0]?.expired;
  if (typeof expired !== "number" || !Number.isInteger(expired) || expired < 0 || expired > REAPER_BATCH_SIZE) {
    throw new Error("EXECUTION_CREDENTIAL_REAPER_RECEIPT_INVALID");
  }
  return expired;
}
