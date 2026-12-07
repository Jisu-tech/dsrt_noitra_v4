import { createHash } from "node:crypto";
import { canonicalJson, digestJson } from "@noitra/admission";
import { NoitraExtractiveAnswerCandidateV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const EvidenceLink = z.strictObject({
  fragmentId: Id,
  startByte: z.number().int().min(0).max(2_147_483_647),
  endByte: z.number().int().min(1).max(2_147_483_647),
  quote: z.string().min(1).max(16_384),
}).refine((item) => item.startByte < item.endByte);
const Claim = z.strictObject({
  claimId: Id,
  text: z.string().min(1).max(16_384),
  evidence: z.array(EvidenceLink).min(1).max(16),
}).refine((claim) => new Set(claim.evidence.map((item) => `${item.fragmentId}\0${item.startByte}\0${item.endByte}`)).size === claim.evidence.length);
const Candidate = z.strictObject({
  schemaVersion: z.literal(1),
  claims: z.array(Claim).min(1).max(128),
}).refine((value) => new Set(value.claims.map((claim) => claim.claimId)).size === value.claims.length);
const AuthorizedFragment = z.strictObject({
  fragmentId: Id,
  sourceVersionId: Id,
  representationId: Id,
  representationDigest: Digest,
  fragmentDigest: Digest,
  sourceStartByte: z.number().int().min(0).max(2_147_483_647),
  sourceEndByte: z.number().int().min(1).max(2_147_483_647),
  bytes: z.instanceof(Uint8Array).refine((value) => value.byteLength > 0 && value.byteLength <= 256 * 1024),
}).refine((item) => item.sourceStartByte < item.sourceEndByte
  && item.sourceEndByte - item.sourceStartByte === item.bytes.byteLength);
const Input = z.strictObject({
  candidateBytes: z.instanceof(Uint8Array).refine((value) => value.byteLength > 0 && value.byteLength <= 256 * 1024),
  authorizedFragments: z.array(AuthorizedFragment).min(1).max(64),
});

export type AuthorizedSourceFragmentV1 = z.infer<typeof AuthorizedFragment>;
export type SourceSpanLinkageResultV1 =
  | {
    status: "evaluated";
    schemaVersion: 1;
    interpretation: "exact_source_span_linkage_only";
    candidateFormat: "noitra.claims.v1" | "noitra.extractive-answer.v1";
    candidateDigest: string;
    overall: "all_linked" | "unlinked_evidence";
    claims: Array<{ claimId: string; links: Array<{
      fragmentId: string;
      sourceVersionId: string | null;
      representationId: string | null;
      representationDigest: string | null;
      fragmentDigest: string | null;
      sourceStartByte: number | null;
      sourceEndByte: number | null;
      startByte: number;
      endByte: number;
      verdict: "exact_match" | "fragment_missing" | "fragment_digest_mismatch" | "span_invalid" | "quote_mismatch";
    }> }>;
    digest: string;
  }
  | { status: "unavailable"; reason: "INPUT_INVALID" | "CANDIDATE_NOT_CANONICAL_JSON" | "CANDIDATE_JSON_INVALID" | "DUPLICATE_FRAGMENT" };

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Confirms exact quotes within the live, scoped text fragments supplied by the
 * worker's access-checked context reader. Candidate offsets are relative to the
 * fragment; output offsets are also bound to the original representation span.
 * This proves byte linkage only, not that the cited text entails the claim.
 */
export function verifyExactSourceSpanLinkageV1(inputValue: unknown): SourceSpanLinkageResultV1 {
  const parsed = Input.safeParse(inputValue);
  if (!parsed.success) return { status: "unavailable", reason: "INPUT_INVALID" };
  const input = parsed.data;
  const fragments = new Map<string, z.infer<typeof AuthorizedFragment>>();
  for (const suppliedFragment of input.authorizedFragments) {
    const fragment = { ...suppliedFragment, bytes: Uint8Array.from(suppliedFragment.bytes) };
    if (fragments.has(fragment.fragmentId)) return { status: "unavailable", reason: "DUPLICATE_FRAGMENT" };
    fragments.set(fragment.fragmentId, fragment);
  }

  const candidateBytes = Uint8Array.from(input.candidateBytes);
  const candidateDigest = sha256(candidateBytes);
  let decoded: unknown;
  let canonicalBytes: Uint8Array;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(candidateBytes);
    decoded = JSON.parse(text) as unknown;
    canonicalBytes = new TextEncoder().encode(canonicalJson(decoded));
  } catch {
    return { status: "unavailable", reason: "CANDIDATE_JSON_INVALID" };
  }
  if (canonicalBytes.byteLength !== candidateBytes.byteLength
    || canonicalBytes.some((byte, index) => byte !== candidateBytes[index])) {
    return { status: "unavailable", reason: "CANDIDATE_NOT_CANONICAL_JSON" };
  }
  let candidateFormat: "noitra.claims.v1" | "noitra.extractive-answer.v1";
  let claims: Array<z.infer<typeof Claim>>;
  const claimsCandidate = Candidate.safeParse(decoded);
  if (claimsCandidate.success) {
    candidateFormat = "noitra.claims.v1";
    claims = claimsCandidate.data.claims;
  } else {
    const extractiveCandidate = NoitraExtractiveAnswerCandidateV1.safeParse(decoded);
    if (!extractiveCandidate.success) return { status: "unavailable", reason: "CANDIDATE_JSON_INVALID" };
    candidateFormat = "noitra.extractive-answer.v1";
    claims = extractiveCandidate.data.excerpts.map((excerpt) => ({
      claimId: excerpt.excerptId,
      text: excerpt.text,
      evidence: [{ fragmentId: excerpt.fragmentId, startByte: excerpt.startByte,
        endByte: excerpt.endByte, quote: excerpt.text }],
    }));
  }

  let allLinked = true;
  const linkedClaims = claims.map((claim) => ({
    claimId: claim.claimId,
    links: claim.evidence.map((link) => {
      const fragment = fragments.get(link.fragmentId);
      let verdict: "exact_match" | "fragment_missing" | "fragment_digest_mismatch" | "span_invalid" | "quote_mismatch";
      if (!fragment) verdict = "fragment_missing";
      else if (sha256(fragment.bytes) !== fragment.fragmentDigest) verdict = "fragment_digest_mismatch";
      else if (link.endByte > fragment.bytes.byteLength) verdict = "span_invalid";
      else {
        try {
          const spanText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
            .decode(fragment.bytes.subarray(link.startByte, link.endByte));
          verdict = spanText === link.quote ? "exact_match" : "quote_mismatch";
        } catch {
          verdict = "span_invalid";
        }
      }
      if (verdict !== "exact_match") allLinked = false;
      return {
        fragmentId: link.fragmentId,
        sourceVersionId: fragment?.sourceVersionId ?? null,
        representationId: fragment?.representationId ?? null,
        representationDigest: fragment?.representationDigest ?? null,
        fragmentDigest: fragment?.fragmentDigest ?? null,
        sourceStartByte: fragment?.sourceStartByte ?? null,
        sourceEndByte: fragment?.sourceEndByte ?? null,
        startByte: link.startByte,
        endByte: link.endByte,
        verdict,
      };
    }),
  }));
  const body = {
    schemaVersion: 1 as const,
    interpretation: "exact_source_span_linkage_only" as const,
    candidateFormat,
    candidateDigest,
    overall: allLinked ? "all_linked" as const : "unlinked_evidence" as const,
    claims: linkedClaims,
  };
  return { status: "evaluated", ...body, digest: digestJson({ status: "evaluated", ...body }) };
}
