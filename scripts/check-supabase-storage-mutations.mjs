import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const migrationDirectory = fileURLToPath(new URL("../supabase/migrations/", import.meta.url));
const files = (await readdir(migrationDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".sql"))
  .map((entry) => entry.name)
  .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);

const storageRelation = '(?:"storage"|storage)\\s*\\.\\s*(?:"[^"]+"|[a-z_][a-z0-9_$]*)';
const rules = [
  ["CREATE TABLE", new RegExp(`\\bcreate\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?${storageRelation}`, "i")],
  ["ALTER TABLE", new RegExp(`\\balter\\s+table\\s+(?:only\\s+)?${storageRelation}`, "i")],
  ["DROP TABLE", new RegExp(`\\bdrop\\s+table\\s+(?:if\\s+exists\\s+)?${storageRelation}`, "i")],
  ["INSERT", new RegExp(`\\binsert\\s+into\\s+${storageRelation}`, "i")],
  ["UPDATE", new RegExp(`\\bupdate\\s+${storageRelation}`, "i")],
  ["DELETE", new RegExp(`\\bdelete\\s+from\\s+${storageRelation}`, "i")],
  ["MERGE", new RegExp(`\\bmerge\\s+into\\s+${storageRelation}`, "i")],
  ["TRUNCATE", new RegExp(`\\btruncate\\s+(?:table\\s+)?${storageRelation}`, "i")],
  ["CREATE POLICY", new RegExp(`\\bcreate\\s+policy\\b[^;]*?\\bon\\s+${storageRelation}`, "i")],
  ["ALTER POLICY", new RegExp(`\\balter\\s+policy\\b[^;]*?\\bon\\s+${storageRelation}`, "i")],
  ["DROP POLICY", new RegExp(`\\bdrop\\s+policy\\b[^;]*?\\bon\\s+${storageRelation}`, "i")],
  ["GRANT/REVOKE", new RegExp(`\\b(?:grant|revoke)\\b[^;]*?\\bon\\s+(?:table\\s+)?${storageRelation}`, "i")],
];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/--[^\r\n]*/gu, " ");
}

const errors = [];
for (const file of files) {
  const sql = stripComments(await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8"));
  for (const [operation, pattern] of rules) {
    if (pattern.test(sql)) errors.push(`${file}: ${operation} against the Supabase-managed storage schema is not allowed; use the Storage API or Dashboard.`);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`Storage migration error: ${error}`);
  process.exitCode = 1;
} else {
  console.info(`Verified ${files.length} migrations do not mutate the Supabase-managed storage schema.`);
}
