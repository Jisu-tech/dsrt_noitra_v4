import { existsSync } from "node:fs";
import Module from "node:module";
import process from "node:process";
import { delimiter, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { resolveNoitraNextDevDistDir, resolveNoitraNextProdDistDir } from "../../../scripts/next-dev-cache.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = resolve(appRoot, "../..");
const moduleSearchPaths = [
  resolve(appRoot, "node_modules"),
  resolve(repositoryRoot, "node_modules"),
  ...(process.env.NODE_PATH?.split(delimiter) ?? []),
].filter((path) => path.length > 0);
process.env.NODE_PATH = [...new Set(moduleSearchPaths)].join(delimiter);
Module._initPaths();
const rootEnvFile = new URL("../../../.env", import.meta.url);
if (existsSync(rootEnvFile)) process.loadEnvFile(rootEnvFile);
if (process.env.NODE_ENV !== "production" && process.argv.includes("dev")) {
  process.env.NOITRA_NEXT_DEV_DIST_DIR = resolveNoitraNextDevDistDir(process.env.NOITRA_NEXT_DEV_DIST_DIR);
}
if (process.argv.includes("build") || process.argv.includes("start")) {
  process.env.NOITRA_NEXT_PROD_DIST_DIR = resolveNoitraNextProdDistDir(process.env.NOITRA_NEXT_PROD_DIST_DIR);
}

await import("../node_modules/next/dist/bin/next");
