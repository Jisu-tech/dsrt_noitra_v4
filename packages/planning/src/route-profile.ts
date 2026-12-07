import { Buffer } from "node:buffer";
import { canonicalJson, digestJson } from "@noitra/admission";
import { RouteCostModelV1 } from "@noitra/contracts/v1";
import { z } from "zod";
import { RouteSearchPolicyV1 } from "./route-search.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const RouteProfileReadV1 = z.strictObject({
  policyRevisionId: z.uuid(),
  policyRevision: Id,
  dataPolicyDigest: Digest,
  catalogSnapshotId: z.uuid(),
  catalogDigest: Digest,
  catalogPublishedAtUtc: z.iso.datetime(),
  catalogExpiresAtUtc: z.iso.datetime(),
  routePolicy: RouteSearchPolicyV1,
  routePolicyDigest: Digest,
  canonicalRoutePolicyBase64: z.string().min(1).max(131_072),
  costModelRevisionId: z.uuid(),
  costModelRevision: Id,
  costModelDigest: Digest,
  costModel: z.record(z.string(), z.unknown()),
  canonicalCostModelBase64: z.string().min(1).max(131_072),
});

export type VerifiedRouteProfileV1 = {
  schemaVersion: 1;
  policyRevisionId: string;
  policyRevision: string;
  dataPolicyDigest: string;
  catalogSnapshotId: string;
  catalogDigest: string;
  catalogPublishedAtUtc: string;
  catalogExpiresAtUtc: string;
  routePolicy: z.infer<typeof RouteSearchPolicyV1>;
  routePolicyDigest: string;
  costModelRevisionId: string;
  costModelRevision: string;
  costModelDigest: string;
  costModel: z.infer<typeof RouteCostModelV1>;
};

export type RouteProfileValidationErrorV1 =
  | "PROFILE_INVALID"
  | "ROUTE_POLICY_PIN_MISMATCH"
  | "ROUTE_POLICY_DIGEST_MISMATCH"
  | "ROUTE_POLICY_CANONICAL_BYTES_MISMATCH"
  | "COST_MODEL_PIN_MISMATCH"
  | "COST_MODEL_DIGEST_MISMATCH"
  | "COST_MODEL_CANONICAL_BYTES_MISMATCH";

export type RouteProfileValidationResultV1 =
  | { ok: false; reason: RouteProfileValidationErrorV1 }
  | { ok: true; profile: VerifiedRouteProfileV1 };

/** Verify the exact immutable profile body, its digest, and the canonical bytes returned by the SQL reader. */
export function validatePinnedRouteProfileV1(value: unknown): RouteProfileValidationResultV1 {
  const parsed = RouteProfileReadV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "PROFILE_INVALID" };
  const profile = parsed.data;
  if (profile.routePolicy.revision !== profile.policyRevision) return { ok: false, reason: "ROUTE_POLICY_PIN_MISMATCH" };
  if (digestJson(profile.routePolicy) !== profile.routePolicyDigest) return { ok: false, reason: "ROUTE_POLICY_DIGEST_MISMATCH" };
  const routePolicyBytes = canonicalBytes(profile.canonicalRoutePolicyBase64);
  if (!routePolicyBytes || !routePolicyBytes.equals(Buffer.from(canonicalJson(profile.routePolicy), "utf8"))) {
    return { ok: false, reason: "ROUTE_POLICY_CANONICAL_BYTES_MISMATCH" };
  }

  const costModelBodyDigest = digestJson(profile.costModel);
  if (profile.costModel.revision !== profile.costModelRevision
    || profile.costModel.catalogSnapshotId !== profile.catalogSnapshotId) {
    return { ok: false, reason: "COST_MODEL_PIN_MISMATCH" };
  }
  if (costModelBodyDigest !== profile.costModelDigest) return { ok: false, reason: "COST_MODEL_DIGEST_MISMATCH" };
  const costModelBytes = canonicalBytes(profile.canonicalCostModelBase64);
  if (!costModelBytes || !costModelBytes.equals(Buffer.from(canonicalJson(profile.costModel), "utf8"))) {
    return { ok: false, reason: "COST_MODEL_CANONICAL_BYTES_MISMATCH" };
  }
  const costModel = RouteCostModelV1.safeParse({ ...profile.costModel, digest: profile.costModelDigest });
  if (!costModel.success || digestJson(profile.costModel) !== costModel.data.digest) {
    return { ok: false, reason: "COST_MODEL_DIGEST_MISMATCH" };
  }
  return {
    ok: true,
    profile: {
      schemaVersion: 1,
      policyRevisionId: profile.policyRevisionId,
      policyRevision: profile.policyRevision,
      dataPolicyDigest: profile.dataPolicyDigest,
      catalogSnapshotId: profile.catalogSnapshotId,
      catalogDigest: profile.catalogDigest,
      catalogPublishedAtUtc: profile.catalogPublishedAtUtc,
      catalogExpiresAtUtc: profile.catalogExpiresAtUtc,
      routePolicy: profile.routePolicy,
      routePolicyDigest: profile.routePolicyDigest,
      costModelRevisionId: profile.costModelRevisionId,
      costModelRevision: profile.costModelRevision,
      costModelDigest: profile.costModelDigest,
      costModel: costModel.data,
    },
  };
}

function canonicalBytes(encoded: string): Buffer | null {
  const compact = encoded.replace(/[\r\n\t ]/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) return null;
  const decoded = Buffer.from(compact, "base64");
  return decoded.toString("base64") === compact ? decoded : null;
}
