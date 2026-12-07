import process from "node:process";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const url = `http://127.0.0.1:${port}/api/v1/system/status`;

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error("NOITRA_LOCAL_READINESS_FAILED");
  process.exitCode = 1;
} else {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4_000), cache: "no-store" });
    const status = response.ok ? await response.json() : null;
    if (status?.app !== "noitra" || status.executionProfile !== "live" || status.configured !== true
      || status.databaseReady !== true || status.workerAvailability !== "available"
      || status.modelExecutionAvailable !== false) {
      throw new Error("READINESS_CONDITIONS_NOT_MET");
    }
  } catch {
    console.error("NOITRA_LOCAL_READINESS_FAILED");
    process.exitCode = 1;
  }
}
