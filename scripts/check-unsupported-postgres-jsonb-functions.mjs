import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const migrationDirectory = fileURLToPath(new URL("../supabase/migrations/", import.meta.url));
const files = (await readdir(migrationDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".sql"))
  .map((entry) => entry.name)
  .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);

const unsupportedCalls = [
  ["jsonb_object_length", /\bjsonb_object_length\s*\(/giu],
];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/--[^\r\n]*/gu, " ");
}

const errors = [];
for (const file of files) {
  const sql = stripComments(await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8"));
  for (const [functionName, pattern] of unsupportedCalls) {
    if (pattern.test(sql)) {
      errors.push(`${file}: ${functionName} is not provided by PostgreSQL; use supported JSONB key-set operators.`);
    }
    pattern.lastIndex = 0;
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`PostgreSQL migration compatibility error: ${error}`);
  process.exitCode = 1;
} else {
  console.info(`Verified ${files.length} migrations avoid known unsupported JSONB function calls.`);
}
