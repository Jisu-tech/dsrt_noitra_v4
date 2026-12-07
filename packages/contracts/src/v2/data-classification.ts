import { z } from "zod";
import { sha256 } from "@noble/hashes/sha256";
import { canonicalize } from "json-canonicalize";
import { FutureInputClassificationEnvelopeV1 } from "./future-input.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const DataClass = z.enum([
  "credential_material", "financial_data", "health_data", "personal_data", "security_sensitive", "workspace_private",
]);
const DataClassIds = z.array(DataClass).min(1).max(6).refine((items) =>
  new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item));
const MatchedRuleIds = z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(16).refine((items) =>
  new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item));

/** Exact, content-free classifier output over one serialized provider request. */
export const ExactRequestClassificationReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  taxonomyRevision: z.literal("noitra-data-taxonomy-v1"),
  taxonomyDigest: Digest,
  classifierRevision: z.literal("noitra-provider-text-rules-v1"),
  contentDigest: Digest,
  requiredDataClasses: DataClassIds,
  matchedRuleIds: MatchedRuleIds,
  dataClassificationDigest: Digest,
}).superRefine((receipt, ctx) => {
  const { dataClassificationDigest, ...body } = receipt;
  if (digestCanonical(body) === dataClassificationDigest) return;
  ctx.addIssue({ code: "custom", path: ["dataClassificationDigest"],
    message: "Exact classification digest must cover its canonical receipt body." });
});

const ExactAuthority = z.strictObject({
  kind: z.literal("exact"),
  classificationDigest: Digest,
});
const FutureAuthority = z.strictObject({
  kind: z.literal("future_upper_set"),
  futureInputBoundDigest: Digest,
  envelope: FutureInputClassificationEnvelopeV1,
});

export const DataClassificationDispatchProofV1Body = z.strictObject({
  schemaVersion: z.literal(1),
  assurance: z.literal("exact_request_classified_within_route_authority"),
  requestPayloadDigest: Digest,
  routeBindingDigest: Digest,
  exactClassification: ExactRequestClassificationReceiptV1,
  routeAuthority: z.union([ExactAuthority, FutureAuthority]),
}).superRefine((proof, ctx) => {
  if (proof.routeAuthority.kind === "exact") {
    if (proof.routeAuthority.classificationDigest !== proof.exactClassification.dataClassificationDigest) {
      ctx.addIssue({ code: "custom", path: ["routeAuthority"],
        message: "Exact route authority must match the exact request classification." });
    }
    return;
  }
  const envelope = proof.routeAuthority.envelope;
  const { digest: envelopeDigest, ...envelopeBody } = envelope;
  if (proof.routeAuthority.futureInputBoundDigest !== envelope.futureInputBoundDigest
    || digestCanonical(envelopeBody) !== envelopeDigest
    || envelope.taxonomyDigest !== proof.exactClassification.taxonomyDigest
    || envelope.taxonomyRevision !== proof.exactClassification.taxonomyRevision
    || proof.exactClassification.requiredDataClasses.some((item) => !envelope.requiredDataClasses.includes(item))) {
    ctx.addIssue({ code: "custom", path: ["routeAuthority"],
      message: "Exact request classification must be contained by the sealed route upper set." });
  }
});

export const DataClassificationDispatchProofV1 = z.strictObject({
  ...DataClassificationDispatchProofV1Body.shape,
  digest: Digest,
}).superRefine((proof, ctx) => {
  const { digest, ...body } = proof;
  if (digestCanonical(body) !== digest) {
    ctx.addIssue({ code: "custom", path: ["digest"],
      message: "Dispatch classification proof digest must cover the exact receipt and route authority." });
  }
});

export type ExactRequestClassificationReceiptV1 = z.infer<typeof ExactRequestClassificationReceiptV1>;
export type DataClassificationDispatchProofV1 = z.infer<typeof DataClassificationDispatchProofV1>;

function digestCanonical(value: unknown): string {
  const canonical = canonicalize(value);
  if (canonical === undefined) return "";
  return Array.from(sha256(new TextEncoder().encode(canonical)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
