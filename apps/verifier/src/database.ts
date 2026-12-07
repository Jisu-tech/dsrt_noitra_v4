import { closeDatabases, database } from "@noitra/persistence";
export type EvaluationVerifierQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{
  assessment?: unknown;
  key?: unknown;
  secret?: unknown;
  policy?: unknown;
  configs?: unknown;
  source?: unknown;
  value?: unknown;
  job?: unknown;
  lease?: unknown;
  deferred?: unknown;
}> }>;

/** Use only from the separately deployed verifier with noitra_verifier_login. */
export const verifierDatabaseQueryV1: EvaluationVerifierQueryV1 = async (sql, values) => {
  const result = await database("verifier").query(sql, [...values]);
  return { rows: result.rows as Array<{
    assessment?: unknown;
    key?: unknown;
    secret?: unknown;
    policy?: unknown;
    configs?: unknown;
    source?: unknown;
    value?: unknown;
    job?: unknown;
    lease?: unknown;
    deferred?: unknown;
  }> };
};

export { closeVerifierDatabaseV1 };

async function closeVerifierDatabaseV1(): Promise<void> {
  await closeDatabases();
}
