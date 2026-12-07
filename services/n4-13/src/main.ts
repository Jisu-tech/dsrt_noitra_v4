import { createLabHttpServer } from "./http.js";
import { LabStore } from "./store.js";
import { SupabaseLabIdentityAuthenticator } from "./supabase-auth.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`N4_13_CONFIG_${name}_REQUIRED`);
  return value;
}

function portFromEnvironment(value: string | undefined): number {
  const port = value === undefined ? 43130 : Number(value);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("N4_13_CONFIG_PORT_INVALID");
  return port;
}

function safeErrorKind(error: unknown): string {
  if (error instanceof AggregateError) return "AggregateError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  return error instanceof Error ? "Error" : "UnknownError";
}

function safeErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (/^N4_13_[A-Z0-9_]{1,96}$/u.test(error.message)) return error.message;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && /^[A-Z0-9_]{2,32}$/u.test(code) ? code : undefined;
}

async function start(): Promise<void> {
  let store: LabStore | undefined;
  let stage: "configuration" | "database" | "authentication" | "http_server" | "listen" = "configuration";
  try {
    const databaseUrl = required("N4_13_DATABASE_URL");
    const databaseCaFile = required("N4_13_DATABASE_CA_FILE");
    const supabaseUrl = required("NEXT_PUBLIC_SUPABASE_URL");
    const supabasePublishableKey = required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
    const servingDatabaseUrls = [required("WEB_DATABASE_URL"), required("WORKER_DATABASE_URL")];
    const host = process.env.N4_13_HOST?.trim() || "127.0.0.1";
    const port = portFromEnvironment(process.env.N4_13_PORT);

    stage = "database";
    store = await LabStore.connect({ databaseUrl, caFile: databaseCaFile, servingDatabaseUrls });
    stage = "authentication";
    const authenticator = new SupabaseLabIdentityAuthenticator({
      supabaseUrl,
      publishableKey: supabasePublishableKey,
      store,
    });
    stage = "http_server";
    const server = createLabHttpServer({
      store,
      authenticator,
      machineAuthenticator: authenticator,
      onInternalError: (requestId, errorKind) => {
        process.stderr.write(`${JSON.stringify({ event: "n4_13_request_failed", requestId, errorKind })}\n`);
      },
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    server.maxHeadersCount = 32;
    server.maxRequestsPerSocket = 100;

    stage = "listen";
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    process.stdout.write(`${JSON.stringify({ event: "n4_13_started", host, port })}\n`);

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await store!.close();
        process.stdout.write(`${JSON.stringify({ event: "n4_13_stopped", signal })}\n`);
      } catch (error) {
        process.stderr.write(`${JSON.stringify({ event: "n4_13_shutdown_failed", errorKind: safeErrorKind(error) })}\n`);
        process.exitCode = 1;
      }
    };
    process.once("SIGINT", () => { void shutdown("SIGINT"); });
    process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
  } catch (error) {
    let errorKind = safeErrorKind(error);
    if (store) {
      try { await store.close(); }
      catch (closeError) { errorKind = `${errorKind}+${safeErrorKind(closeError)}`; }
    }
    const code = safeErrorCode(error) ?? "N4_13_STARTUP_FAILED";
    process.stderr.write(`${JSON.stringify({ event: "n4_13_startup_failed", code, errorKind, stage })}\n`);
    process.exitCode = 1;
  }
}

await start();
