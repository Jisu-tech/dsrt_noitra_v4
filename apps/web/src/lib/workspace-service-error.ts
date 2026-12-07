const SAFE_DATABASE_CODES = new Set([
  "28P01", "28000", "08000", "08001", "08004", "08006", "3D000", "42501", "42704",
  "42P01", "42883", "53300", "57P01", "57P03", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ENOENT",
]);

function databaseFailureCode(error: unknown): string {
  const seen = new Set<object>();
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null && !seen.has(current); depth += 1) {
    seen.add(current);
    if ("code" in current && typeof current.code === "string" && SAFE_DATABASE_CODES.has(current.code)) return current.code;
    current = "cause" in current ? current.cause : undefined;
  }
  return "";
}

export function workspaceServiceError(error: unknown): { title: string; detail: string } {
  if (error instanceof Error && error.message.startsWith("RUNTIME_CONFIGURATION_INVALID:")) {
    return {
      title: "Workspace server configuration is invalid",
      detail: "The app server rejected its runtime configuration. Check the server logs for the configuration field names, then restart the web service. Secret values are not shown here.",
    };
  }

  const code = databaseFailureCode(error);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return {
      title: "Workspace database connection failed",
      detail: "Your sign-in succeeded, but this server cannot resolve the PostgreSQL host in WEB_DATABASE_URL. Check that the Session Pooler hostname matches Supabase → Connect, then verify DNS and network access from the app server. This is a host lookup failure; changing your password will not fix it.",
    };
  }
  if (code === "ECONNREFUSED" || code === "ETIMEDOUT") {
    return {
      title: "Workspace database connection failed",
      detail: "Your sign-in succeeded, but the configured PostgreSQL endpoint did not respond. Check the host and port in WEB_DATABASE_URL against Supabase → Connect.",
    };
  }
  if (["08000", "08001", "08004", "08006", "ECONNRESET", "57P01", "57P03"].includes(code)) {
    return {
      title: "Workspace database connection was interrupted",
      detail: "Your sign-in succeeded, but the database connection closed or the project is restarting. Check Supabase project health and network access, then retry.",
    };
  }
  if (code === "28P01" || (error instanceof Error && error.message === "DATABASE_ROLE_INVALID")) {
    return {
      title: "Workspace database login was rejected",
      detail: "Your sign-in succeeded, but the database login was rejected. WEB_DATABASE_URL must use the restricted noitra_web_login account, not the project postgres account.",
    };
  }
  if (code === "28000") {
    return {
      title: "Workspace database login was rejected",
      detail: "Your sign-in succeeded, but the database login is invalid. Check the restricted noitra_web_login username and password in WEB_DATABASE_URL; these are separate from your sign-in credentials.",
    };
  }
  if (code === "42501") {
    return {
      title: "Workspace database permission is missing",
      detail: "Your sign-in succeeded, but the restricted web database login lacks a required workspace permission. Verify the qualified migration grants for noitra_web_login.",
    };
  }
  if (code === "42704") {
    return {
      title: "Workspace database role is missing",
      detail: "The configured database does not contain a required application role. Verify the provisioned noitra_web_login role and the exact migration history before applying SQL.",
    };
  }
  if (code === "42P01" || code === "42883") {
    return {
      title: "Workspace database migration is missing",
      detail: "Your sign-in succeeded, but a required workspace table or RPC is missing. Compare the database migration ledger and SQL with this app version before applying anything; do not replay migrations blindly.",
    };
  }
  if (code === "3D000") {
    return {
      title: "Workspace database was not found",
      detail: "The database name in WEB_DATABASE_URL does not exist. Verify the Supabase project and database name shown under Supabase → Connect.",
    };
  }
  if (code === "53300") {
    return {
      title: "Workspace database is at its connection limit",
      detail: "The database cannot accept another connection right now. Check the Supabase pool configuration and retry after connections are released.",
    };
  }
  if (code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
    return {
      title: "Workspace database certificate could not be verified",
      detail: "Download Supabase's public CA certificate and set NOITRA_DB_SSL_CA_FILE in the server environment. Keep certificate verification enabled.",
    };
  }
  if (code === "ENOENT") {
    return {
      title: "Workspace database certificate file is missing",
      detail: "The configured CA certificate path does not exist on the app server. Check NOITRA_DB_SSL_CA_FILE and mount the public Supabase CA certificate at that path.",
    };
  }
  return {
    title: "Workspace service temporarily unavailable",
    detail: "Your sign-in succeeded, but the app could not read workspace data. Check WEB_DATABASE_URL, the noitra_web_login role grants, and the applied migration ledger.",
  };
}
