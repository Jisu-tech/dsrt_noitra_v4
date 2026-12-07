import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const qualificationProjectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(qualificationProjectId);

const sql = await readFile(resolve("scripts/qualify-local-execution-attempt-settlement.sql"), "utf8");
const child = spawn("docker", ["exec", "-i", container, "psql", "-U", "supabase_admin", "-d", "postgres",
  "-v", "ON_ERROR_STOP=1", "-f", "-"], { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
child.stdin.end(`set session authorization postgres;\n${sql}`);
const exitCode = await new Promise((resolveExit, reject) => {
  child.once("error", reject);
  child.once("exit", (code, signal) => resolveExit(signal ? 1 : code ?? 1));
});
if (exitCode !== 0) process.exitCode = exitCode;
