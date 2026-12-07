"use client";

import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import {
  ApiErrorV1,
  BYOK_DATA_CLASSES_V1,
  ByokCredentialCreateRequestV1,
  ByokCredentialManagementV1,
  ByokCredentialModelListV1,
  ByokCredentialMutationResponseV1,
  ByokExecutionRouteOptionsV1,
  ByokModelRouteReviewRequestBodyV1,
  ByokModelRouteReviewRequestReceiptV1,
  ByokModelRouteReviewRequestsV1,
  type ByokCredentialManagement,
  type ByokExecutionRouteOptions,
  type ByokModelRouteReviewRequests,
} from "@noitra/contracts/v1";
import styles from "./credential-settings.module.css";
import { BrandLogo } from "@/components/brand/brand-logo";
import { createCredentialSaveRequestId, credentialSaveFailure, credentialSaveUnconfirmedMessage, hasNewActiveCredentialForProvider } from "@/lib/http/credential-save-error";
import { providerInferenceAdapterStatusV1 } from "@/lib/providers/inference-adapter-status";

export function CredentialSettings({
  workspaceId,
  workspaceLabel,
  modelExecutionReleased,
}: {
  workspaceId: string;
  workspaceLabel: string;
  modelExecutionReleased: boolean;
}) {
  const [management, setManagement] = useState<ByokCredentialManagement | null>(
    null,
  );
  const [managementUnavailable, setManagementUnavailable] = useState(false);
  const [providerKey, setProviderKey] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [allowedDataClasses, setAllowedDataClasses] = useState<string[]>([]);
  const [modelCatalogs, setModelCatalogs] = useState<
    Record<
      string,
      {
        modelId: string;
        displayName: string;
        lifecycle: string;
        observedAtUtc: string;
      }[]
    >
  >({});
  const [modelCatalogTruncated, setModelCatalogTruncated] = useState<
    Record<string, boolean>
  >({});
  const [loadingCatalogId, setLoadingCatalogId] = useState<string | null>(null);
  const [executionRoutes, setExecutionRoutes] = useState<
    Record<
      string,
      { routes: ByokExecutionRouteOptions["routes"]; truncated: boolean }
    >
  >({});
  const [loadingRoutesId, setLoadingRoutesId] = useState<string | null>(null);
  const [routeReviewRequests, setRouteReviewRequests] = useState<
    Record<string, ByokModelRouteReviewRequests["requests"]>
  >({});
  const [routeReviewSelection, setRouteReviewSelection] = useState<
    Record<string, string>
  >({});
  const [routeReviewSearch, setRouteReviewSearch] = useState<
    Record<string, string>
  >({});
  const [loadingReviewId, setLoadingReviewId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saveOutcomeUnconfirmed, setSaveOutcomeUnconfirmed] = useState(false);
  const endpoint = `/api/v1/workspaces/${workspaceId}/credentials`;
  const selectedProviderCredentials = management?.credentials.filter(
    (credential) =>
      credential.providerKey === providerKey && credential.state === "active",
  ) ?? [];
  const selectedProviderHasVerifiedKey = selectedProviderCredentials.some(
    (credential) => credential.providerVerifiedAtUtc !== null,
  );
  const selectedProviderHasUnverifiedKey = selectedProviderCredentials.some(
    (credential) => credential.providerVerifiedAtUtc === null,
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const response = await fetch(endpoint, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok)
        throw new Error(
          await responseText(response, "Credential details are unavailable."),
        );
      const parsed = ByokCredentialManagementV1.safeParse(
        await response.json(),
      );
      if (!parsed.success)
        throw new Error("Credential service returned an invalid response.");
      setManagement(parsed.data);
      setManagementUnavailable(false);
      setProviderKey(
        (current) => current || parsed.data.providers[0]?.providerKey || "",
      );
      return parsed.data;
    },
    [endpoint],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setManagement(null);
          setManagementUnavailable(true);
          setError(
            cause instanceof Error
              ? cause.message
              : "Credential details are unavailable.",
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [load]);

  async function retryCredentialStatus(): Promise<ByokCredentialManagement | null> {
    setLoading(true);
    setError("");
    try {
      const refreshed = await load();
      setSaveOutcomeUnconfirmed(false);
      setNotice("Saved-key list refreshed. Check the list before retrying the save.");
      return refreshed;
    } catch (cause) {
      setManagement(null);
      setManagementUnavailable(true);
      setError(
        cause instanceof Error
          ? cause.message
          : "Credential details are unavailable.",
      );
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = ByokCredentialCreateRequestV1.safeParse({
      schemaVersion: 1,
      providerKey,
      apiKey,
      allowedDataClasses: [...allowedDataClasses].sort(),
    });
    if (!request.success) {
      setError(
        "Enter a valid provider key and API key, and approve workspace-private data.",
      );
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    setSaveOutcomeUnconfirmed(false);
    const body = JSON.stringify(request.data);
    const credentialsBeforeSave = management?.credentials ?? [];
    setApiKey("");
    let outcome: "not_started" | "unconfirmed" | "confirmed" = "not_started";
    let supportReference: string | undefined;
    try {
      supportReference = createCredentialSaveRequestId();
      outcome = "unconfirmed";
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Noitra-Request-ID": supportReference,
        },
        body,
        cache: "no-store",
      });
      if (!response.ok) {
        const failure = await credentialSaveFailure(response, "The key could not be saved.");
        const serverReference = failure.supportReference;
        supportReference = serverReference ?? supportReference;
        if (failure.definitelyNotSaved) outcome = "not_started";
        throw new Error(
          serverReference
            ? `${failure.message} Reference: ${serverReference}`
            : failure.message,
        );
      }
      const result = ByokCredentialMutationResponseV1.safeParse(
        await response.json(),
      );
      if (!result.success || result.data.state !== "active")
        throw new Error("Credential service returned an invalid confirmation.");
      outcome = "confirmed";
      setSaveOutcomeUnconfirmed(false);
      setModelCatalogs((current) => ({
        ...current,
        [result.data.credentialHandleId]: result.data.models ?? [],
      }));
      setModelCatalogTruncated((current) => ({
        ...current,
        [result.data.credentialHandleId]:
          result.data.providerCatalogTruncated ?? false,
      }));
      setNotice(
        `The provider accepted the key and it was saved in Supabase Vault. ${result.data.models?.length ?? 0} account-listed models were found${result.data.providerCatalogTruncated ? " (the display is capped at 2,000)" : ""}. Choose one exact model to begin its route checks.`,
      );
      try {
        await load();
      } catch {
        setManagement(null);
        setManagementUnavailable(true);
        setError(
          "The key was saved, but its status could not be refreshed. Retry the status check before submitting again.",
        );
      }
    } catch (cause) {
      if (outcome === "unconfirmed") {
        const refreshedManagement = await retryCredentialStatus();
        const statusListRefreshed = refreshedManagement !== null;
        setSaveOutcomeUnconfirmed(!statusListRefreshed);
        setNotice("");
        const newActiveCredentialAppeared = Boolean(
          statusListRefreshed &&
            refreshedManagement &&
            hasNewActiveCredentialForProvider(
              credentialsBeforeSave,
              refreshedManagement.credentials,
              providerKey,
            ),
        );
        setError(
          credentialSaveUnconfirmedMessage(
            statusListRefreshed,
            supportReference,
            newActiveCredentialAppeared,
          ),
        );
        return;
      }
      setSaveOutcomeUnconfirmed(false);
      setError(
        cause instanceof Error
          ? cause.message
          : "The key could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function revoke(credentialHandleId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    let outcome: "not_started" | "unconfirmed" | "confirmed" = "not_started";
    try {
      outcome = "unconfirmed";
      const response = await fetch(`${endpoint}/${credentialHandleId}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!response.ok) {
        const message = await responseText(
          response,
          "The key could not be revoked.",
        );
        if (response.status < 500) outcome = "not_started";
        throw new Error(message);
      }
      const result = ByokCredentialMutationResponseV1.safeParse(
        await response.json(),
      );
      if (!result.success || result.data.state !== "revoked")
        throw new Error(
          "Credential service returned an invalid revocation confirmation.",
        );
      outcome = "confirmed";
      setModelCatalogs((current) => {
        const next = { ...current };
        delete next[credentialHandleId];
        return next;
      });
      setModelCatalogTruncated((current) => {
        const next = { ...current };
        delete next[credentialHandleId];
        return next;
      });
      setExecutionRoutes((current) => {
        const next = { ...current };
        delete next[credentialHandleId];
        return next;
      });
      setRouteReviewRequests((current) => {
        const next = { ...current };
        delete next[credentialHandleId];
        return next;
      });
      setRouteReviewSelection((current) => {
        const next = { ...current };
        delete next[credentialHandleId];
        return next;
      });
      setNotice("Key revoked and removed from Supabase Vault.");
      try {
        await load();
      } catch {
        setManagement(null);
        setManagementUnavailable(true);
        setError(
          "The key was revoked, but its status could not be refreshed. Retry the status check to confirm the current state.",
        );
      }
    } catch (cause) {
      setError(
        outcome === "unconfirmed"
          ? "Noitra couldn't confirm whether the key was revoked. Reload the saved-key list before retrying."
          : cause instanceof Error
            ? cause.message
            : "The key could not be revoked.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function loadProviderModels(
    credentialHandleId: string,
    expectedProviderKey: string,
  ) {
    setLoadingCatalogId(credentialHandleId);
    setError("");
    try {
      const response = await fetch(`${endpoint}/${credentialHandleId}/models`, {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(
          await responseText(
            response,
            "The provider model list is unavailable.",
          ),
        );
      const result = ByokCredentialModelListV1.safeParse(await response.json());
      if (
        !result.success ||
        result.data.credentialHandleId !== credentialHandleId ||
        result.data.providerKey !== expectedProviderKey
      )
        throw new Error("Credential service returned an invalid model list.");
      setModelCatalogs((current) => ({
        ...current,
        [credentialHandleId]: result.data.models,
      }));
      setModelCatalogTruncated((current) => ({
        ...current,
        [credentialHandleId]: result.data.providerCatalogTruncated,
      }));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The provider model list is unavailable.",
      );
    } finally {
      setLoadingCatalogId(null);
    }
  }

  async function loadExecutionRoutes(credentialHandleId: string) {
    setLoadingRoutesId(credentialHandleId);
    setError("");
    try {
      const response = await fetch(`${endpoint}/${credentialHandleId}/routes`, {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(
          await responseText(
            response,
            "Approved model routes are unavailable.",
          ),
        );
      const result = ByokExecutionRouteOptionsV1.safeParse(
        await response.json(),
      );
      if (
        !result.success ||
        result.data.workspaceId !== workspaceId.toLowerCase() ||
        result.data.credentialHandleId !== credentialHandleId ||
        result.data.routes.some(
          (route) => route.credentialHandleId !== credentialHandleId,
        )
      ) {
        throw new Error("Credential service returned an invalid route list.");
      }
      setExecutionRoutes((current) => ({
        ...current,
        [credentialHandleId]: {
          routes: result.data.routes,
          truncated: result.data.truncated,
        },
      }));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Approved model routes are unavailable.",
      );
    } finally {
      setLoadingRoutesId(null);
    }
  }

  const loadRouteReviewRequests = useCallback(async (credentialHandleId: string, signal?: AbortSignal) => {
    const response = await fetch(
      `${endpoint}/${credentialHandleId}/route-requests`,
      {
        headers: { Accept: "application/json" },
        cache: "no-store",
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (!response.ok)
      throw new Error(
        await responseText(response, "Selected model status is unavailable."),
      );
    const result = ByokModelRouteReviewRequestsV1.safeParse(
      await response.json(),
    );
    if (
      !result.success ||
      result.data.workspaceId !== workspaceId.toLowerCase() ||
      result.data.credentialHandleId !== credentialHandleId
    ) {
      throw new Error(
        "Credential service returned an invalid model status list.",
      );
    }
    if (signal?.aborted) return;
    setRouteReviewRequests((current) => ({
      ...current,
      [credentialHandleId]: result.data.requests,
    }));
  }, [endpoint, workspaceId]);

  useEffect(() => {
    const activeCredentials = management?.credentials.filter((credential) => credential.state === "active") ?? [];
    if (activeCredentials.length === 0) return;
    const controller = new AbortController();
    void Promise.allSettled(activeCredentials.map((credential) =>
      loadRouteReviewRequests(credential.credentialHandleId, controller.signal)))
      .then((results) => {
        if (!controller.signal.aborted && results.some((result) => result.status === "rejected")) {
          setError("Some model statuses could not be loaded. Refresh before selecting another model.");
        }
      });
    return () => controller.abort();
  }, [management, loadRouteReviewRequests]);

  async function requestRouteReview(credentialHandleId: string) {
    const modelId = routeReviewSelection[credentialHandleId];
    const body = ByokModelRouteReviewRequestBodyV1.safeParse({ modelId });
    if (!body.success) {
      setError("Choose a model from the verified provider catalog first.");
      return;
    }
    setLoadingReviewId(credentialHandleId);
    setError("");
    setNotice("");
    let outcome: "not_started" | "unconfirmed" | "confirmed" = "not_started";
    try {
      outcome = "unconfirmed";
      const response = await fetch(
        `${endpoint}/${credentialHandleId}/route-requests`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body.data),
          cache: "no-store",
        },
      );
      if (!response.ok) {
        const message = await responseText(
          response,
          "The model selection could not be recorded.",
        );
        if (response.status < 500) outcome = "not_started";
        throw new Error(message);
      }
      const result = ByokModelRouteReviewRequestReceiptV1.safeParse(
        await response.json(),
      );
      if (
        !result.success ||
        result.data.workspaceId !== workspaceId.toLowerCase() ||
        result.data.credentialHandleId !== credentialHandleId ||
        result.data.modelId !== modelId
      ) {
        throw new Error(
          "Credential service returned an invalid model selection receipt.",
        );
      }
      outcome = "confirmed";
      setNotice(
        result.data.status === "available"
          ? `${modelId} already has an approved route${modelExecutionReleased ? " and may be selected for an eligible request" : ", but model execution is not released"}.`
          : `${modelId} selection is recorded. The model has no executable route yet, so Noitra will not send task content.`,
      );
      const refreshResults = await Promise.allSettled([
        loadRouteReviewRequests(credentialHandleId),
        loadExecutionRoutes(credentialHandleId),
      ]);
      if (refreshResults.some((refresh) => refresh.status === "rejected")) {
        setError(
          "The selection was recorded, but its status could not be refreshed. Reload model status before retrying.",
        );
      }
    } catch (cause) {
      setError(
        outcome === "unconfirmed"
          ? "Noitra couldn't confirm whether the model selection was recorded. Refresh model status before retrying."
          : cause instanceof Error
            ? cause.message
            : "The model selection could not be recorded.",
      );
    } finally {
      setLoadingReviewId(null);
    }
  }

  function routeReviewModels(credentialHandleId: string) {
    const query = (routeReviewSearch[credentialHandleId] ?? "")
      .trim()
      .toLowerCase();
    return (modelCatalogs[credentialHandleId] ?? [])
      .filter(
        (model) =>
          query.length === 0 ||
          model.modelId.toLowerCase().includes(query) ||
          model.displayName.toLowerCase().includes(query),
      )
      .slice(0, 50);
  }

  return (
    <main className="auth-page">
      <Link className="brand auth-brand" href={`/workspaces/${workspaceId}`}>
        <BrandLogo />
        <span className="brand-name">
          NOITRA <small>N4</small>
        </span>
      </Link>
      <section className={styles.card}>
        <p className="eyebrow">{workspaceLabel} · SETTINGS</p>
        <h1>Provider keys</h1>
        <p className="intro">
          Keys are encrypted in Supabase Vault. Before saving, Noitra checks the
          key against the provider’s model-list endpoint. No prompts or task
          content are sent during this check.
        </p>
        <div className={styles.notice} role="note">
          Selecting a provider-listed model records which model you want to use.
          Noitra checks its supported request surface, workspace permissions,
          resource limits, and amplification recipe before sending task content.
        </div>
        {!modelExecutionReleased && (
          <div className={styles.releaseNotice} role="status">
            <strong>Model execution is not released.</strong> You can verify
            provider keys and select one exact model here, but Noitra will not send task
            content to a model yet.
          </div>
        )}
        <p className={styles.permissionIntro}>
          To verify your key, choose its provider, enter the key, approve{" "}
          <strong>Workspace-private</strong> below, then select{" "}
          <strong>Verify and save key</strong>. This check validates the key
          with the provider; it does not send a prompt.
        </p>
        <form className={styles.form} onSubmit={(event) => void save(event)}>
          <div className={styles.providerLabelRow}>
            <label htmlFor="provider-key">Provider</label>
            {selectedProviderHasVerifiedKey ? (
              <span className={styles.providerKeyVerified} role="status">
                Verified key
              </span>
            ) : selectedProviderCredentials.length > 0 ? (
              <span className={styles.providerKeyPending} role="status">
                Key saved · verify required
              </span>
            ) : null}
          </div>
          <select
            id="provider-key"
            value={providerKey}
            onChange={(event) => setProviderKey(event.target.value)}
            disabled={
              busy ||
              loading ||
              !management?.canManageCredentials ||
              !management.providers.length
            }
          >
            {management?.providers.map((provider) => {
              const credentials = management.credentials.filter(
                (credential) =>
                  credential.providerKey === provider.providerKey &&
                  credential.state === "active",
              );
              const verified = credentials.some(
                (credential) => credential.providerVerifiedAtUtc !== null,
              );
              return (
                <option key={provider.providerKey} value={provider.providerKey}>
                  {provider.displayName}
                  {verified
                    ? " · verified key"
                    : credentials.length > 0
                      ? " · verify key"
                      : ""}
                </option>
              );
            })}
          </select>
          {providerKey && (
            <p className={styles.muted} role="status">
              {providerInferenceAdapterStatusV1(providerKey)}
            </p>
          )}
          {selectedProviderHasUnverifiedKey && (
            <p className={styles.muted} role="status">
              A key is saved for this provider, but its verification was not
              recorded. For security, this page never shows a saved secret
              again. Enter the key again above and choose “Verify and save key.”
              After the new entry shows as verified below, revoke the
              unverified entry if you no longer need it. <a href="#provider-api-key">Enter key to verify</a>.
            </p>
          )}
          {!loading && management?.providers.length === 0 && (
            <p className={styles.muted}>
              No providers are registered in this environment yet.
            </p>
          )}
          <label htmlFor="provider-api-key">API key</label>
          <input
            id="provider-api-key"
            type="password"
            autoComplete="new-password"
            autoCapitalize="none"
            spellCheck={false}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            disabled={
              busy ||
              loading ||
              !management?.canManageCredentials ||
              !management.providers.length
            }
            maxLength={16_384}
            required
            aria-describedby="key-security-note"
          />
          <p id="key-security-note" className={styles.muted}>
            The provider receives your API key for validation. The field clears
            after submission and the key is never saved in browser storage. A
            verified key appears under Saved keys.
          </p>
          <fieldset
            className={styles.permissions}
            disabled={
              busy ||
              loading ||
              !management?.canManageCredentials ||
              !management.providers.length
            }
          >
            <legend>Data this provider may receive</legend>
            {BYOK_DATA_CLASSES_V1.filter(
              (classId) => classId === "workspace_private",
            ).map((classId) => (
              <label key={classId} className={styles.permission}>
                <input
                  type="checkbox"
                  value={classId}
                  checked={allowedDataClasses.includes(classId)}
                  required
                  onChange={(event) =>
                    setAllowedDataClasses((current) =>
                      event.target.checked
                        ? [...current, classId].sort()
                        : current.filter((value) => value !== classId),
                    )
                  }
                />
                <span>
                  <strong>{dataClassLabel(classId)} (required)</strong>
                  <small>
                    {dataClassDescription(classId)} Allows future authorized
                    requests to include workspace-derived task text; it does not
                    approve a route or enable model sending.
                  </small>
                </span>
              </label>
            ))}
            <details className={styles.optionalPermissions}>
              <summary>Allow additional sensitive data (optional)</summary>
              <p>
                Noitra checks for these patterns but can miss context. Leave
                categories off unless you want this provider to receive that
                data.
              </p>
              {BYOK_DATA_CLASSES_V1.filter(
                (classId) => classId !== "workspace_private",
              ).map((classId) => (
                <label key={classId} className={styles.permission}>
                  <input
                    type="checkbox"
                    value={classId}
                    checked={allowedDataClasses.includes(classId)}
                    onChange={(event) =>
                      setAllowedDataClasses((current) =>
                        event.target.checked
                          ? [...current, classId].sort()
                          : current.filter((value) => value !== classId),
                      )
                    }
                  />
                  <span>
                    <strong>{dataClassLabel(classId)}</strong>
                    <small>{dataClassDescription(classId)}</small>
                  </span>
                </label>
              ))}
            </details>
          </fieldset>
          <button
            className="auth-submit"
            type="submit"
            disabled={
              busy ||
              loading ||
              !management?.canManageCredentials ||
              !providerKey ||
              !apiKey ||
              !allowedDataClasses.includes("workspace_private")
            }
          >
            {busy ? "Checking key and saving…" : "Verify and save key"}
          </button>
        </form>
        {management && !management.canManageCredentials && (
          <p className={styles.muted}>
            Your workspace role can view provider keys but cannot add or revoke
            them.
          </p>
        )}
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        {saveOutcomeUnconfirmed && !managementUnavailable && (
          <button
            className="auth-submit"
            type="button"
            onClick={() => void retryCredentialStatus()}
            disabled={busy || loading}
          >
            Refresh saved-key list before retrying
          </button>
        )}
        {notice && (
          <p className={styles.success} role="status">
            {notice}
          </p>
        )}
        <section
          className={styles.saved}
          aria-labelledby="saved-credentials-heading"
        >
          <h2 id="saved-credentials-heading">Saved keys</h2>
          {loading ? (
            <p className={styles.muted}>Loading…</p>
          ) : managementUnavailable ? (
            <div>
              <p className={styles.muted} role="status">
                Saved-key status is unavailable. This page cannot confirm
                whether a key has been saved.
              </p>
              <button
                className="auth-submit"
                type="button"
                onClick={() => void retryCredentialStatus()}
                disabled={busy}
              >
                Retry status check
              </button>
            </div>
          ) : !management?.credentials.length ? (
            <p className={styles.muted}>No keys have been added.</p>
          ) : (
            <ul>
              {management.credentials.map((credential) => (
                <li key={credential.credentialHandleId}>
                  <div>
                    <strong>
                      {management.providers.find(
                        (provider) =>
                          provider.providerKey === credential.providerKey,
                      )?.displayName ?? credential.providerKey}
                    </strong>
                    <span
                      className={`${styles.credentialStatus} ${credential.state === "active" && credential.providerVerifiedAtUtc ? styles.verified : ""}`}
                    >
                      {credential.state === "active" &&
                      credential.providerVerifiedAtUtc
                        ? `Key verified · ${new Date(credential.providerVerifiedAtUtc).toLocaleDateString()} · choose a model to check readiness`
                        : credential.state === "active"
                          ? "Key saved · verification required"
                          : credential.state}
                    </span>
                    <small className={styles.savedPermissions}>
                      Credential epoch {credential.epoch}
                    </small>
                    <small className={styles.savedPermissions}>
                      Allowed:{" "}
                      {credential.allowedDataClasses
                        .map(dataClassLabel)
                        .join(", ")}
                    </small>
                  </div>
                  <div className={styles.savedActions}>
                    {credential.state === "active" &&
                      credential.providerVerifiedAtUtc && (
                        <button
                          type="button"
                          onClick={() => {
                            if (
                              executionRoutes[credential.credentialHandleId]
                            ) {
                              setExecutionRoutes((current) => {
                                const next = { ...current };
                                delete next[credential.credentialHandleId];
                                return next;
                              });
                              return;
                            }
                            void loadExecutionRoutes(
                              credential.credentialHandleId,
                            );
                          }}
                          disabled={
                            loadingRoutesId !== null ||
                            loadingCatalogId !== null
                          }
                        >
                          {loadingRoutesId === credential.credentialHandleId
                            ? "Checking…"
                            : `${executionRoutes[credential.credentialHandleId] ? "Hide" : "Check"} available routes${executionRoutes[credential.credentialHandleId] ? ` (${executionRoutes[credential.credentialHandleId]?.routes.length})` : ""}`}
                        </button>
                      )}
                    {credential.state === "active" &&
                      credential.providerVerifiedAtUtc && (
                        <button
                          type="button"
                          onClick={() => {
                            if (modelCatalogs[credential.credentialHandleId]) {
                              setModelCatalogs((current) => {
                                const next = { ...current };
                                delete next[credential.credentialHandleId];
                                return next;
                              });
                              return;
                            }
                            void loadProviderModels(
                              credential.credentialHandleId,
                              credential.providerKey,
                            );
                          }}
                          disabled={loadingCatalogId !== null}
                        >
                          {loadingCatalogId === credential.credentialHandleId
                            ? "Loading…"
                            : `${modelCatalogs[credential.credentialHandleId] ? "Hide" : "View"} saved model snapshot${modelCatalogs[credential.credentialHandleId] ? ` (${modelCatalogs[credential.credentialHandleId]?.length})` : ""}`}
                        </button>
                      )}
                    {credential.state === "active" &&
                      management.canManageCredentials && (
                        <button
                          type="button"
                          onClick={() =>
                            void revoke(credential.credentialHandleId)
                          }
                          disabled={busy}
                        >
                          Revoke
                        </button>
                      )}
                  </div>
                  {executionRoutes[credential.credentialHandleId] && (
                    <ul className={styles.modelCatalog}>
                      {executionRoutes[credential.credentialHandleId]?.routes
                        .length === 0 ? (
                        <li className={styles.catalogNote}>
                          No approved execution routes are available for this
                          key. Account-listed models alone cannot receive task
                          content.
                        </li>
                      ) : (
                        <>
                          {!modelExecutionReleased && (
                            <li className={styles.catalogNote}>
                              These routes are approved, but model execution is
                              not released; they cannot be used to send task
                              content.
                            </li>
                          )}
                          {executionRoutes[
                            credential.credentialHandleId
                          ]?.routes.map((route) => (
                            <li key={route.bindingId}>
                              <code>{route.modelId}</code>
                              {route.displayName !== route.modelId && (
                                <span> · {route.displayName}</span>
                              )}
                              <small>
                                {" "}
                                · {providerSurfaceLabel(route.surfaceId)}
                              </small>
                            </li>
                          ))}
                        </>
                      )}
                      {executionRoutes[credential.credentialHandleId]
                        ?.truncated && (
                        <li className={styles.catalogNote}>
                          The route list was capped at 256 entries and may be
                          incomplete.
                        </li>
                      )}
                    </ul>
                  )}
                  {modelCatalogs[credential.credentialHandleId] && (
                    <ul className={styles.modelCatalog}>
                      <li className={styles.catalogNote}>
                        Provider verified{" "}
                        {credential.providerVerifiedAtUtc
                          ? new Date(
                              credential.providerVerifiedAtUtc,
                            ).toLocaleString()
                          : "at an unknown time"}
                        . This saved snapshot does not establish a Noitra route.
                      </li>
                      {modelCatalogTruncated[credential.credentialHandleId] && (
                        <li className={styles.catalogNote}>
                            This provider account has more models than the bounded
                            catalog display. Only the first 2,000 are shown.
                        </li>
                      )}
                      {modelCatalogs[credential.credentialHandleId]?.length === 0 && (
                        <li className={styles.catalogNote}>
                            The provider accepted this key but returned no account models. The key is saved; model selection is unavailable until the provider lists a model for this account.
                        </li>
                      )}
                      {management.canManageCredentials && (
                        <li className={styles.catalogNote}>
                          <label
                            htmlFor={`review-search-${credential.credentialHandleId}`}
                          >
                            Find a model to select
                          </label>
                          <input
                            className={styles.catalogSearch}
                            id={`review-search-${credential.credentialHandleId}`}
                            type="search"
                            value={
                              routeReviewSearch[
                                credential.credentialHandleId
                              ] ?? ""
                            }
                            onChange={(event) => {
                              const value = event.target.value;
                              setRouteReviewSearch((current) => ({
                                ...current,
                                [credential.credentialHandleId]: value,
                              }));
                              setRouteReviewSelection((current) => ({
                                ...current,
                                [credential.credentialHandleId]: "",
                              }));
                            }}
                            placeholder="Search model ID or name"
                            autoComplete="off"
                          />
                          <small>
                            {routeReviewModels(credential.credentialHandleId)
                              .length === 50
                              ? "Showing up to 50 matches. Refine your search if needed."
                              : `${routeReviewModels(credential.credentialHandleId).length} matching models`}
                          </small>
                          {routeReviewModels(credential.credentialHandleId)
                            .length === 0 && (
                            <small>No models match that search.</small>
                          )}
                          <label
                            htmlFor={`review-model-${credential.credentialHandleId}`}
                          >
                            Model
                          </label>{" "}
                          <select
                            id={`review-model-${credential.credentialHandleId}`}
                            value={
                              routeReviewSelection[
                                credential.credentialHandleId
                              ] ?? ""
                            }
                            onChange={(event) =>
                              setRouteReviewSelection((current) => ({
                                ...current,
                                [credential.credentialHandleId]:
                                  event.target.value,
                              }))
                            }
                            disabled={
                              loadingReviewId !== null ||
                              loadingCatalogId !== null ||
                              routeReviewModels(credential.credentialHandleId)
                                .length === 0
                            }
                          >
                            <option value="">
                              Choose a provider-listed model
                            </option>
                            {routeReviewModels(
                              credential.credentialHandleId,
                            ).map((model) => (
                              <option key={model.modelId} value={model.modelId}>
                                {model.modelId}
                                {model.displayName !== model.modelId
                                  ? ` · ${model.displayName}`
                                  : ""}
                              </option>
                            ))}
                          </select>{" "}
                          <button
                            type="button"
                            onClick={() =>
                              void requestRouteReview(
                                credential.credentialHandleId,
                              )
                            }
                            disabled={
                              !routeReviewSelection[
                                credential.credentialHandleId
                              ] || loadingReviewId !== null
                            }
                          >
                            {loadingReviewId === credential.credentialHandleId
                              ? "Submitting…"
                            : "Select model"}
                          </button>
                          <small>
                            Model selection is saved for this workspace and key. No prompt is sent here. Noitra enables requests only after it confirms an executable route and the system release checks pass.
                          </small>
                          <button
                            type="button"
                            onClick={() => {
                              setLoadingReviewId(credential.credentialHandleId);
                              setError("");
                              void loadRouteReviewRequests(
                                credential.credentialHandleId,
                              )
                                .catch((cause: unknown) =>
                                  setError(
                                    cause instanceof Error
                                      ? cause.message
                                      : "Selected model status is unavailable.",
                                  ),
                                )
                                .finally(() => setLoadingReviewId(null));
                            }}
                            disabled={loadingReviewId !== null}
                          >
                            {loadingReviewId === credential.credentialHandleId
                              ? "Checking route status…"
                              : routeReviewRequests[
                                    credential.credentialHandleId
                                  ]
                                ? "Refresh model status"
                                : "Load model status"}
                          </button>
                          {routeReviewRequests[
                            credential.credentialHandleId
                          ]?.map((request) => (
                            <small key={request.requestId}>
                              {request.modelId}:{" "}
                              {request.status === "available"
                              ? "route found; system release checks still apply"
                              : "No runnable route is configured for this exact model; no prompt was sent"}{" "}
                              ·{" "}
                              {new Date(
                                request.requestedAtUtc,
                              ).toLocaleString()}
                            </small>
                          ))}
                        </li>
                      )}
                      {modelCatalogs[credential.credentialHandleId]?.map(
                        (model) => (
                          <li key={model.modelId}>
                            <code>{model.modelId}</code>
                            {model.displayName !== model.modelId && (
                              <span> · {model.displayName}</span>
                            )}
                            {model.lifecycle !== "unknown" && (
                              <small> · {model.lifecycle}</small>
                            )}
                          </li>
                        ),
                      )}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <p className={styles.muted}>
          Selecting an account-listed model skips catalog-wide identity review.
          Route and execution checks still apply before any prompt is sent.
        </p>
        <Link className={styles.back} href={`/workspaces/${workspaceId}`}>
          Back to chat
        </Link>
      </section>
    </main>
  );
}

function providerSurfaceLabel(surfaceId: string): string {
  switch (surfaceId) {
    case "openai_chat_completions_sse_v1":
      return "OpenAI Chat Completions API";
    case "fireworks_chat_completions_sse_v1":
      return "Fireworks Chat Completions API";
    case "anthropic_messages_sse_v1":
      return "Anthropic Messages API";
    case "xai_responses_sse_v1":
      return "xAI Responses API";
    case "cohere_chat_v2_sse_v1":
      return "Cohere Chat v2 API";
    case "mistral_chat_completions_sse_v1":
      return "Mistral Chat Completions API";
    case "openrouter_chat_completions_sse_v1":
      return "OpenRouter Chat Completions API";
    default:
      return "Provider API";
  }
}

function dataClassLabel(classId: string): string {
  return (
    (
      {
        credential_material: "Credentials and secrets",
        financial_data: "Financial data",
        health_data: "Health data",
        personal_data: "Personal identifiers",
        security_sensitive: "Security-sensitive",
        workspace_private: "Workspace-private",
      } as Record<string, string>
    )[classId] ?? classId
  );
}

function dataClassDescription(classId: string): string {
  return (
    (
      {
        credential_material:
          "Recognized API keys, tokens, passwords, or private keys.",
        financial_data:
          "Recognized payment-card numbers or explicit financial records.",
        health_data: "Text with explicit medical or health-care context.",
        personal_data:
          "Recognized email addresses, phone numbers, or similar direct identifiers.",
        security_sensitive:
          "Recognized vulnerability or incident-response context.",
        workspace_private:
          "All workspace-derived task text; always present in a request.",
      } as Record<string, string>
    )[classId] ?? ""
  );
}

async function responseText(
  response: Response,
  fallback: string,
): Promise<string> {
  try {
    const parsed = ApiErrorV1.safeParse(await response.json());
    return parsed.success ? parsed.data.error.message : fallback;
  } catch {
    return fallback;
  }
}
