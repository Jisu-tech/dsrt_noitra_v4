import { createHash } from "node:crypto";
import { canonicalize } from "json-canonicalize";

export const CANONICAL_JSON_REVISION_V1 = "json-canonicalize-3.0.1";

export function canonicalJson(value: unknown): string {
  const canonical = canonicalize(value);
  if (canonical === undefined) throw new TypeError("VALUE_NOT_JSON_CANONICALIZABLE");
  return canonical;
}

export function digestJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
