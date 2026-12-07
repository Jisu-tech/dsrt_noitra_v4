import { WorkRouteSelectionPinV1 } from "../v1/routing.js";
import { z } from "zod";

const Uuid = z.uuid();
const PositiveBigint = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n, "Value must fit a PostgreSQL bigint.");
const UserText = z.string().refine(
  (value) => value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= 16_384,
  "Text must contain non-whitespace content and be at most 16 KiB in UTF-8.",
);

/**
 * Explicit Work route choice for the version-2 API. BYOK choices identify only
 * the workspace credential epoch, exact effective route binding and
 * provider-listed model. The server must resolve provider identity,
 * deployment, endpoint, entitlement, policy and tariff from trusted sources
 * before it can quote or dispatch.
 */
export const WorkRouteSelectionV2 = WorkRouteSelectionPinV1;

const WorkByokResourceLimitV2 = z.strictObject({
  resourceUnit: z.enum(["token", "request", "compute_ms"]),
  perRunUnits: PositiveBigint,
  rawLaneUnits: PositiveBigint,
  noitraLaneUnits: PositiveBigint,
  rollingUnits: PositiveBigint,
}).superRefine((limit, ctx) => {
  if (BigInt(limit.rawLaneUnits) + BigInt(limit.noitraLaneUnits) > BigInt(limit.perRunUnits)) {
    ctx.addIssue({ code: "custom", path: ["perRunUnits"], message: "Lane limits must fit within the per-run resource limit." });
  }
  if (BigInt(limit.perRunUnits) > BigInt(limit.rollingUnits)) {
    ctx.addIssue({ code: "custom", path: ["rollingUnits"], message: "The rolling resource limit must cover at least one full run." });
  }
});

/** Quote-time task proposal. The explicit route selection is included in its digest. */
export const WorkRouteQuoteRequestV2 = z.strictObject({
  schemaVersion: z.literal(2),
  mode: z.strictObject({ kind: z.literal("work"), routeSelection: WorkRouteSelectionV2 }),
  input: z.strictObject({
    text: UserText,
    // The current plan-free raw BYOK contract serializes exactly one text message.
    // Reject attachments at quote/admission time until their admitted content is
    // represented in classification, token-fit, and both provider serializers.
    attachmentIds: z.tuple([]),
  }),
});

/** Admission must replay the exact quote proposal, including the selected model and credential. */
export const WorkRouteAdmissionRequestV2 = WorkRouteQuoteRequestV2.extend({ quoteId: Uuid });

/** Provider-direct billing is explicit; this response makes no uncomputed price claim. */
export const WorkByokExecutionExposureV2 = z.strictObject({
  schemaVersion: z.literal(1),
  resourceUnit: z.literal("provider_exposure_micros"),
  perRunUsdMicros: PositiveBigint,
  rawLaneUsdMicros: PositiveBigint,
  noitraLaneUsdMicros: PositiveBigint,
  rollingWindowSeconds: z.number().int().min(60).max(2_678_400),
  rollingUsdMicros: PositiveBigint,
  resourceLimits: z.array(WorkByokResourceLimitV2).length(3),
  reservationStatus: z.literal("not_reserved"),
  providerInvoiceCap: z.literal(false),
}).superRefine((limits, ctx) => {
  if (BigInt(limits.rawLaneUsdMicros) + BigInt(limits.noitraLaneUsdMicros) > BigInt(limits.perRunUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["perRunUsdMicros"], message: "Lane limits must fit within the per-run exposure limit." });
  }
  if (BigInt(limits.perRunUsdMicros) > BigInt(limits.rollingUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["rollingUsdMicros"], message: "The rolling exposure limit must cover at least one full run." });
  }
  const requiredUnits = ["token", "request", "compute_ms"];
  if (limits.resourceLimits.some((limit, index) => limit.resourceUnit !== requiredUnits[index])) {
    ctx.addIssue({ code: "custom", path: ["resourceLimits"], message: "Resource limits must include token, request, and compute_ms in canonical order." });
  }
});

export const WorkRouteQuoteResponseV2 = z.strictObject({
  schemaVersion: z.literal(2),
  quoteId: Uuid,
  expiresAt: z.iso.datetime(),
  mode: z.literal("work"),
  profile: z.literal("live"),
  providerBilling: z.literal("direct_to_provider"),
  providerCostEstimateUsdMicros: z.null(),
  executionExposure: WorkByokExecutionExposureV2,
  costModelRevision: z.string().min(1).max(128),
  costModelDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

const WorkByokLaneReceiptV2 = z.strictObject({
  id: Uuid,
  kind: z.enum(["raw", "noitra"]),
});

/**
 * Admission receipt for a provider-direct comparison run. Both lanes must be
 * created atomically; the receipt discloses internal holds without implying
 * that those holds cap the provider's invoice.
 */
export const WorkRouteAdmissionReceiptV2 = z.strictObject({
  schemaVersion: z.literal(2),
  runId: Uuid,
  status: z.literal("queued"),
  mode: z.literal("work"),
  providerBilling: z.literal("direct_to_provider"),
  providerCostEstimateUsdMicros: z.null(),
  reservationStatus: z.literal("held"),
  providerInvoiceCap: z.literal(false),
  lanes: z.array(WorkByokLaneReceiptV2).length(2).refine((lanes) =>
    lanes[0]?.kind === "raw" && lanes[1]?.kind === "noitra" && lanes[0].id !== lanes[1].id,
  "BYOK comparison lanes must be distinct and ordered raw then Noitra."),
  admittedAt: z.iso.datetime(),
  statusUrl: z.string().regex(/^\/api\/v1\/workspaces\/[0-9a-f-]{36}\/runs\/[0-9a-f-]{36}$/),
});

export type WorkRouteSelectionV2 = z.infer<typeof WorkRouteSelectionV2>;
export type WorkRouteQuoteRequestV2 = z.infer<typeof WorkRouteQuoteRequestV2>;
export type WorkRouteAdmissionRequestV2 = z.infer<typeof WorkRouteAdmissionRequestV2>;
export type WorkRouteQuoteResponseV2 = z.infer<typeof WorkRouteQuoteResponseV2>;
export type WorkRouteAdmissionReceiptV2 = z.infer<typeof WorkRouteAdmissionReceiptV2>;
export type WorkByokExecutionExposureV2 = z.infer<typeof WorkByokExecutionExposureV2>;
