import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dockerfile = await readFile(path.join(root, "Dockerfile.local-live"), "utf8");
const workspaceConfig = await readFile(path.join(root, "pnpm-workspace.yaml"), "utf8");
const composeConfig = await readFile(path.join(root, "compose.local-live.yaml"), "utf8");
const installIndex = dockerfile.indexOf("pnpm install --frozen-lockfile");
if (installIndex < 0) throw new Error("DOCKER_FROZEN_INSTALL_NOT_FOUND");

const verifierServiceOffset = composeConfig.indexOf("\n  noitra-verifier:");
const verifierService = verifierServiceOffset < 0 ? "" : composeConfig.slice(verifierServiceOffset);
if (!verifierService || !/^    command:\s*\["node",\s*"apps\/verifier\/dist\/main\.js"\]\s*$/mu.test(verifierService)) {
  throw new Error("DOCKER_VERIFIER_MUST_START_BUILT_ENTRYPOINT_WITH_NODE");
}
if (!/^      APP_ORIGIN:\s*\$\{APP_ORIGIN:\?Set APP_ORIGIN in \.env\}\s*$/mu.test(composeConfig)) {
  throw new Error("DOCKER_LIVE_APP_ORIGIN_MUST_BE_REQUIRED_AT_RUNTIME");
}

const patchSection = workspaceConfig.match(/^patchedDependencies:\s*\r?\n((?:[ \t]+[^\r\n]+\r?\n?)*)/mu)?.[1] ?? "";
const patches = [...patchSection.matchAll(/^\s+[^:]+:\s*([^\s#]+)\s*$/gmu)].map((match) => match[1]);
const missingPatches = [];
for (const patchPath of patches) {
  const relativePath = path.posix.normalize(patchPath);
  if (relativePath.startsWith("../") || path.posix.isAbsolute(relativePath)) {
    throw new Error(`DOCKER_PATCH_PATH_OUTSIDE_CONTEXT:${patchPath}`);
  }
  try {
    await readFile(path.join(root, relativePath));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      missingPatches.push(relativePath);
      continue;
    }
    throw error;
  }
  const copyLine = `COPY ${relativePath} ${relativePath}`;
  const copyIndex = dockerfile.indexOf(copyLine);
  if (copyIndex < 0 || copyIndex > installIndex) missingPatches.push(relativePath);
}
if (missingPatches.length > 0) {
  throw new Error(`DOCKER_PACKAGE_PATCHES_MISSING_BEFORE_INSTALL:${missingPatches.join(",")}`);
}

const workspaceRoots = ["apps", "packages", "services"];
const manifests = [];
for (const workspaceRoot of workspaceRoots) {
  const directory = path.join(root, workspaceRoot);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const relativeDirectory = `${workspaceRoot}/${entry.name}`;
    const manifestPath = path.join(root, relativeDirectory, "package.json");
    try {
      await readFile(manifestPath, "utf8");
      manifests.push(relativeDirectory);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
  }
}
const missing = [];
for (const relativeDirectory of manifests) {
  const copyLine = `COPY ${relativeDirectory}/package.json ${relativeDirectory}/package.json`;
  const copyIndex = dockerfile.indexOf(copyLine);
  if (copyIndex < 0 || copyIndex > installIndex) missing.push(relativeDirectory);
}

if (missing.length > 0) {
  throw new Error(`DOCKER_WORKSPACE_MANIFESTS_MISSING_BEFORE_INSTALL:${missing.join(",")}`);
}
process.stdout.write(`Docker workspace manifests and direct verifier entrypoint verified: ${manifests.length} workspace manifests scanned.\n`);
