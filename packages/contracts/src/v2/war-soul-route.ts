import { WorkRouteSelectionV2 } from "./work-route.js";
import { z } from "zod";

const Uuid = z.uuid();
const PositiveBigint = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n, "Value must fit a PostgreSQL bigint.");
const UserText = z.string().refine(
  (value) => value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= 16_384,
  "Text must contain non-whitespace content and be at most 16 KiB in UTF-8.",
);

const WarSoulByokSelectionV2 = WorkRouteSelectionV2.refine(
  (selection) => selection.kind === "byok_model",
  "War Soul requires one exact BYOK model and credential pin.",
);

/** One frozen input and one selected deployment for both War Soul lanes. */
export const WarSoulRouteQuoteRequestV2 = z.strictObject({
  schemaVersion: z.literal(2),
  mode: z.strictObject({ kind: z.literal("war_soul"), routeSelection: WarSoulByokSelectionV2 }),
  input: z.strictObject({
    text: UserText,
    // Attachments stay closed until their exact contents are represented in both lane proofs.
    attachmentIds: z.tuple([]),
  }),
});

export const WarSoulRouteAdmissionRequestV2 = WarSoulRouteQuoteRequestV2.extend({ quoteId: Uuid });

const WarSoulResourceLimitV2 = z.strictObject({
  resourceUnit: z.enum(["token", "request", "compute_ms"]),
  perRunUnits: PositiveBigint,
  rawLaneUnits: PositiveBigint,
  soulLaneUnits: PositiveBigint,
  rollingUnits: PositiveBigint,
}).superRefine((limit, ctx) => {
  if (BigInt(limit.rawLaneUnits) + BigInt(limit.soulLaneUnits) > BigInt(limit.perRunUnits)) {
    ctx.addIssue({ code: "custom", path: ["perRunUnits"], message: "Lane limits must fit within the per-run resource limit." });
  }
  if (BigInt(limit.perRunUnits) > BigInt(limit.rollingUnits)) {
    ctx.addIssue({ code: "custom", path: ["rollingUnits"], message: "The rolling resource limit must cover at least one full run." });
  }
});

/** Internal exposure holds are not a cap or estimate of the provider invoice. */
export const WarSoulExecutionExposureV2 = z.strictObject({
  schemaVersion: z.literal(1),
  resourceUnit: z.literal("provider_exposure_micros"),
  perRunUsdMicros: PositiveBigint,
  rawLaneUsdMicros: PositiveBigint,
  soulLaneUsdMicros: PositiveBigint,
  rollingWindowSeconds: z.number().int().min(60).max(2_678_400),
  rollingUsdMicros: PositiveBigint,
  resourceLimits: z.array(WarSoulResourceLimitV2).length(3),
  reservationStatus: z.literal("not_reserved"),
  providerInvoiceCap: z.literal(false),
}).superRefine((limits, ctx) => {
  if (BigInt(limits.rawLaneUsdMicros) + BigInt(limits.soulLaneUsdMicros) > BigInt(limits.perRunUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["perRunUsdMicros"], message: "Lane limits must fit within the per-run exposure limit." });
  }
  if (BigInt(limits.perRunUsdMicros) > BigInt(limits.rollingUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["rollingUsdMicros"], message: "The rolling exposure limit must cover at least one full run." });
  }
  const units = ["token", "request", "compute_ms"];
  if (limits.resourceLimits.some((limit, index) => limit.resourceUnit !== units[index])) {
    ctx.addIssue({ code: "custom", path: ["resourceLimits"], message: "Resource limits must include token, request, and compute_ms in canonical order." });
  }
});

export const WarSoulRouteQuoteResponseV2 = z.strictObject({
  schemaVersion: z.literal(2),
  quoteId: Uuid,
  expiresAt: z.iso.datetime(),
  mode: z.literal("war_soul"),
  profile: z.literal("live"),
  providerBilling: z.literal("direct_to_provider"),
  providerCostEstimateUsdMicros: z.null(),
  executionExposure: WarSoulExecutionExposureV2,
  costModelRevision: z.string().min(1).max(128),
  costModelDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

const WarSoulLaneReceiptV2 = z.strictObject({ id: Uuid, kind: z.enum(["raw", "soul"]) });

/** The receipt proves both comparison lanes were admitted in one transaction. */
export const WarSoulRouteAdmissionReceiptV2 = z.strictObject({
  schemaVersion: z.literal(2),
  runId: Uuid,
  status: z.literal("queued"),
  mode: z.literal("war_soul"),
  providerBilling: z.literal("direct_to_provider"),
  providerCostEstimateUsdMicros: z.null(),
  reservationStatus: z.literal("held"),
  providerInvoiceCap: z.literal(false),
  lanes: z.array(WarSoulLaneReceiptV2).length(2).refine((lanes) =>
    lanes[0]?.kind === "raw" && lanes[1]?.kind === "soul" && lanes[0].id !== lanes[1].id,
  "War Soul lanes must be distinct and ordered Raw then DSRT Soul."),
  admittedAt: z.iso.datetime(),
  statusUrl: z.string().regex(/^\/api\/v1\/workspaces\/[0-9a-f-]{36}\/runs\/[0-9a-f-]{36}$/),
});

export type WarSoulRouteQuoteRequestV2 = z.infer<typeof WarSoulRouteQuoteRequestV2>;
export type WarSoulRouteAdmissionRequestV2 = z.infer<typeof WarSoulRouteAdmissionRequestV2>;
export type WarSoulRouteQuoteResponseV2 = z.infer<typeof WarSoulRouteQuoteResponseV2>;
export type WarSoulRouteAdmissionReceiptV2 = z.infer<typeof WarSoulRouteAdmissionReceiptV2>;
export type WarSoulExecutionExposureV2 = z.infer<typeof WarSoulExecutionExposureV2>;
