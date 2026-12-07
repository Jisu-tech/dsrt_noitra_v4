const RETRYABLE_STORAGE_FAILURES = new Set(["STORAGE_UNAVAILABLE", "OBJECT_MISSING"]);

export type ExecutionNodeArtifactUploadErrorDispositionV1 = "already_exists" | "retryable" | "rejected";

/** Classify Supabase upload errors without parsing provider messages. */
export function classifyExecutionNodeArtifactUploadErrorV1(error: unknown): ExecutionNodeArtifactUploadErrorDispositionV1 {
  if (!error || typeof error !== "object") return "rejected";
  const value = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  const code = typeof value.code === "string" ? value.code
    : typeof value.statusCode === "string" ? value.statusCode : "";
  const status = typeof value.status === "number" ? value.status
    : typeof value.statusCode === "string" && /^\d{3}$/u.test(value.statusCode) ? Number(value.statusCode) : 0;
  if (status === 409 || code === "ResourceAlreadyExists" || code === "Duplicate") return "already_exists";
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "retryable";
  return "rejected";
}

function isRetryableStorageFailure(error: unknown): boolean {
  return error instanceof Error && RETRYABLE_STORAGE_FAILURES.has(error.message);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("EXECUTION_NODE_ARTIFACT_FINALIZATION_ABORTED");
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("EXECUTION_NODE_ARTIFACT_FINALIZATION_ABORTED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Retry one transient artifact Storage failure without repeating provider execution. */
export async function retryExecutionNodeArtifactStorageV1<T>(input: {
  operation: () => Promise<T>;
  signal?: AbortSignal;
}): Promise<T> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    throwIfAborted(input.signal);
    try {
      return await input.operation();
    } catch (error) {
      if (attempt === 2 || !isRetryableStorageFailure(error)) throw error;
      await delay(150, input.signal);
    }
  }
  throw new Error("EXECUTION_NODE_ARTIFACT_FINALIZATION_UNREACHABLE");
}
