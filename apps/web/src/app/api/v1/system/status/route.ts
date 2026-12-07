import { NextResponse } from "next/server";
import { SystemStatusV1, WorkerAvailabilityV1 } from "@noitra/contracts/v1";
import { database } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, supabasePublicConfig } from "@noitra/runtime-config";
import { reportApiFailure } from "@/lib/http/api";

export const dynamic = "force-dynamic";

export async function GET() {
  let supabaseConfigured = false;
  try {
    supabasePublicConfig({
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    });
    supabaseConfigured = true;
  } catch { /* Report readiness without exposing validation details. */ }

  let databaseReady = false;
  let workerAvailability: "available" | "unavailable" | "unknown" = "unknown";
  let databaseRequestId: string | undefined;
  if (supabaseConfigured) {
    try {
      await database("web").query("select 1");
      databaseReady = true;
      try {
        const result = await database("web").query<{ availability: unknown }>(
          "select private.read_worker_availability_v1() as availability",
        );
        const parsed = WorkerAvailabilityV1.safeParse(result.rows[0]?.availability);
        if (parsed.success) workerAvailability = parsed.data.availability;
        else reportApiFailure("system.status.worker_presence", new Error("WORKER_PRESENCE_RESPONSE_INVALID"));
      } catch (error) {
        reportApiFailure("system.status.worker_presence", error);
      }
    } catch (error) {
      databaseRequestId = reportApiFailure("system.status.database", error);
      if (error instanceof Error && error.message.startsWith("RUNTIME_CONFIGURATION_INVALID:")) {
        const fields = [...new Set(error.message.slice("RUNTIME_CONFIGURATION_INVALID:".length)
          .split(";")
          .map((issue) => issue.trim().split(":", 1)[0]!)
          .filter((field) => /^[A-Za-z_][A-Za-z0-9_.]{0,80}$/.test(field)))];
        console.error(JSON.stringify({
          level: "error",
          event: "system_status_database_configuration_invalid",
          requestId: databaseRequestId,
          fields,
        }));
      }
    }
  }

  const executionProfile = process.env.NOITRA_EXECUTION_PROFILE === "live"
    ? "live" : process.env.NOITRA_EXECUTION_PROFILE === "fixture" ? "fixture" : "unavailable";
  const status = SystemStatusV1.parse({
    schemaVersion: 1,
    app: "noitra",
    configured: supabaseConfigured,
    databaseReady,
    executionProfile,
    modelExecutionAvailable: MODEL_EXECUTION_RELEASED_V1,
    workerAvailability,
    reason: !supabaseConfigured ? "APPLICATION_CONFIGURATION_UNAVAILABLE"
      : !databaseReady ? "DATABASE_UNAVAILABLE"
        : executionProfile === "fixture" ? "FIXTURE_PROFILE_DOES_NOT_CALL_MODELS"
          : "MODEL_EXECUTION_NOT_RELEASED",
  });
  return NextResponse.json(status, {
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...(databaseRequestId === undefined ? {} : { "X-Request-Id": databaseRequestId }),
    },
  });
}
