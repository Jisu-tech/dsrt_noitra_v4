"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ByokCredentialManagementV1, ByokModelRouteReviewRequestsV1 } from "@noitra/contracts/v1";
import styles from "./byok-setup-checklist.module.css";

type KeyState = "loading" | "none" | "saved" | "verified" | "partial" | "read_only" | "error";
type RouteReviewState = "loading" | "none" | "pending" | "available" | "error";
type SetupState = {
  keys: KeyState;
  activeKeys: number;
  verifiedKeys: number;
  canManageCredentials: boolean | null;
  routeReviews: RouteReviewState;
  pendingModelIds: string[];
};

const initialState: SetupState = {
  keys: "loading", activeKeys: 0, verifiedKeys: 0, canManageCredentials: null,
  routeReviews: "loading", pendingModelIds: [],
};

export function ByokSetupChecklist({ workspaceId }: { workspaceId: string }) {
  const [state, setState] = useState(initialState);

  useEffect(() => {
    const controller = new AbortController();
    const headers = { Accept: "application/json" };
    const base = `/api/v1/workspaces/${workspaceId}`;
    let refreshing = false;
    const refresh = () => {
      if (refreshing || controller.signal.aborted) return;
      refreshing = true;
      void fetch(`${base}/credentials`, { headers, cache: "no-store", signal: controller.signal }).then(async (response) => {
        if (controller.signal.aborted) return;
        const next: SetupState = { ...initialState };
        if (response.ok) {
          try {
            const parsed = ByokCredentialManagementV1.safeParse(await response.json());
            if (parsed.success) {
              next.canManageCredentials = parsed.data.canManageCredentials;
              const active = parsed.data.credentials.filter((credential) => credential.state === "active");
              const verified = active.filter((credential) => credential.providerVerifiedAtUtc !== null);
              next.activeKeys = active.length;
              next.verifiedKeys = verified.length;
              next.keys = !parsed.data.canManageCredentials ? "read_only"
                : active.length === 0 ? "none" : verified.length === 0 ? "saved"
                : verified.length === active.length ? "verified" : "partial";
              if (active.length === 0) {
                next.routeReviews = "none";
              } else {
                const reviewResults = await Promise.all(active.map(async (credential) => {
                  const reviewResponse = await fetch(
                    `${base}/credentials/${credential.credentialHandleId}/route-requests`,
                    { headers, cache: "no-store", signal: controller.signal },
                  );
                  if (!reviewResponse.ok) return null;
                  const reviews = ByokModelRouteReviewRequestsV1.safeParse(await reviewResponse.json());
                  return reviews.success && reviews.data.workspaceId === workspaceId.toLowerCase()
                    && reviews.data.credentialHandleId === credential.credentialHandleId
                    ? reviews.data.requests : null;
                }));
                if (reviewResults.some((result) => result === null)) {
                  next.routeReviews = "error";
                } else {
                  const requests = reviewResults.flatMap((result) => result ?? []);
                  next.pendingModelIds = [...new Set(requests
                    .filter((request) => request.status === "review_pending")
                    .map((request) => request.modelId))];
                  next.routeReviews = next.pendingModelIds.length > 0 ? "pending"
                    : requests.some((request) => request.status === "available") ? "available" : "none";
                }
              }
            } else next.keys = "error";
          } catch { next.keys = "error"; }
        } else next.keys = "error";

        if (!controller.signal.aborted) setState(next);
      }).catch(() => {
        if (!controller.signal.aborted) setState({ ...initialState, keys: "error" });
      }).finally(() => { refreshing = false; });
    };
    const refreshWhenVisible = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [workspaceId]);

  return <section className={styles.card} aria-labelledby="byok-setup-heading">
    <h2 id="byok-setup-heading">BYOK setup</h2>
    <ol className={styles.steps}>
      <li>
        <span className={styles.number} aria-hidden="true">1</span>
        <div><strong>Add and verify a provider key</strong><span className={styles.status}>{keyLabel(state)}</span>
          <Link href={`/workspaces/${workspaceId}/settings/credentials`}>Provider keys</Link>
          <span>{state.canManageCredentials === false
            ? "Your workspace role is view-only. Ask a workspace owner to add and verify a provider key."
            : "After verification, select one exact model listed by this provider account. Selection does not send a prompt or enable execution."}</span>
        </div>
      </li>
      <li>
        <span className={styles.number} aria-hidden="true">2</span>
        <div><strong>Prepare the selected model</strong><span className={styles.status}>{routeReviewLabel(state)}</span>
          {state.routeReviews === "pending" && <span>Selected: {state.pendingModelIds.join(", " )}. No executable route is available yet; no prompt has been sent.</span>}
          {state.routeReviews === "available" && <span>A route is available. The execution release and per-request checks still control whether a prompt can be sent.</span>}
          {state.routeReviews === "none" && <span>Choose an account-listed model under Provider keys to begin setup.</span>}
          {state.routeReviews === "error" && <span>Model setup status could not be loaded. Open Provider keys and refresh the saved key’s status.</span>}
          <Link href={`/workspaces/${workspaceId}/settings/credentials`}>Provider keys and model setup</Link>
          <span>Choose one model from the verified provider account; no separate catalog-wide identity review is needed. Noitra still checks the exact route, data permission, resource limits, and system release before sending a prompt.</span>
        </div>
      </li>
      <li>
        <span className={styles.number} aria-hidden="true">3</span>
        <div><strong>Run the selected model</strong><span className={styles.status}>Unavailable · release qualification pending</span>
          <span>A verified key or account-listed model does not authorize a provider request. No task content will be sent until route and execution checks pass.</span>
        </div>
      </li>
    </ol>
  </section>;
}

function routeReviewLabel(state: SetupState): string {
  if (state.routeReviews === "loading") return "Checking model setup…";
  if (state.routeReviews === "error") return "Model setup unavailable";
  if (state.routeReviews === "pending") return "Route checks pending";
  if (state.routeReviews === "available") return "Route ready";
  return "Choose a model to begin";
}

function keyLabel(state: SetupState): string {
  if (state.keys === "loading") return "Checking saved keys…";
  if (state.keys === "error") return "Key status unavailable";
  if (state.keys === "read_only") return state.activeKeys === 0
    ? "View-only · no active provider key"
    : `View-only · ${state.activeKeys} active provider key${state.activeKeys === 1 ? "" : "s"}`;
  if (state.keys === "none") return "No active provider key";
  if (state.keys === "saved") return `${state.activeKeys} saved · verification required`;
  if (state.keys === "partial") return `${state.verifiedKeys} of ${state.activeKeys} active keys verified`;
  return `${state.verifiedKeys} active key${state.verifiedKeys === 1 ? "" : "s"} verified`;
}
