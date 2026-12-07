import { createHash } from "node:crypto";
import { z } from "zod";

const ParserLimitsV1 = z.strictObject({
  maxResponseBytes: z.number().int().min(1).max(67_108_864),
  maxDepth: z.number().int().min(1).max(64),
  maxNodes: z.number().int().min(1).max(500_000),
});

export type ProviderBillingJsonLimitsV1 = z.infer<typeof ParserLimitsV1>;
export type ProviderBillingPageEnvelopeV1 = { page: unknown; sourceBodyDigest: string };
export type ProviderBillingJsonParseResultV1 =
  | { ok: true; envelope: ProviderBillingPageEnvelopeV1 }
  | { ok: false; reason: "LIMITS_INVALID" | "RESPONSE_TOO_LARGE" | "INVALID_UTF8" | "INVALID_JSON" | "LIMIT_EXCEEDED" | "COST_AMOUNT_NOT_NUMERIC" };

/** A JSON number token which must remain distinguishable from a quoted JSON string. */
class LosslessProviderCostNumberV1 {
  constructor(readonly lexeme: string) {}
}

class StrictProviderJsonParserV1 {
  private offset = 0;
  private nodes = 0;

  constructor(private readonly source: string, private readonly limits: ProviderBillingJsonLimitsV1) {}

  parse(): unknown {
    this.skipWhitespace();
    const value = this.parseValue([], 0);
    this.skipWhitespace();
    if (this.offset !== this.source.length) throw new Error("INVALID_JSON");
    return value;
  }

  private parseValue(path: string[], depth: number): unknown {
    this.nodes += 1;
    if (this.nodes > this.limits.maxNodes || depth > this.limits.maxDepth) throw new Error("LIMIT_EXCEEDED");
    this.skipWhitespace();
    const current = this.source[this.offset];
    if (current === "{") return this.parseObject(path, depth);
    if (current === "[") return this.parseArray(path, depth);
    if (current === '"') return this.parseString();
    if (current === "t" && this.source.slice(this.offset, this.offset + 4) === "true") { this.offset += 4; return true; }
    if (current === "f" && this.source.slice(this.offset, this.offset + 5) === "false") { this.offset += 5; return false; }
    if (current === "n" && this.source.slice(this.offset, this.offset + 4) === "null") { this.offset += 4; return null; }
    return this.parseNumber(path);
  }

  private parseObject(path: string[], depth: number): Record<string, unknown> {
    this.offset += 1;
    this.skipWhitespace();
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const keys = new Set<string>();
    if (this.source[this.offset] === "}") { this.offset += 1; return result; }
    while (this.offset < this.source.length) {
      this.skipWhitespace();
      if (this.source[this.offset] !== '"') throw new Error("INVALID_JSON");
      const key = this.parseString();
      if (keys.has(key)) throw new Error("INVALID_JSON");
      keys.add(key);
      this.skipWhitespace();
      if (this.source[this.offset] !== ":") throw new Error("INVALID_JSON");
      this.offset += 1;
      result[key] = this.parseValue([...path, key], depth + 1);
      this.skipWhitespace();
      if (this.source[this.offset] === "}") { this.offset += 1; return result; }
      if (this.source[this.offset] !== ",") throw new Error("INVALID_JSON");
      this.offset += 1;
    }
    throw new Error("INVALID_JSON");
  }

  private parseArray(path: string[], depth: number): unknown[] {
    this.offset += 1;
    this.skipWhitespace();
    const result: unknown[] = [];
    if (this.source[this.offset] === "]") { this.offset += 1; return result; }
    while (this.offset < this.source.length) {
      result.push(this.parseValue([...path, String(result.length)], depth + 1));
      this.skipWhitespace();
      if (this.source[this.offset] === "]") { this.offset += 1; return result; }
      if (this.source[this.offset] !== ",") throw new Error("INVALID_JSON");
      this.offset += 1;
    }
    throw new Error("INVALID_JSON");
  }

  private parseString(): string {
    const start = this.offset;
    this.offset += 1;
    while (this.offset < this.source.length) {
      const character = this.source[this.offset]!;
      if (character === '"') {
        this.offset += 1;
        const value: unknown = JSON.parse(this.source.slice(start, this.offset));
        if (typeof value !== "string") throw new Error("INVALID_JSON");
        return value;
      }
      if (character === "\\") this.offset += 1;
      this.offset += 1;
    }
    throw new Error("INVALID_JSON");
  }

  private parseNumber(path: string[]): number | LosslessProviderCostNumberV1 {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(this.source.slice(this.offset));
    if (!match) throw new Error("INVALID_JSON");
    const lexeme = match[0];
    this.offset += lexeme.length;
    if (path.length === 6 && path[0] === "data" && /^\d+$/.test(path[1]!)
      && path[2] === "results" && /^\d+$/.test(path[3]!) && path[4] === "amount" && path[5] === "value") {
      return new LosslessProviderCostNumberV1(lexeme);
    }
    const numeric = Number(lexeme);
    if (!Number.isFinite(numeric)) throw new Error("INVALID_JSON");
    return numeric;
  }

  private skipWhitespace(): void {
    while (/\s/u.test(this.source[this.offset] ?? "\u0000") && this.offset < this.source.length) this.offset += 1;
  }
}

function parseProviderPage(
  rawBody: Uint8Array,
  limitsValue: unknown,
  provider: "openai" | "anthropic",
): ProviderBillingJsonParseResultV1 {
  const limits = ParserLimitsV1.safeParse(limitsValue);
  if (!limits.success) return { ok: false, reason: "LIMITS_INVALID" };
  if (!(rawBody instanceof Uint8Array)) return { ok: false, reason: "INVALID_JSON" };
  if (rawBody.byteLength > limits.data.maxResponseBytes) return { ok: false, reason: "RESPONSE_TOO_LARGE" };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody); }
  catch { return { ok: false, reason: "INVALID_UTF8" }; }

  let page: unknown;
  try { page = new StrictProviderJsonParserV1(text, limits.data).parse(); }
  catch (error) {
    return { ok: false, reason: error instanceof Error && error.message === "LIMIT_EXCEEDED" ? "LIMIT_EXCEEDED" : "INVALID_JSON" };
  }
  if (provider === "openai") {
    if (!page || typeof page !== "object" || Array.isArray(page)) return { ok: false, reason: "INVALID_JSON" };
    const data = (page as Record<string, unknown>).data;
    if (!Array.isArray(data)) return { ok: false, reason: "COST_AMOUNT_NOT_NUMERIC" };
    for (const bucket of data) {
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return { ok: false, reason: "COST_AMOUNT_NOT_NUMERIC" };
      const results = (bucket as Record<string, unknown>).results;
      if (!Array.isArray(results)) return { ok: false, reason: "COST_AMOUNT_NOT_NUMERIC" };
      for (const row of results) {
        if (!row || typeof row !== "object" || Array.isArray(row)) return { ok: false, reason: "COST_AMOUNT_NOT_NUMERIC" };
        const amount = (row as Record<string, unknown>).amount;
        if (!amount || typeof amount !== "object" || Array.isArray(amount)) return { ok: false, reason: "COST_AMOUNT_NOT_NUMERIC" };
        const value = (amount as Record<string, unknown>).value;
        if (!(value instanceof LosslessProviderCostNumberV1)) return { ok: false, reason: "COST_AMOUNT_NOT_NUMERIC" };
        (amount as Record<string, unknown>).value = value.lexeme;
      }
    }
  }
  const sourceBodyDigest = createHash("sha256").update(rawBody).digest("hex");
  return { ok: true, envelope: { page, sourceBodyDigest } };
}

/** Parse an OpenAI page while retaining the exact JSON numeric token for every cost amount. */
export function parseOpenAIAdminCostsJsonPageV1(rawBody: Uint8Array, limits: unknown): ProviderBillingJsonParseResultV1 {
  return parseProviderPage(rawBody, limits, "openai");
}

/** Parse an Anthropic page using strict JSON/UTF-8 checks and a digest of the original response bytes. */
export function parseAnthropicAnalyticsCostJsonPageV1(rawBody: Uint8Array, limits: unknown): ProviderBillingJsonParseResultV1 {
  return parseProviderPage(rawBody, limits, "anthropic");
}
