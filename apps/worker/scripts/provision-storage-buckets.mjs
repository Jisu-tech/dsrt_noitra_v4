import { createClient } from "@supabase/supabase-js";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const configPath = fileURLToPath(new URL("../../../supabase/config.toml", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const config = await readFile(configPath, "utf8");
const envPath = fileURLToPath(new URL("../../../.env.worker", import.meta.url));
try {
  const fileEnv = parseEnv(await readFile(envPath, "utf8"));
  for (const [key, value] of Object.entries(fileEnv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
} catch (error) {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
}

function sizeInBytes(value, bucketId) {
  const match = /^(\d+)(B|KiB|MiB|GiB|KB|MB|GB)$/i.exec(value);
  if (!match) throw new Error(`BUCKET_SIZE_INVALID: ${bucketId}`);
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const scale = unit === "b" ? 1 : unit === "kib" ? 1024 : unit === "mib" ? 1024 ** 2
    : unit === "gib" ? 1024 ** 3 : unit === "kb" ? 1000 : unit === "mb" ? 1000 ** 2 : 1000 ** 3;
  const bytes = amount * scale;
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error(`BUCKET_SIZE_INVALID: ${bucketId}`);
  return bytes;
}

function parseBuckets(toml) {
  const buckets = [];
  let current = null;
  for (const line of toml.split(/\r?\n/)) {
    const section = /^\[storage\.buckets\.([a-z0-9][a-z0-9_-]*)\]$/.exec(line.trim());
    if (section) {
      if (current) buckets.push(current);
      current = { id: section[1], public: undefined, fileSizeLimit: undefined };
      continue;
    }
    if (/^\[/.test(line.trim()) && current) {
      buckets.push(current);
      current = null;
    }
    if (!current) continue;
    const publicSetting = /^public\s*=\s*(true|false)\s*(?:#.*)?$/i.exec(line.trim());
    if (publicSetting) current.public = publicSetting[1].toLowerCase() === "true";
    const sizeSetting = /^file_size_limit\s*=\s*"([^"]+)"\s*(?:#.*)?$/i.exec(line.trim());
    if (sizeSetting) current.fileSizeLimit = sizeInBytes(sizeSetting[1], current.id);
    const mimeSetting = /^allowed_mime_types\s*=\s*(\[[^\]]*\])\s*(?:#.*)?$/i.exec(line.trim());
    if (mimeSetting) {
      try {
        const mimeTypes = JSON.parse(mimeSetting[1]);
        if (!Array.isArray(mimeTypes) || mimeTypes.some((item) => typeof item !== "string")) throw new Error();
        current.allowedMimeTypes = mimeTypes;
      } catch {
        throw new Error(`BUCKET_MIME_TYPES_INVALID: ${current.id}`);
      }
    }
  }
  if (current) buckets.push(current);
  if (buckets.length === 0 || buckets.some((bucket) => bucket.public === undefined || bucket.fileSizeLimit === undefined)) {
    throw new Error("BUCKET_CONFIGURATION_INVALID: every configured bucket needs public and file_size_limit settings");
  }
  return buckets;
}

const buckets = parseBuckets(config);
const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const localTarget = args.includes("--local");
const requestedIds = args.filter((argument) => argument !== "--check" && argument !== "--local");
const allowedIds = new Set(buckets.map((bucket) => bucket.id));
if (requestedIds.some((id) => !allowedIds.has(id)) || new Set(requestedIds).size !== requestedIds.length) {
  throw new Error("BUCKET_SELECTION_INVALID: select unique IDs from supabase/config.toml");
}
const selectedBuckets = requestedIds.length === 0
  ? buckets
  : buckets.filter((bucket) => requestedIds.includes(bucket.id));
if (checkOnly) {
  for (const bucket of selectedBuckets) {
    process.stdout.write(`${bucket.id}: public=${bucket.public}, file_size_limit=${bucket.fileSizeLimit} bytes\n`);
  }
  process.stdout.write(`validated ${buckets.length} configured storage bucket(s)\n`);
  process.exit(0);
}

const localProjectId = /^project_id\s*=\s*"([a-zA-Z0-9_-]+)"/mu.exec(config)?.[1];
if (localTarget && (!localProjectId || requestedIds.length === 0)) {
  throw new Error("LOCAL_BUCKET_PROVISION_REQUIRES_PROJECT_ID_AND_EXPLICIT_BUCKETS");
}
if (requestedIds.length > 0 && !localTarget) {
  const targetRef = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_STORAGE_BUCKET_CONFIRM;
  if (!targetRef || !/^[a-z0-9]{20}$/.test(targetRef)
    || confirmation !== `PROVISION_STORAGE_BUCKETS:${targetRef}:${requestedIds.join(",")}`) {
    throw new Error("EXPLICIT_PROJECT_AND_BUCKET_CONFIRMATION_REQUIRED");
  }
}

let supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
let serviceKey = process.env.NOITRA_STORAGE_SERVICE_KEY;
let configuredProjectRef = process.env.SUPABASE_PROJECT_REF;
if (localTarget) {
  const cli = resolve(repoRoot, "node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath, [cli, "status", "--output", "env", "--workdir", repoRoot], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
  });
  if (result.error || result.status !== 0) throw new Error("LOCAL_SUPABASE_STATUS_UNAVAILABLE");
  let localEnvironment;
  try { localEnvironment = parseEnv(result.stdout); }
  catch { throw new Error("LOCAL_SUPABASE_STATUS_INVALID"); }
  supabaseUrl = localEnvironment.API_URL;
  serviceKey = localEnvironment.SECRET_KEY ?? localEnvironment.SERVICE_ROLE_KEY;
  configuredProjectRef = localProjectId;
  const confirmation = process.env.NOITRA_LOCAL_STORAGE_BUCKET_CONFIRM;
  if (confirmation !== `PROVISION_LOCAL_STORAGE_BUCKETS:${localProjectId}:${requestedIds.join(",")}`) {
    throw new Error("EXPLICIT_LOCAL_PROJECT_AND_BUCKET_CONFIRMATION_REQUIRED");
  }
}
if (!supabaseUrl || !serviceKey) {
  throw new Error(localTarget ? "LOCAL_SUPABASE_STORAGE_KEY_UNAVAILABLE"
    : "SUPABASE_STORAGE_CONFIGURATION_MISSING: set NEXT_PUBLIC_SUPABASE_URL and NOITRA_STORAGE_SERVICE_KEY in .env.worker");
}

let parsedUrl;
try {
  parsedUrl = new URL(supabaseUrl);
} catch {
  throw new Error("SUPABASE_URL_INVALID: expected an HTTPS project URL without credentials or query parameters");
}
if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash
  || (localTarget
    ? parsedUrl.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(parsedUrl.hostname)
    : parsedUrl.protocol !== "https:")) {
  throw new Error(localTarget
    ? "LOCAL_SUPABASE_URL_INVALID: expected the local loopback API URL"
    : "SUPABASE_URL_INVALID: expected an HTTPS project URL without credentials or query parameters");
}

const fetchWithServiceKey = (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("apikey", serviceKey);
  // Supabase's newer sb_secret_* API keys are opaque keys, not JWTs. The
  // Supabase client otherwise copies its key into Authorization as a Bearer
  // token, which makes the API gateway reject it as an invalid JWT.
  headers.delete("Authorization");
  return fetch(input, { ...init, headers });
};

const client = createClient(parsedUrl.origin, serviceKey, {
  auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  global: { fetch: fetchWithServiceKey },
});

async function listBuckets() {
  const result = await client.storage.listBuckets();
  if (result.error) throw new Error(`SUPABASE_STORAGE_LIST_FAILED: ${result.error.statusCode ?? "unknown"}`);
  return result.data;
}

function verifyBucket(actual, expected) {
  const actualLimit = actual.file_size_limit === null ? null : Number(actual.file_size_limit);
  if (actual.public !== expected.public || actualLimit !== expected.fileSizeLimit) {
    throw new Error(`BUCKET_CONFIGURATION_MISMATCH: ${expected.id}; expected public=${expected.public}, size=${expected.fileSizeLimit} bytes`);
  }
  if (expected.allowedMimeTypes && JSON.stringify(actual.allowed_mime_types ?? []) !== JSON.stringify(expected.allowedMimeTypes)) {
    throw new Error(`BUCKET_CONFIGURATION_MISMATCH: ${expected.id}; allowed MIME types differ`);
  }
}

const parsedUrlProjectRef = new URL(parsedUrl.origin).hostname.split(".")[0];
if (!localTarget && (!configuredProjectRef || !/^[a-z0-9]{20}$/.test(configuredProjectRef)
  || parsedUrlProjectRef !== configuredProjectRef)) {
  throw new Error("SUPABASE_PROJECT_URL_REF_MISMATCH");
}

let existing = new Map((await listBuckets()).map((bucket) => [bucket.id, bucket]));
for (const bucket of selectedBuckets) {
  const found = existing.get(bucket.id);
  if (found) {
    verifyBucket(found, bucket);
    process.stdout.write(`verified ${bucket.id}\n`);
    continue;
  }
  const result = await client.storage.createBucket(bucket.id, {
    public: bucket.public,
    fileSizeLimit: bucket.fileSizeLimit,
    ...(bucket.allowedMimeTypes ? { allowedMimeTypes: bucket.allowedMimeTypes } : {}),
  });
  if (result.error) throw new Error(`SUPABASE_STORAGE_CREATE_FAILED: ${bucket.id} (${result.error.statusCode ?? "unknown"})`);
  process.stdout.write(`created ${bucket.id}\n`);
  existing.set(bucket.id, result.data);
}

existing = new Map((await listBuckets()).map((bucket) => [bucket.id, bucket]));
for (const bucket of selectedBuckets) {
  const actual = existing.get(bucket.id);
  if (!actual) throw new Error(`BUCKET_VERIFICATION_FAILED: ${bucket.id} is missing`);
  verifyBucket(actual, bucket);
}
process.stdout.write(`verified all ${selectedBuckets.length} selected storage bucket(s)\n`);
