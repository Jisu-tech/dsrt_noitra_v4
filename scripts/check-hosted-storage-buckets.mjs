const projectRef = process.env.SUPABASE_PROJECT_REF;
const confirmedRef = process.env.NOITRA_HOSTED_PROJECT_REF;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.NOITRA_STORAGE_SERVICE_KEY;
const authorizationToken = process.env.NOITRA_STORAGE_AUTHORIZATION_TOKEN || serviceKey;

const requiredBuckets = [
  { id: "noitra-input-originals", bytes: 8 * 1024 * 1024 },
  { id: "noitra-input-derived", bytes: 8 * 1024 * 1024 },
  { id: "noitra-execution-candidates", bytes: 2 * 1024 * 1024 },
  { id: "noitra-billing-source", bytes: 8 * 1024 * 1024 },
  { id: "noitra-registry-evidence", bytes: 5 * 1024 * 1024, mimeTypes: ["application/json"] },
];

function validateConfiguration() {
  if (typeof projectRef !== "string" || !/^[a-z0-9]{20}$/u.test(projectRef) || confirmedRef !== projectRef) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  if (typeof supabaseUrl !== "string" || !supabaseUrl || typeof serviceKey !== "string" || serviceKey.length < 16
    || typeof authorizationToken !== "string" || authorizationToken.length < 16) {
    throw new Error("STORAGE_CREDENTIALS_REQUIRED");
  }
  let parsed;
  try { parsed = new URL(supabaseUrl); }
  catch { throw new Error("SUPABASE_URL_INVALID"); }
  if (parsed.protocol !== "https:" || parsed.hostname !== `${projectRef}.supabase.co`
    || parsed.username || parsed.password || parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("SUPABASE_URL_PROJECT_MISMATCH");
  }
  return parsed;
}

function validateBucket(bucket, requirement) {
  const mimeTypes = Array.isArray(bucket.allowed_mime_types) ? [...bucket.allowed_mime_types].sort() : [];
  const expectedMimeTypes = requirement.mimeTypes ? [...requirement.mimeTypes].sort() : [];
  return {
    id: requirement.id,
    present: true,
    private: bucket.public === false,
    sizeLimitMatches: bucket.file_size_limit === requirement.bytes,
    mimeTypesMatch: JSON.stringify(mimeTypes) === JSON.stringify(expectedMimeTypes),
  };
}

async function main() {
  const baseUrl = validateConfiguration();
  const response = await fetch(new URL("/storage/v1/bucket", baseUrl), {
    method: "GET",
    headers: {
      Accept: "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${authorizationToken}`,
    },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`STORAGE_BUCKET_LIST_HTTP_${response.status}`);
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > 256 * 1024) throw new Error("STORAGE_BUCKET_LIST_TOO_LARGE");
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > 256 * 1024) throw new Error("STORAGE_BUCKET_LIST_TOO_LARGE");
  let buckets;
  try { buckets = JSON.parse(body); }
  catch { throw new Error("STORAGE_BUCKET_LIST_INVALID"); }
  if (!Array.isArray(buckets) || buckets.length > 256
    || buckets.some((bucket) => !bucket || typeof bucket !== "object" || Array.isArray(bucket))) {
    throw new Error("STORAGE_BUCKET_LIST_INVALID");
  }

  const results = requiredBuckets.map((requirement) => {
    const matches = buckets.filter((bucket) => bucket.id === requirement.id);
    if (matches.length !== 1) return { id: requirement.id, present: false };
    return validateBucket(matches[0], requirement);
  });
  const ready = results.every((bucket) => bucket.present && bucket.private
    && bucket.sizeLimitMatches && bucket.mimeTypesMatch);
  process.stdout.write(`${JSON.stringify({ projectRef, ready, buckets: results })}\n`);
  if (!ready) process.exitCode = 1;
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
    ? error.message : "HOSTED_STORAGE_AUDIT_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
