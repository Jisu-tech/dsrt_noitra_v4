import { digestJson } from "@noitra/admission";
import {
  ExecutionProviderObservationMetadataV1,
  ProviderMeteredUsageV1,
  ProviderInputTokenUsageV1,
} from "@noitra/contracts/v1";
import type {
  ExecutionMeteredQuantity,
  ExecutionProviderObservationMetadata,
  ProviderMeteredUsage as ProviderMeteredUsageType,
  ProviderInputTokenUsage as ProviderInputTokenUsageType,
} from "@noitra/contracts/v1";
import { verifyExecutionProviderObservationMetadataV1 } from "./provider-observation-metadata.js";

const MAX_OBSERVATIONS = 20_000;
const MAX_TOKEN_COUNT = 2_147_483_647n;
const SUPPORTED_INPUT_CATEGORIES = new Set(["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "provider_input_tokens_for_fit"]);

type UsageMode = "delta" | "counter";

const MAX_USAGE_AMOUNT = 10n ** 24n - 1n;

/** Reconstruct all provider-reported metered categories without retaining user content. */
export function deriveProviderMeteredUsageFromMetadataV1(value: unknown): ProviderMeteredUsageType | null {
  const parsed = ExecutionProviderObservationMetadataV1.array().min(3).max(MAX_OBSERVATIONS).safeParse(value);
  if (!parsed.success) return null;
  const receipts: ExecutionProviderObservationMetadata[] = [];
  for (const raw of parsed.data) {
    const verified = verifyExecutionProviderObservationMetadataV1(raw);
    if (!verified) return null;
    receipts.push(verified);
  }

  const attemptId = receipts[0]!.attemptId;
  if (receipts.some((item, index) => item.attemptId !== attemptId || item.sequence !== index + 1)
    || receipts[0]!.frame.kind !== "opened" || receipts.at(-1)!.frame.kind !== "terminal"
    || receipts.slice(1, -1).some((item) => item.frame.kind === "opened" || item.frame.kind === "terminal" || item.frame.kind === "fault")) {
    return null;
  }

  const values = new Map<string, {
    observationKey: string; providerCategory: string; canonicalCategory: string;
    unit: ExecutionMeteredQuantity["unit"]; scope: string; mode: UsageMode; amount: bigint;
  }>();
  const sourceObservationDigests: string[] = [];
  for (const receipt of receipts) {
    if (receipt.frame.kind !== "usage") continue;
    sourceObservationDigests.push(receipt.digest);
    const seen = new Set<string>();
    for (const quantity of receipt.frame.categories) {
      if (quantity.sequence !== receipt.sequence) return null;
      const key = meteredKey(quantity);
      if (seen.has(key)) return null;
      seen.add(key);
      const mode: UsageMode = receipt.frame.aggregation === "delta" ? "delta" : "counter";
      const current = values.get(key);
      if (current && (current.mode !== mode || current.providerCategory !== quantity.providerCategory
        || current.canonicalCategory !== quantity.canonicalCategory || current.unit !== quantity.unit
        || current.scope !== quantity.scope)) return null;
      const amount = BigInt(quantity.amount);
      const next = mode === "delta" ? (current?.amount ?? 0n) + amount : amount;
      if (next > MAX_USAGE_AMOUNT) return null;
      values.set(key, { observationKey: quantity.observationKey, providerCategory: quantity.providerCategory,
        canonicalCategory: quantity.canonicalCategory, unit: quantity.unit, scope: quantity.scope, mode, amount: next });
    }
  }
  if (values.size === 0) return null;
  sourceObservationDigests.push(receipts.at(-1)!.digest);
  const components = [...values.values()].sort((a, b) => compareText(meteredKey(a), meteredKey(b)))
    .map(({ mode, amount, ...component }) => ({ ...component, aggregation: mode, amount: amount.toString() }));
  const source = { schemaVersion: 1 as const, attemptId, measuredAtUtc: receipts.at(-1)!.observedAtUtc,
    sourceObservationDigests, components };
  const body = { ...source, sourceDigest: digestJson(source) };
  const result = { ...body, digest: digestJson(body) };
  const sealed = ProviderMeteredUsageV1.safeParse(result);
  return sealed.success ? sealed.data : null;
}

export function verifyProviderMeteredUsageReceiptV1(value: unknown): ProviderMeteredUsageType | null {
  const parsed = ProviderMeteredUsageV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, sourceDigest, ...source } = parsed.data;
  const body = { ...source, sourceDigest };
  return digestJson(source) === sourceDigest && digestJson(body) === digest ? parsed.data : null;
}

/**
 * Reconstruct one attempt's provider input usage from persisted, content-free
 * observation metadata. The caller must obtain these rows from an authenticated,
 * lease-fenced database reader; valid digests alone do not authenticate origin.
 */
export function deriveProviderInputTokenUsageFromMetadataV1(value: unknown): ProviderInputTokenUsageType | null {
  const parsed = ExecutionProviderObservationMetadataV1.array().min(3).max(MAX_OBSERVATIONS).safeParse(value);
  if (!parsed.success) return null;
  const receipts: ExecutionProviderObservationMetadata[] = [];
  for (const raw of parsed.data) {
    const verified = verifyExecutionProviderObservationMetadataV1(raw);
    if (!verified) return null;
    receipts.push(verified);
  }

  const attemptId = receipts[0]!.attemptId;
  if (receipts.some((item, index) => item.attemptId !== attemptId || item.sequence !== index + 1)) return null;
  if (receipts[0]!.frame.kind !== "opened" || receipts.at(-1)!.frame.kind !== "terminal") return null;
  if (receipts.slice(1, -1).some((item) => item.frame.kind === "opened" || item.frame.kind === "terminal" || item.frame.kind === "fault")) return null;

  const modes = new Map<string, UsageMode>();
  const deltas: ExecutionMeteredQuantity[] = [];
  const counters = new Map<string, ExecutionMeteredQuantity>();
  const sourceObservationDigests: string[] = [];
  for (const receipt of receipts) {
    if (receipt.frame.kind !== "usage") continue;
    sourceObservationDigests.push(receipt.digest);
    const seenKeys = new Set<string>();
    for (const quantity of receipt.frame.categories) {
      if (quantity.sequence !== receipt.sequence) return null;
      const key = usageKey(quantity);
      if (seenKeys.has(key)) return null;
      seenKeys.add(key);
      const mode = receipt.frame.aggregation === "delta" ? "delta" : "counter";
      const existingMode = modes.get(key);
      if (mode === "delta") {
        if (existingMode === "counter" || deltas.some((item) => item.observationKey === quantity.observationKey)) return null;
        modes.set(key, "delta");
        deltas.push(quantity);
      } else {
        modes.set(key, "counter");
        for (let index = deltas.length - 1; index >= 0; index -= 1) {
          if (usageKey(deltas[index]!) === key) deltas.splice(index, 1);
        }
        counters.set(key, quantity);
      }
    }
  }
  sourceObservationDigests.push(receipts.at(-1)!.digest);

  const allInputComponents = [...deltas, ...counters.values()]
    .filter((item) => item.scope === "request_input" && item.unit === "token")
    .sort((left, right) => left.sequence - right.sequence
      || compareText(left.canonicalCategory, right.canonicalCategory)
      || compareText(left.observationKey, right.observationKey));
  if (allInputComponents.length === 0 || allInputComponents.some((item) => !SUPPORTED_INPUT_CATEGORIES.has(item.canonicalCategory))
    || new Set(allInputComponents.map((item) => item.observationKey)).size !== allInputComponents.length) return null;
  // Some APIs expose a fit-oriented token count beside billable units. The
  // counts describe the same input and must never be added together. Prefer
  // the provider's explicit tokenizer count when present, otherwise use its
  // canonical billable input components.
  const fitCounts = allInputComponents.filter((item) => item.canonicalCategory === "provider_input_tokens_for_fit");
  if (fitCounts.length > 1) return null;
  const components = fitCounts.length ? fitCounts : allInputComponents.filter((item) => item.canonicalCategory !== "provider_input_tokens_for_fit");
  if (components.length === 0) return null;

  const total = components.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  if (total > MAX_TOKEN_COUNT) return null;
  const source = {
    schemaVersion: 1 as const,
    attemptId,
    sourceObservationDigests,
    components: components.map(({ observationKey, providerCategory, canonicalCategory, amount, sequence }) => ({
      observationKey, providerCategory, canonicalCategory, amount, sequence,
    })),
  };
  const body = {
    ...source,
    inputTokens: Number(total),
    sourceDigest: digestJson(source),
  };
  const result = { ...body, digest: digestJson(body) };
  const sealed = ProviderInputTokenUsageV1.safeParse(result);
  return sealed.success ? sealed.data : null;
}

export function verifyProviderInputTokenUsageReceiptV1(value: unknown): ProviderInputTokenUsageType | null {
  const parsed = ProviderInputTokenUsageV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, inputTokens, sourceDigest, ...source } = parsed.data;
  const calculatedTotal = source.components.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  const body = { ...source, inputTokens, sourceDigest };
  if (calculatedTotal !== BigInt(inputTokens) || digestJson(source) !== sourceDigest || digestJson(body) !== digest) return null;
  return parsed.data;
}

function usageKey(quantity: ExecutionMeteredQuantity): string {
  return `${quantity.canonicalCategory}\u0000${quantity.scope}\u0000${quantity.unit}`;
}

function meteredKey(quantity: Pick<ExecutionMeteredQuantity,
  "observationKey" | "canonicalCategory" | "scope" | "unit">): string {
  return `${quantity.canonicalCategory}\u0000${quantity.scope}\u0000${quantity.unit}\u0000${quantity.observationKey}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
