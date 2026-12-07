import { createConnection, type Socket } from "node:net";

const MAX_REPLY_BYTES = 4_096;
const STREAM_CHUNK_BYTES = 64 * 1024;
const SCAN_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 3_000;
const MAX_SIGNATURE_AGE_MS = 24 * 60 * 60 * 1_000;

export type ClamAvScanReceipt = {
  scannerVersion: string;
  signatureDatabaseVersion: number;
  signatureDatabaseUpdatedAt: Date;
  verdict: "clean" | "infected";
};

export async function scanWithClamAv(
  host: string,
  port: number,
  bytes: Buffer,
  signal: AbortSignal,
  now = new Date(),
): Promise<ClamAvScanReceipt> {
  if (bytes.byteLength < 1 || bytes.byteLength > 8 * 1024 * 1024) throw new Error("SCAN_INPUT_LIMIT_INVALID");
  const scanSignal = AbortSignal.any([signal, AbortSignal.timeout(SCAN_TIMEOUT_MS)]);
  const versionSignal = AbortSignal.any([scanSignal, AbortSignal.timeout(VERSION_TIMEOUT_MS)]);
  const versionReply = await command(host, port, Buffer.from("zVERSION\0", "ascii"), VERSION_TIMEOUT_MS, versionSignal);
  const version = parseVersion(versionReply, now);

  const socket = await connect(host, port, SCAN_TIMEOUT_MS, scanSignal);
  try {
    const replyPromise = readReply(socket, scanSignal);
    await write(socket, Buffer.from("zINSTREAM\0", "ascii"), scanSignal);
    for (let offset = 0; offset < bytes.byteLength; offset += STREAM_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, bytes.byteLength));
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(chunk.byteLength);
      await write(socket, length, scanSignal);
      await write(socket, chunk, scanSignal);
    }
    await write(socket, Buffer.alloc(4), scanSignal);
    socket.end();
    const reply = await replyPromise;
    if (/^stream:\s+OK$/i.test(reply)) return { ...version, verdict: "clean" };
    if (/^stream:\s+.+\s+FOUND$/i.test(reply)) return { ...version, verdict: "infected" };
    throw new Error("CLAMD_SCAN_RESPONSE_INVALID");
  } finally {
    socket.destroy();
  }
}

function parseVersion(reply: string, now: Date): Omit<ClamAvScanReceipt, "verdict"> {
  const match = /^ClamAV\s+([^/\s]{1,64})\/(\d{1,12})\/(.{1,80})$/i.exec(reply.trim());
  if (!match) throw new Error("CLAMD_VERSION_RESPONSE_INVALID");
  const databaseVersion = Number(match[2]);
  const signatureUpdatedAt = new Date(match[3]!);
  const age = now.getTime() - signatureUpdatedAt.getTime();
  if (!Number.isSafeInteger(databaseVersion) || databaseVersion < 1 || !Number.isFinite(signatureUpdatedAt.getTime())
    || age < 0 || age > MAX_SIGNATURE_AGE_MS) throw new Error("CLAMD_SIGNATURES_STALE");
  return { scannerVersion: match[1]!, signatureDatabaseVersion: databaseVersion, signatureDatabaseUpdatedAt: signatureUpdatedAt };
}

async function command(host: string, port: number, bytes: Buffer, timeoutMs: number, signal: AbortSignal): Promise<string> {
  const socket = await connect(host, port, timeoutMs, signal);
  try {
    const reply = readReply(socket, signal);
    await write(socket, bytes, signal);
    socket.end();
    return await reply;
  } finally { socket.destroy(); }
}

function connect(host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const timer = setTimeout(() => socket.destroy(new Error("CLAMD_TIMEOUT")), timeoutMs);
    const abort = () => socket.destroy(abortError(signal));
    const failed = (error: Error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      const code = error.message === "CLAMD_TIMEOUT" ? "CLAMD_TIMEOUT"
        : error.message === "CLAMD_REQUEST_CANCELLED" ? "CLAMD_REQUEST_CANCELLED" : "CLAMD_UNAVAILABLE";
      reject(new Error(code));
    };
    socket.once("error", failed);
    socket.once("connect", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      socket.removeListener("error", failed);
      resolve(socket);
    });
    signal.addEventListener("abort", abort, { once: true });
  });
}

function write(socket: Socket, bytes: Buffer, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (socket.destroyed) return Promise.reject(new Error("CLAMD_CONNECTION_CLOSED"));
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { cleanup(); reject(new Error("CLAMD_STREAM_FAILED")); };
    const onClose = () => { cleanup(); reject(new Error("CLAMD_CONNECTION_CLOSED")); };
    const onAbort = () => { cleanup(); reject(abortError(signal)); };
    const onDrain = () => { cleanup(); resolve(); };
    const cleanup = () => {
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      socket.removeListener("drain", onDrain);
      signal.removeEventListener("abort", onAbort);
    };
    socket.once("error", onError);
    socket.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (socket.write(bytes)) { cleanup(); resolve(); }
      else socket.once("drain", onDrain);
    } catch {
      cleanup();
      reject(new Error("CLAMD_STREAM_FAILED"));
    }
  });
}

function readReply(socket: Socket, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cleanup = () => {
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_REPLY_BYTES) { cleanup(); reject(new Error("CLAMD_RESPONSE_TOO_LARGE")); socket.destroy(); return; }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      const reply = Buffer.concat(chunks, total);
      const terminator = reply.indexOf(0);
      if (terminator < 0 || terminator !== reply.length - 1) { reject(new Error("CLAMD_RESPONSE_INVALID")); return; }
      try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(reply.subarray(0, terminator))); }
      catch { reject(new Error("CLAMD_RESPONSE_INVALID")); }
    };
    const onClose = () => { cleanup(); reject(new Error("CLAMD_CONNECTION_CLOSED")); };
    const onError = () => { cleanup(); reject(new Error("CLAMD_CONNECTION_CLOSED")); };
    const onAbort = () => { cleanup(); socket.destroy(); reject(abortError(signal)); };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onClose);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  return new Error(signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? "CLAMD_TIMEOUT" : "CLAMD_REQUEST_CANCELLED");
}
