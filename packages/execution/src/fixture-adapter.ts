import { ExecutionProviderFrameV1, ExecutionProviderObservationV1 } from "@noitra/contracts/v1";
import type { ExecutionProviderFrame, ExecutionProviderObservation } from "@noitra/contracts/v1";
import { z } from "zod";

const MAX_FIXTURE_FRAMES = 20_000;
const MAX_FIXTURE_DELAY_MS = 30_000;
const FixtureStepV1 = z.strictObject({ delayMs: z.number().int().min(0).max(MAX_FIXTURE_DELAY_MS), frame: z.unknown() });
const FixtureTraceV1 = z.strictObject({
  profile: z.literal("fixture"),
  attemptId: z.uuid(),
  traceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  steps: z.array(FixtureStepV1).min(1).max(MAX_FIXTURE_FRAMES),
});

export type ExecutionFixtureClockV1 = {
  nowEpochMs(): number;
  sleep(delayMs: number, signal: AbortSignal): Promise<void>;
};

export type ExecutionFixtureStreamV1 = {
  traceId: string;
  execute(signal: AbortSignal): AsyncIterable<ExecutionProviderObservation>;
};

const wallClock: ExecutionFixtureClockV1 = {
  nowEpochMs: () => Date.now(),
  sleep: (delayMs, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, delayMs);
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(abortError()); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  }),
};

/**
 * Build a deterministic, zero-egress stream source for explicit fixture runs.
 * It emits only normalized synthetic observations and has no credential, HTTP,
 * persistence, or publication ports. Invalid fixture traces are rejected up front.
 */
export function createExecutionFixtureStreamV1(traceValue: unknown, clock: ExecutionFixtureClockV1 = wallClock): ExecutionFixtureStreamV1 | null {
  const parsed = FixtureTraceV1.safeParse(traceValue);
  if (!parsed.success || !clock || typeof clock.nowEpochMs !== "function" || typeof clock.sleep !== "function") return null;
  const trace = parsed.data;
  const steps: Array<{ delayMs: number; frame: ExecutionProviderFrame }> = [];
  let totalDelayMs = 0;
  for (const step of trace.steps) {
    totalDelayMs += step.delayMs;
    const frame = ExecutionProviderFrameV1.safeParse(step.frame);
    if (totalDelayMs > MAX_FIXTURE_DELAY_MS || !frame.success) return null;
    steps.push({ delayMs: step.delayMs, frame: frame.data });
  }

  return {
    traceId: trace.traceId,
    async *execute(signal: AbortSignal): AsyncIterable<ExecutionProviderObservation> {
      if (!(signal instanceof AbortSignal)) throw new TypeError("FIXTURE_ABORT_SIGNAL_REQUIRED");
      let previousEpochMs = Number.NEGATIVE_INFINITY;
      for (const [index, step] of steps.entries()) {
        if (signal.aborted) throw abortError();
        if (step.delayMs > 0) await clock.sleep(step.delayMs, signal);
        if (signal.aborted) throw abortError();
        const epochMs = clock.nowEpochMs();
        if (!Number.isSafeInteger(epochMs) || !Number.isFinite(new Date(epochMs).getTime()) || epochMs < previousEpochMs) {
          throw new Error("FIXTURE_CLOCK_INVALID");
        }
        previousEpochMs = epochMs;
        const observation = ExecutionProviderObservationV1.safeParse({
          schemaVersion: 1,
          attemptId: trace.attemptId,
          sequence: index + 1,
          observedAtUtc: new Date(epochMs).toISOString(),
          frame: step.frame,
        });
        if (!observation.success) throw new Error("FIXTURE_OBSERVATION_INVALID");
        yield observation.data;
      }
    },
  };
}

function abortError(): Error {
  const error = new Error("FIXTURE_EXECUTION_ABORTED");
  error.name = "AbortError";
  return error;
}
