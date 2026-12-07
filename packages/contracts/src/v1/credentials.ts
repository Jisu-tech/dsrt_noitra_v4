import { z } from "zod";

const ProviderKeyV1 = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/);
const EpochV1 = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
export const BYOK_DATA_CLASSES_V1 = [
  "credential_material", "financial_data", "health_data", "personal_data",
  "security_sensitive", "workspace_private",
] as const;
export const ByokDataClassV1 = z.enum(BYOK_DATA_CLASSES_V1);
const ByokDataClassSetV1 = z.array(ByokDataClassV1).min(1).max(BYOK_DATA_CLASSES_V1.length)
  .refine((values) => new Set(values).size === values.length
    && values.every((value, index) => index === 0 || values[index - 1]! < value));
export const ByokAllowedDataClassesV1 = ByokDataClassSetV1.refine((values) => values.includes("workspace_private"),
  "Workspace-private data permission is required because every task includes workspace-derived text.");
export const ByokCredentialModelV1 = z.strictObject({
  modelId: z.string().min(1).max(256),
  displayName: z.string().min(1).max(256),
  lifecycle: z.enum(["active", "deprecated", "retired", "unknown"]),
  // PostgreSQL timestamptz JSON values include an explicit UTC offset.
  observedAtUtc: z.iso.datetime({ offset: true }),
});

/** Metadata only. Secret material and Vault references are never part of web contracts. */
export const ByokCredentialManagementV1 = z.strictObject({
  schemaVersion: z.literal(1),
  canManageCredentials: z.boolean(),
  providers: z.array(z.strictObject({ providerKey: ProviderKeyV1, displayName: z.string().min(1).max(200) })).max(128),
  credentials: z.array(z.strictObject({
    credentialHandleId: z.uuid(),
    providerKey: ProviderKeyV1,
    epoch: EpochV1,
    state: z.enum(["active", "revoked", "expired"]),
    allowedDataClasses: ByokAllowedDataClassesV1,
    createdAtUtc: z.iso.datetime({ offset: true }),
    providerVerifiedAtUtc: z.iso.datetime({ offset: true }).nullable(),
    providerCatalogTruncated: z.boolean(),
  })).max(256),
}).superRefine((value, ctx) => {
  if (new Set(value.providers.map((provider) => provider.providerKey)).size !== value.providers.length
    || new Set(value.credentials.map((credential) => credential.credentialHandleId)).size !== value.credentials.length) {
    ctx.addIssue({ code: "custom", message: "Credential providers and handles must be unique." });
  }
});
export const ByokCredentialModelListV1 = z.strictObject({
  schemaVersion: z.literal(1),
  credentialHandleId: z.uuid(),
  providerKey: ProviderKeyV1,
  providerVerifiedAtUtc: z.iso.datetime({ offset: true }),
  providerCatalogTruncated: z.boolean(),
  models: z.array(ByokCredentialModelV1).max(2_000),
});

export const ByokCredentialCreateRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerKey: ProviderKeyV1,
  allowedDataClasses: ByokAllowedDataClassesV1,
  // Provider keys are opaque printable ASCII; reject whitespace and control bytes.
  apiKey: z.string().regex(/^[\x21-\x7e]{16,16384}$/),
});

export const ByokCredentialMutationResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  credentialHandleId: z.uuid(),
  providerKey: ProviderKeyV1,
  epoch: EpochV1,
  state: z.enum(["active", "revoked"]),
  allowedDataClasses: ByokAllowedDataClassesV1,
  createdAtUtc: z.iso.datetime({ offset: true }).optional(),
  providerVerifiedAtUtc: z.iso.datetime({ offset: true }).optional(),
  providerCatalogTruncated: z.boolean().optional(),
  models: z.array(ByokCredentialModelV1).max(2_000).optional(),
});

/** Current execution-route options, distinct from account-listed model metadata. */
export const ByokExecutionRouteOptionsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  credentialHandleId: z.uuid(),
  truncated: z.boolean(),
  routes: z.array(z.strictObject({
    bindingId: z.uuid(),
    credentialHandleId: z.uuid(),
    credentialEpoch: EpochV1,
    providerKey: ProviderKeyV1,
    modelId: z.string().min(1).max(256).regex(/^[^\u0000-\u0020\u007f]+$/),
    displayName: z.string().min(1).max(256),
    modelIdentityId: z.uuid(),
    deploymentRevisionId: z.uuid(),
    operation: z.literal("model.generate"),
    surfaceId: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1"]),
    catalogObservedAtUtc: z.iso.datetime({ offset: true }),
    authorityCapturedAtUtc: z.iso.datetime({ offset: true }),
  })).max(256),
});

/** A content-free request for the platform registry operator to review one
 * provider-listed model. A pending request does not authorize inference. */
export const ByokModelRouteReviewRequestBodyV1 = z.strictObject({
  modelId: z.string().min(1).max(256).regex(/^[^\u0000-\u0020\u007f]+$/),
});
export const ByokModelRouteReviewRequestReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  credentialHandleId: z.uuid(),
  requestId: z.uuid(),
  modelId: z.string().min(1).max(256).regex(/^[^\u0000-\u0020\u007f]+$/),
  requestedAtUtc: z.iso.datetime({ offset: true }),
  status: z.enum(["review_pending", "available"]),
});
export const ByokModelRouteReviewRequestsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  credentialHandleId: z.uuid(),
  requests: z.array(z.strictObject({
    requestId: z.uuid(),
    modelId: z.string().min(1).max(256).regex(/^[^\u0000-\u0020\u007f]+$/),
    providerKey: ProviderKeyV1,
    requestedAtUtc: z.iso.datetime({ offset: true }),
    status: z.enum(["review_pending", "available"]),
  })).max(2_000),
});

export type ByokCredentialManagement = z.infer<typeof ByokCredentialManagementV1>;
export type ByokCredentialCreateRequest = z.infer<typeof ByokCredentialCreateRequestV1>;
export type ByokCredentialMutationResponse = z.infer<typeof ByokCredentialMutationResponseV1>;
export type ByokExecutionRouteOptions = z.infer<typeof ByokExecutionRouteOptionsV1>;
export type ByokModelRouteReviewRequestBody = z.infer<typeof ByokModelRouteReviewRequestBodyV1>;
export type ByokModelRouteReviewRequestReceipt = z.infer<typeof ByokModelRouteReviewRequestReceiptV1>;
export type ByokModelRouteReviewRequests = z.infer<typeof ByokModelRouteReviewRequestsV1>;
