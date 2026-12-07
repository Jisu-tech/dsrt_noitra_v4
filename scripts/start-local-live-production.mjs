import process from "node:process";

process.env.NOITRA_LOCAL_LIVE_RUNTIME_MODE = "production";
await import("./start-local-live.mjs");
