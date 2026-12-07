import { z } from "zod";

const SafeRef = z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const ProviderKey = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/);
const Epoch = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
const ScopeKind = z.enum(["account", "organization", "project", "workspace"]);

/** Owner assertion connecting an exact BYOK credential epoch to billing scope. */
export const ProviderBillingAttributionV1 = z.strictObject({
  attributionId: z.uuid(),
  credentialHandleId: z.uuid(),
  credentialEpoch: Epoch,
  providerKey: ProviderKey,
  billingAccountRef: SafeRef,
  providerScopeKind: ScopeKind,
  providerScopeRef: SafeRef,
  assertionKind: z.literal("workspace_owner_attestation"),
  createdAtUtc: z.iso.datetime(),
  state: z.enum(["owner_attested", "revoked"]),
  settlementEligible: z.literal(false),
});

export const ProviderBillingAttributionListV1 = z.strictObject({
  schemaVersion: z.literal(1),
  canManage: z.boolean(),
  credentialHandles: z.array(z.strictObject({
    credentialHandleId: z.uuid(), providerKey: ProviderKey, epoch: Epoch, state: z.literal("active"),
  })).max(256),
  attributions: z.array(ProviderBillingAttributionV1).max(100),
  settlementEligible: z.literal(false),
}).superRefine((value, ctx) => {
  if (!value.canManage && (value.credentialHandles.length > 0 || value.attributions.length > 0)) {
    ctx.addIssue({ code: "custom", message: "Read-only members cannot receive owner billing-attribution data." });
  }
  if (new Set(value.credentialHandles.map((item) => item.credentialHandleId)).size !== value.credentialHandles.length
    || new Set(value.attributions.map((item) => item.attributionId)).size !== value.attributions.length) {
    ctx.addIssue({ code: "custom", message: "Credential handles and attribution IDs must be unique." });
  }
});

export const ProviderBillingAttributionCreateRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attributionId: z.uuid(),
  credentialHandleId: z.uuid(),
  credentialEpoch: Epoch,
  billingAccountRef: SafeRef,
  providerScopeKind: ScopeKind,
  providerScopeRef: SafeRef,
  confirmation: z.literal("I_CONFIRM_PROVIDER_BILLING_ACCOUNT_OWNERSHIP"),
});

export const ProviderBillingAttributionReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attributionId: z.uuid(),
  credentialHandleId: z.uuid(),
  credentialEpoch: Epoch,
  providerKey: ProviderKey,
  billingAccountRef: SafeRef,
  providerScopeKind: ScopeKind,
  providerScopeRef: SafeRef,
  assertionKind: z.literal("workspace_owner_attestation"),
  settlementEligible: z.literal(false),
  replayed: z.boolean(),
});

export const ProviderBillingAttributionRevokeRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attributionId: z.uuid(),
  confirmation: z.literal("REVOKE_PROVIDER_BILLING_ATTRIBUTION"),
});

export const ProviderBillingAttributionRevokeReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attributionId: z.uuid(),
  state: z.literal("revoked"),
  settlementEligible: z.literal(false),
  replayed: z.boolean(),
});

export type ProviderBillingAttribution = z.infer<typeof ProviderBillingAttributionV1>;
export type ProviderBillingAttributionList = z.infer<typeof ProviderBillingAttributionListV1>;
export type ProviderBillingAttributionCreateRequest = z.infer<typeof ProviderBillingAttributionCreateRequestV1>;
