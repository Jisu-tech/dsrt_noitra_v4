import { readFile } from "node:fs/promises";
import { canonicalJson } from "../packages/admission/src/canonical.ts";
import { compilePlanningCatalogBundleV1 } from "../packages/planning/src/catalog-bundle.ts";

function usage(): void {
  process.stdout.write(
    "Usage: pnpm planning:compile-catalog <authored-bundle.json>\n" +
      "Validates an authored N4-05 catalog and writes canonical, digest-bound rows to stdout.\n" +
      "This command does not connect to a database, approve content, or activate a catalog.\n",
  );
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  usage();
} else if (args.length !== 1 || args[0]!.startsWith("-")) {
  process.stderr.write("CATALOG_INPUT_PATH_REQUIRED\n");
  process.exitCode = 2;
} else {
  let source: unknown;
  try {
    source = JSON.parse(await readFile(args[0]!, "utf8")) as unknown;
  } catch {
    process.stderr.write("CATALOG_INPUT_READ_OR_JSON_INVALID\n");
    process.exitCode = 1;
  }

  if (process.exitCode !== 1) {
    const result = compilePlanningCatalogBundleV1(source);
    if (!result.ok) {
      process.stderr.write(`${result.reason}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`${canonicalJson(result.bundle)}\n`);
    }
  }
}
