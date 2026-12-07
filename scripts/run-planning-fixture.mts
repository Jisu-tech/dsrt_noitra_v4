import { readFile, stat } from "node:fs/promises";
import { canonicalJson } from "../packages/admission/src/canonical.ts";
import { constructPlanFromVerifiedInputsV1, selectPlanningStrategyV1 } from "../packages/planning/src/planning.ts";

const MAX_FIXTURE_BYTES = 1_048_576;
const REQUIRED_KEYS = ["assessment", "catalog", "contextPack", "limits", "planningContext", "request", "schemaVersion", "strategyEvidence"];

function usage(): void {
  process.stdout.write(
    "Usage: pnpm planning:run-fixture <planning-fixture.json>\n" +
      "Validates supplied N4-03/N4-04 inputs and compiles a deterministic N4-05 plan.\n" +
      "Runs locally only: no database, provider, network, approval, or activation.\n" +
      "Input keys: schemaVersion, request, assessment, contextPack, planningContext, catalog, limits, strategyEvidence.\n",
  );
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  usage();
} else if (args.length !== 1 || args[0]!.startsWith("-")) {
  process.stderr.write("PLANNING_FIXTURE_PATH_REQUIRED\n");
  process.exitCode = 2;
} else {
  try {
    const fixturePath = args[0]!;
    const metadata = await stat(fixturePath);
    if (!metadata.isFile() || metadata.size < 2 || metadata.size > MAX_FIXTURE_BYTES) {
      throw new Error("PLANNING_FIXTURE_SIZE_INVALID");
    }
    const raw = await readFile(fixturePath);
    if (raw.byteLength !== metadata.size || raw.byteLength > MAX_FIXTURE_BYTES) {
      throw new Error("PLANNING_FIXTURE_SIZE_INVALID");
    }
    const parsed: unknown = JSON.parse(raw.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("PLANNING_FIXTURE_SHAPE_INVALID");
    }
    const fixture = parsed as Record<string, unknown>;
    const keys = Object.keys(fixture).sort();
    if (canonicalJson(keys) !== canonicalJson(REQUIRED_KEYS) || fixture.schemaVersion !== 1) {
      throw new Error("PLANNING_FIXTURE_SHAPE_INVALID");
    }

    const strategy = selectPlanningStrategyV1(fixture.strategyEvidence);
    if (strategy.status !== "selected") {
      const report = { schemaVersion: 1, status: strategy.status, reasonCode: strategy.reasonCode };
      process.stdout.write(`${canonicalJson(report)}\n`);
      process.exitCode = 1;
    } else if (typeof fixture.request !== "object" || fixture.request === null || Array.isArray(fixture.request)
      || (fixture.request as Record<string, unknown>).strategy !== strategy.strategy) {
      process.stdout.write(`${canonicalJson({ schemaVersion: 1, status: "blocked", reasonCode: "PLAN_STRATEGY_MISMATCH" })}\n`);
      process.exitCode = 1;
    } else {
      const result = constructPlanFromVerifiedInputsV1(
        fixture.request,
        fixture.assessment,
        fixture.contextPack,
        fixture.planningContext,
        fixture.catalog,
        fixture.limits,
      );
      const report = result.ok
        ? { schemaVersion: 1, status: "prepared", strategy: strategy.strategy, candidate: result.candidate }
        : { schemaVersion: 1, status: "blocked", reasonCodes: result.reasonCodes };
      process.stdout.write(`${canonicalJson(report)}\n`);
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
      ? error.message : "PLANNING_FIXTURE_READ_OR_JSON_INVALID";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
