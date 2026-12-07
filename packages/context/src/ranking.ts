import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { digestJson } from "@noitra/admission";
import { contextChunkStorageIdV1, TextChunkV1, type TextChunkV1 as TextChunk } from "./chunking.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Utf8 = new TextEncoder();

export const CONTEXT_RANKING_POLICY_V1 = Object.freeze({
  revision: "evidence-rank-600k-400k-v1",
  tokenizerRevision: "unicode-nfkc-lower-tokenizer-v1",
  maxAuthorizedChunks: 2_048,
  maxAuthorizedTextBytes: 8 * 1024 * 1024,
  maxObjectives: 8,
  maxVariantsPerObjective: 2,
  maxTermsPerQuery: 16,
  maxExactPhrasesPerQuery: 8,
  maxResultsPerObjective: 40,
  maxResultsPerRun: 160,
  softDeadlineMs: 2_000,
  hardDeadlineMs: 8_000,
});

const SearchQueryV1 = z.strictObject({
  objectiveId: Id,
  round: z.number().int().min(1).max(2),
  text: z.string().min(1).max(512),
  exactPhrases: z.array(z.string().min(1).max(256)).max(CONTEXT_RANKING_POLICY_V1.maxExactPhrasesPerQuery)
    .refine((phrases) => phrases.every((phrase) => phrase.trim().length > 0)),
});

export const RankAuthorizedChunksRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  queries: z.array(SearchQueryV1).min(1).max(CONTEXT_RANKING_POLICY_V1.maxObjectives * CONTEXT_RANKING_POLICY_V1.maxVariantsPerObjective),
  chunks: z.array(TextChunkV1).max(CONTEXT_RANKING_POLICY_V1.maxAuthorizedChunks),
});

export type RankedContextCandidateV1 = {
  objectiveId: string;
  chunk: TextChunk;
  lexicalRank: number | null;
  exactRank: number | null;
};

export type RankAuthorizedChunksResultV1 =
  | { ok: true; candidates: RankedContextCandidateV1[]; overSoftDeadline: boolean }
  | { ok: false; reason: "INPUT_INVALID" | "CHUNK_INTEGRITY_INVALID" | "AUTHORIZED_SET_TOO_LARGE" | "DEADLINE_EXCEEDED" };

type ChunkTokens = { chunk: TextChunk; tokens: Map<string, number> };
type LexicalMatch = { item: ChunkTokens; matchedTerms: number; termFrequency: number };
type ExactMatch = { item: ChunkTokens; matchedPhrases: number; firstPosition: number };

function normalize(value: string): string { return value.normalize("NFKC").toLowerCase(); }

function tokens(value: string): string[] {
  return normalize(value).match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

function coherentChunk(chunk: TextChunk): boolean {
  return chunk.startByte < chunk.endByte
    && contextChunkStorageIdV1(chunk.chunkId) === chunk.storageId
    && chunk.endByte - chunk.startByte === chunk.byteLength
    && Utf8.encode(chunk.text).byteLength === chunk.byteLength
    && createHash("sha256").update(chunk.text, "utf8").digest("hex") === chunk.payloadDigest
    && normalize(chunk.text) === chunk.searchProjection
    && digestJson({ chunkerRevision: chunk.chunkerRevision, endByte: chunk.endByte,
      representationDigest: chunk.representationDigest, representationId: chunk.representationId,
      sourceVersionId: chunk.sourceVersionId, startByte: chunk.startByte }) === chunk.chunkId;
}

function compareId(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

function compareChunkLocation(left: TextChunk, right: TextChunk): number {
  return compareId(left.sourceVersionId, right.sourceVersionId)
    || left.startByte - right.startByte
    || compareId(left.chunkId, right.chunkId);
}

/** Rank only a caller-authorized chunk projection. This function does not grant or re-check source access. */
export function rankAuthorizedChunksV1(inputValue: unknown): RankAuthorizedChunksResultV1 {
  const parsed = RankAuthorizedChunksRequestV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const { queries, chunks } = parsed.data;
  const started = performance.now();
  const queryKeys = new Set<string>();
  const queriesByObjective = new Map<string, z.infer<typeof SearchQueryV1>[]>();
  const normalizedQueries = new Map<string, { terms: string[]; phrases: string[] }>();
  for (const query of queries) {
    const key = `${query.objectiveId}:${query.round}`;
    if (queryKeys.has(key)) return { ok: false, reason: "INPUT_INVALID" };
    queryKeys.add(key);
    const variants = queriesByObjective.get(query.objectiveId) ?? [];
    variants.push(query);
    if (variants.length > CONTEXT_RANKING_POLICY_V1.maxVariantsPerObjective) return { ok: false, reason: "INPUT_INVALID" };
    queriesByObjective.set(query.objectiveId, variants);
    const queryTermCounts = new Map<string, number>();
    for (const term of tokens(query.text)) queryTermCounts.set(term, (queryTermCounts.get(term) ?? 0) + 1);
    const terms = [...queryTermCounts].sort((left, right) => right[1] - left[1] || compareId(left[0], right[0]))
      .slice(0, CONTEXT_RANKING_POLICY_V1.maxTermsPerQuery).map(([term]) => term);
    const phrases = [...new Set(query.exactPhrases.map((phrase) => normalize(phrase.trim())))].sort(compareId);
    if (terms.length === 0 && phrases.length === 0) return { ok: false, reason: "INPUT_INVALID" };
    normalizedQueries.set(key, { terms, phrases });
  }
  if (queriesByObjective.size > CONTEXT_RANKING_POLICY_V1.maxObjectives
    || [...queriesByObjective.values()].some((variants) => {
      variants.sort((left, right) => left.round - right.round);
      return variants[0]!.round !== 1 || (variants.length === 2 && variants[1]!.round !== 2);
    })) return { ok: false, reason: "INPUT_INVALID" };

  let totalChunkBytes = 0;
  const seenChunkIds = new Set<string>();
  const indexed: ChunkTokens[] = [];
  for (const chunk of chunks) {
    totalChunkBytes += chunk.byteLength;
    if (totalChunkBytes > CONTEXT_RANKING_POLICY_V1.maxAuthorizedTextBytes) {
      return { ok: false, reason: "AUTHORIZED_SET_TOO_LARGE" };
    }
    if (!coherentChunk(chunk) || seenChunkIds.has(chunk.chunkId)) return { ok: false, reason: "CHUNK_INTEGRITY_INVALID" };
    seenChunkIds.add(chunk.chunkId);
    const counts = new Map<string, number>();
    for (const token of tokens(chunk.searchProjection)) counts.set(token, (counts.get(token) ?? 0) + 1);
    indexed.push({ chunk, tokens: counts });
    if (indexed.length % 32 === 0 && performance.now() - started > CONTEXT_RANKING_POLICY_V1.hardDeadlineMs) {
      return { ok: false, reason: "DEADLINE_EXCEEDED" };
    }
  }
  const perObjective: RankedContextCandidateV1[][] = [];
  let overSoftDeadline = performance.now() - started > CONTEXT_RANKING_POLICY_V1.softDeadlineMs;
  const itemById = new Map(indexed.map((item) => [item.chunk.chunkId, item]));
  for (const [objectiveId, variants] of [...queriesByObjective].sort(([left], [right]) => compareId(left, right))) {
    const lexicalRanks = new Map<string, number>();
    const exactRanks = new Map<string, number>();
    for (const query of variants.sort((left, right) => left.round - right.round)) {
      const normalized = normalizedQueries.get(`${query.objectiveId}:${query.round}`);
      if (!normalized) return { ok: false, reason: "INPUT_INVALID" };
      const termSet = new Set(normalized.terms);
      const lexical: LexicalMatch[] = [];
      const exact: ExactMatch[] = [];
      let processed = 0;
      for (const item of indexed) {
        if (!item.chunk.visibleToObjectiveIds.includes(objectiveId)) continue;
        let matchedTerms = 0;
        let termFrequency = 0;
        for (const term of termSet) {
          const frequency = item.tokens.get(term) ?? 0;
          if (frequency > 0) { matchedTerms += 1; termFrequency += frequency; }
        }
        if (matchedTerms > 0) lexical.push({ item, matchedTerms, termFrequency });
        let matchedPhrases = 0;
        let firstPosition = Number.MAX_SAFE_INTEGER;
        for (const phrase of normalized.phrases) {
          const index = item.chunk.searchProjection.indexOf(phrase);
          if (index >= 0) { matchedPhrases += 1; firstPosition = Math.min(firstPosition, index); }
        }
        if (matchedPhrases > 0) exact.push({ item, matchedPhrases, firstPosition });
        processed += 1;
        if (processed % 32 === 0) {
          const elapsed = performance.now() - started;
          if (elapsed > CONTEXT_RANKING_POLICY_V1.hardDeadlineMs) return { ok: false, reason: "DEADLINE_EXCEEDED" };
          if (elapsed > CONTEXT_RANKING_POLICY_V1.softDeadlineMs) overSoftDeadline = true;
        }
      }
      lexical.sort((left, right) => right.matchedTerms - left.matchedTerms
        || right.termFrequency - left.termFrequency
        || compareId(left.item.chunk.chunkId, right.item.chunk.chunkId));
      exact.sort((left, right) => right.matchedPhrases - left.matchedPhrases
        || left.firstPosition - right.firstPosition
        || compareId(left.item.chunk.chunkId, right.item.chunk.chunkId));
      for (const [index, match] of lexical.slice(0, CONTEXT_RANKING_POLICY_V1.maxResultsPerObjective).entries()) {
        const previous = lexicalRanks.get(match.item.chunk.chunkId);
        if (previous === undefined || index + 1 < previous) lexicalRanks.set(match.item.chunk.chunkId, index + 1);
      }
      for (const [index, match] of exact.slice(0, CONTEXT_RANKING_POLICY_V1.maxResultsPerObjective).entries()) {
        const previous = exactRanks.get(match.item.chunk.chunkId);
        if (previous === undefined || index + 1 < previous) exactRanks.set(match.item.chunk.chunkId, index + 1);
      }
    }
    const resultIds = new Set([...lexicalRanks.keys(), ...exactRanks.keys()]);
    const ranked = [...resultIds].map((chunkId) => {
      const item = itemById.get(chunkId)!;
      const lexicalRank = lexicalRanks.get(chunkId) ?? null;
      const exactRank = exactRanks.get(chunkId) ?? null;
      const rankScore = (lexicalRank === null ? 0 : Math.floor(600_000 / (60 + lexicalRank)))
        + (exactRank === null ? 0 : Math.floor(400_000 / (60 + exactRank)));
      return { objectiveId, chunk: item.chunk, lexicalRank, exactRank, rankScore };
    }).sort((left, right) => right.rankScore - left.rankScore || compareChunkLocation(left.chunk, right.chunk));
    perObjective.push(ranked.slice(0, CONTEXT_RANKING_POLICY_V1.maxResultsPerObjective));
    if (performance.now() - started > CONTEXT_RANKING_POLICY_V1.hardDeadlineMs) return { ok: false, reason: "DEADLINE_EXCEEDED" };
    if (performance.now() - started > CONTEXT_RANKING_POLICY_V1.softDeadlineMs) overSoftDeadline = true;
  }
  const candidates: RankedContextCandidateV1[] = [];
  // Interleave objective result lists so the run cap cannot consume all slots for the first objective.
  for (let rankIndex = 0; rankIndex < CONTEXT_RANKING_POLICY_V1.maxResultsPerObjective
    && candidates.length < CONTEXT_RANKING_POLICY_V1.maxResultsPerRun; rankIndex += 1) {
    for (const objectiveResults of perObjective) {
      const candidate = objectiveResults[rankIndex];
      if (candidate) candidates.push(candidate);
      if (candidates.length >= CONTEXT_RANKING_POLICY_V1.maxResultsPerRun) break;
    }
  }
  return { ok: true, candidates, overSoftDeadline };
}
