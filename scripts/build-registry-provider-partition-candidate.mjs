import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRegistryProviderPartitionCandidateBundleV1,
  createReviewedOpenRouterProviderPartitionCandidateBundleV1,
} from "../packages/registry/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const ALLOWED_ARGS = new Set(["--input", "--output", "--mode", "--model-id"]);

function fail(code) {
  throw new Error(code);
}

function parseArgs(args) {
  if (args.length < 4 || args.length > 8 || args.length % 2 !== 0) fail("ARGUMENTS_REQUIRED");
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!ALLOWED_ARGS.has(key) || values.has(key) || !value || value.startsWith("--")) fail("ARGUMENTS_INVALID");
    values.set(key, value);
  }
  if (!values.has("--input") || !values.has("--output")) fail("ARGUMENTS_REQUIRED");
  const mode = values.get("--mode") ?? "reviewed-openrouter";
  if (mode !== "structural" && mode !== "reviewed-openrouter" && mode !== "owner-selected-model") fail("MODE_INVALID");
  const modelId = values.get("--model-id");
  if (mode === "owner-selected-model" && (!modelId || modelId.length > 256 || /[\u0000-\u0020\u007f]/u.test(modelId))) {
    fail("MODEL_ID_REQUIRED_FOR_OWNER_SELECTION");
  }
  if (mode !== "owner-selected-model" && modelId !== undefined) fail("MODEL_ID_ONLY_VALID_FOR_OWNER_SELECTION");
  for (const key of ["--input", "--output"]) {
    const value = values.get(key);
    if (!value || !path.isAbsolute(value)) fail("PATH_MUST_BE_ABSOLUTE");
  }
  return { inputPath: path.resolve(values.get("--input")), outputPath: path.resolve(values.get("--output")), mode, modelId };
}

function assertOutsideRepository(candidatePath) {
  const relative = path.relative(ROOT, candidatePath);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    fail("FILES_MUST_BE_OUTSIDE_REPOSITORY");
  }
}

async function readBoundedFile(filePath, maxBytes) {
  const file = await open(filePath, "r");
  try {
    const stream = createReadStream(filePath, { fd: file.fd, autoClose: false, start: 0, end: maxBytes });
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of stream) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        stream.destroy();
        fail("INPUT_SIZE_INVALID");
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    await file.close();
  }
}

async function main() {
  const { inputPath, outputPath, mode, modelId } = parseArgs(process.argv.slice(2));
  assertOutsideRepository(inputPath);
  assertOutsideRepository(outputPath);
  if (inputPath === outputPath) fail("INPUT_OUTPUT_PATHS_MUST_DIFFER");

  const inputRealPath = await realpath(inputPath);
  assertOutsideRepository(inputRealPath);
  const inputStat = await stat(inputRealPath);
  if (!inputStat.isFile() || inputStat.size < 1 || inputStat.size > MAX_INPUT_BYTES) fail("INPUT_SIZE_INVALID");

  const inputBytes = await readBoundedFile(inputRealPath, MAX_INPUT_BYTES);
  let input;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(inputBytes));
  } catch {
    fail("INPUT_JSON_INVALID");
  }
  let bundleInput = input;
  if (mode === "owner-selected-model") {
    if (!Array.isArray(input.routeCandidates) || !Array.isArray(input.expectedModelIdentities)
      || !Array.isArray(input.inventoryCandidates)) fail("MODEL_ROUTE_CANDIDATES_REQUIRED");
    const routeCandidates = input.routeCandidates.filter((candidate) => candidate?.deployment?.modelRequestId === modelId);
    const expectedModelIdentities = input.expectedModelIdentities.filter((identity) => identity?.providerModelId === modelId);
    const inventoryCandidates = input.inventoryCandidates.filter((entry) => entry?.candidate?.modelId === modelId);
    if (routeCandidates.length !== 1) fail("MODEL_ROUTE_CANDIDATE_NOT_UNIQUE");
    if (expectedModelIdentities.length !== 1 || inventoryCandidates.length !== 1) fail("MODEL_IDENTITY_CANDIDATE_NOT_UNIQUE");
    bundleInput = { ...input, expectedModelIdentities, inventoryCandidates, routeCandidates };
  }
  const result = mode === "reviewed-openrouter"
    ? await createReviewedOpenRouterProviderPartitionCandidateBundleV1(bundleInput)
    : createRegistryProviderPartitionCandidateBundleV1(bundleInput);
  if (!result.ok) fail(`CANDIDATE_BUNDLE_${result.reason}`);

  const output = {
    schemaVersion: 1,
    kind: "registry_provider_partition_candidate_preflight",
    preflightMode: mode,
    ...(modelId ? { selectedModelId: modelId } : {}),
    authority: "candidate_only_no_route_authority",
    databaseConnected: false,
    providerCalled: false,
    inputSha256: createHash("sha256").update(inputBytes).digest("hex"),
    bundle: result.bundle,
    limitations: [
      "This artifact does not review the truth of source claims.",
      ...(mode === "structural" || mode === "owner-selected-model" ? ["This artifact proves schema and evidence binding only; it grants no route authority or provider-send permission."] : []),
      "This artifact does not persist or publish a provider partition.",
      "This artifact does not approve an endpoint, route, tariff, policy, entitlement, or credential.",
      "This artifact does not authorize provider egress or model execution.",
    ],
  };
  const outputBytes = Buffer.from(`${JSON.stringify(output, null, 2)}\n`, "utf8");
  if (outputBytes.byteLength > MAX_OUTPUT_BYTES) fail("OUTPUT_SIZE_INVALID");

  const outputParent = await realpath(path.dirname(outputPath));
  assertOutsideRepository(outputParent);
  const resolvedOutputPath = path.join(outputParent, path.basename(outputPath));
  const file = await open(resolvedOutputPath, "wx", 0o600);
  try {
    await file.writeFile(outputBytes);
    await file.sync();
  } finally {
    await file.close();
  }

  process.stdout.write(`${JSON.stringify({
    inputSha256: output.inputSha256,
    bundleDigest: result.bundle.bundleDigest,
    expectedModelCount: result.bundle.expectedModelCount,
    inventoryCandidateCount: result.bundle.inventoryCandidateCount,
    inventoryInputConsistency: result.bundle.inventoryInputConsistency,
    routeCandidateCount: result.bundle.routeCandidateCount,
    providedIdentityRouteCoverage: result.bundle.providedIdentityRouteCoverage,
    outputPath: resolvedOutputPath,
    outputBytes: outputBytes.byteLength,
    authority: output.authority,
    preflightMode: mode,
    databaseConnected: false,
    providerCalled: false,
  })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message
    : "REGISTRY_CANDIDATE_BUNDLE_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
