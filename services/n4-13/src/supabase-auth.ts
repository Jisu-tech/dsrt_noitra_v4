import { createClient } from "@supabase/supabase-js";
import type { IncomingMessage } from "node:http";
import type { LabIdentityAuthenticator, LabMachineIdentityAuthenticator } from "./http.js";
import { LabStore, type LabMachinePrincipal, type LabPrincipal } from "./store.js";

export type LabAuthenticationResult =
  | { kind: "authenticated"; principal: LabPrincipal }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" };

export type LabMachineAuthenticationResult =
  | { kind: "authenticated"; principal: LabMachinePrincipal }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" };

/** Validates access tokens online with Supabase Auth; duties come only from the lab DB roster. */
export class SupabaseLabIdentityAuthenticator implements LabIdentityAuthenticator, LabMachineIdentityAuthenticator {
  readonly #auth;
  readonly #store: LabStore;

  constructor(input: { supabaseUrl: string; publishableKey: string; store: LabStore }) {
    const url = new URL(input.supabaseUrl);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
      throw new Error("N4_13_AUTH_URL_MUST_USE_HTTPS");
    }
    if (!isPublicSupabaseKey(input.publishableKey)) throw new Error("N4_13_AUTH_KEY_MUST_BE_PUBLISHABLE");
    this.#auth = createClient(input.supabaseUrl, input.publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    }).auth;
    this.#store = input.store;
  }

  async authenticate(request: IncomingMessage): Promise<LabAuthenticationResult> {
    const match = bearerToken(request);
    if (!match) return { kind: "unauthenticated" };
    try {
      const { data, error } = await this.#auth.getUser(match);
      if (error) {
        const status = Number((error as { status?: unknown }).status);
        return status >= 500 || !Number.isFinite(status) ? { kind: "unavailable" } : { kind: "unauthenticated" };
      }
      if (!data.user) return { kind: "unauthenticated" };
      const principal = await this.#store.resolveAuthenticatedPrincipal(data.user.id);
      return principal ? { kind: "authenticated", principal } : { kind: "unauthenticated" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  async authenticateMachine(request: IncomingMessage): Promise<LabMachineAuthenticationResult> {
    const match = bearerToken(request);
    if (!match) return { kind: "unauthenticated" };
    try {
      const { data, error } = await this.#auth.getUser(match);
      if (error) {
        const status = Number((error as { status?: unknown }).status);
        return status >= 500 || !Number.isFinite(status) ? { kind: "unavailable" } : { kind: "unauthenticated" };
      }
      if (!data.user) return { kind: "unauthenticated" };
      const principal = await this.#store.resolveAuthenticatedDeployment(data.user.id);
      return principal ? { kind: "authenticated", principal } : { kind: "unauthenticated" };
    } catch {
      return { kind: "unavailable" };
    }
  }
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  const match = typeof authorization === "string" ? /^Bearer ([A-Za-z0-9._~-]{32,8192})$/u.exec(authorization) : null;
  return match?.[1] ?? null;
}

function isPublicSupabaseKey(value: string): boolean {
  if (/^sb_publishable_[A-Za-z0-9_-]{20,}$/u.test(value)) return true;
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value)) return false;
  try {
    const payload = JSON.parse(Buffer.from(value.split(".")[1]!, "base64url").toString("utf8")) as { role?: unknown };
    return payload.role === "anon";
  } catch { return false; }
}
