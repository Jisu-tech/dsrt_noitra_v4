import { RouteBindingV1 } from "../v1/routing.js";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const DigestSet = z.array(Digest).max(1024).refine((items) =>
  new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item));

/** V2 receipt wrapper over the existing allocation-bearing route binding. */
export const CalibratedRouteBindingV2Body = z.strictObject({
  schemaVersion: z.literal(2),
  calibratedRouteDecisionDigest: Digest,
  tokenFitEvidenceDigests: DigestSet,
  costEnvelopeDigests: DigestSet,
  allocationBinding: RouteBindingV1,
});
export const CalibratedRouteBindingV2 = z.strictObject({
  ...CalibratedRouteBindingV2Body.shape,
  digest: Digest,
});
export type CalibratedRouteBindingV2 = z.infer<typeof CalibratedRouteBindingV2>;
