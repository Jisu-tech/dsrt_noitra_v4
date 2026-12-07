const DEFINITE_PREWRITE_FAILURE_CODES = new Set([
  "AUTH_UNAVAILABLE",
  "CREDENTIAL_VERIFICATION_UNAVAILABLE",
  "CREDENTIAL_SAVE_REJECTED",
  "PROVIDER_CATALOG_INVALID",
  "PROVIDER_CATALOG_UNAVAILABLE",
]);

const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type CredentialStatus = Readonly<{
  credentialHandleId: string;
  providerKey: string;
  state: string;
}>;

export function hasNewActiveCredentialForProvider(
  before: readonly CredentialStatus[],
  after: readonly CredentialStatus[],
  providerKey: string,
): boolean {
  const existingIds = new Set(
    before
      .filter((credential) => credential.providerKey === providerKey && credential.state === "active")
      .map((credential) => credential.credentialHandleId),
  );
  return after.some(
    (credential) =>
      credential.providerKey === providerKey &&
      credential.state === "active" &&
      !existingIds.has(credential.credentialHandleId),
  );
}

/** Generate a safe reference before sending the credential, so a lost reply is still diagnosable. */
export function createCredentialSaveRequestId(randomUUID: () => string = () => globalThis.crypto.randomUUID()): string {
  const requestId = randomUUID();
  if (!REQUEST_ID_PATTERN.test(requestId)) throw new Error("SECURE_REQUEST_ID_UNAVAILABLE");
  return requestId.toLowerCase();
}

export function credentialSaveUnconfirmedMessage(
  statusListRefreshed: boolean,
  supportReference?: string,
  newActiveCredentialAppeared = false,
): string {
  const message = statusListRefreshed
    ? newActiveCredentialAppeared
      ? "Noitra couldn't confirm the save response, but a new active key for this provider appears in the refreshed saved-key list. Do not submit it again."
      : "Noitra couldn't confirm the save response. The refreshed list shows no new active key for this provider, so you can retry the save once."
    : "Noitra couldn't confirm whether the key was saved, and the saved-key list could not be refreshed. Retry the status check before submitting the key again.";
  return supportReference ? `${message} Reference: ${supportReference}` : message;
}

export async function credentialSaveFailure(
  response: Response,
  fallback: string,
): Promise<{ message: string; definitelyNotSaved: boolean; supportReference?: string }> {
  try {
    const value: unknown = await response.json();
    if (value && typeof value === "object" && "error" in value) {
      const error = (value as { error?: unknown }).error;
      if (error && typeof error === "object" && "code" in error && "message" in error) {
        const code = (error as { code?: unknown }).code;
        const message = (error as { message?: unknown }).message;
        const requestId = (error as { requestId?: unknown }).requestId;
        if (typeof code === "string" && typeof message === "string") {
          return {
            message,
            // These named failures occur before the Vault write. Other server
            // failures may happen after a write and must remain ambiguous.
            definitelyNotSaved: response.status < 500 || DEFINITE_PREWRITE_FAILURE_CODES.has(code),
            ...(typeof requestId === "string" && REQUEST_ID_PATTERN.test(requestId)
              ? { supportReference: requestId }
              : {}),
          };
        }
      }
    }
  } catch {
    // Without the structured API envelope, a server failure cannot establish
    // whether the write completed.
  }
  return { message: fallback, definitelyNotSaved: response.status < 500 };
}
