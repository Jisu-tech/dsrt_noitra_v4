import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function filesUnder(directory, extensions) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(filename, extensions));
    else if (extensions.has(path.extname(entry.name))) files.push(filename);
  }
  return files;
}

async function sourceText(files) {
  return (await Promise.all(files.map((filename) => readFile(filename, "utf8")))).join("\n");
}

const workerFiles = await filesUnder(path.join(root, "apps", "worker", "src"), new Set([".ts", ".tsx"]));
const migrationFiles = await filesUnder(path.join(root, "supabase", "migrations"), new Set([".sql"]));
const [workerSource, migrationSource] = await Promise.all([
  sourceText(workerFiles),
  sourceText(migrationFiles),
]);

const calledRpcs = new Set([...workerSource.matchAll(/\bprivate\.([a-z][a-z0-9_]*)\s*\(/gi)]
  .map((match) => match[1].toLowerCase()));
const definedRpcs = new Set([...migrationSource.matchAll(/\bcreate\s+(?:or\s+replace\s+)?function\s+private\.([a-z][a-z0-9_]*)\s*\(/gi)]
  .map((match) => match[1].toLowerCase()));
const missing = [...calledRpcs].filter((name) => !definedRpcs.has(name)).sort();

if (missing.length) {
  console.error(`Worker SQL RPC contract check failed: ${missing.length} referenced private RPC(s) have no migration definition.`);
  for (const name of missing) console.error(`  private.${name}`);
  process.exitCode = 1;
} else {
  console.info(`Verified migration definitions for all ${calledRpcs.size} worker private RPC names.`);
}
