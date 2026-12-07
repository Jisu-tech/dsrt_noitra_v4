export type SseRecordV1 = { event: string; data: string; id?: string };
export type SseDecodeErrorV1 = "DECODER_CLOSED" | "INVALID_UTF8" | "FRAME_LIMIT_EXCEEDED" | "STREAM_LIMIT_EXCEEDED" | "RECORD_LIMIT_EXCEEDED" | "INCOMPLETE_RECORD";
export type SsePushResultV1 = { ok: true; records: SseRecordV1[] } | { ok: false; error: SseDecodeErrorV1 };

/** Incremental bounded SSE framing. Provider-specific adapters still validate each record's event and JSON schema. */
export class BoundedSseDecoderV1 {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private fields: { event?: string; data: string[]; id?: string } = { data: [] };
  private recordBytes = 0;
  private totalBytes = 0;
  private frameCount = 0;
  private terminalError: SseDecodeErrorV1 | null = null;
  private closed = false;

  constructor(
    private readonly maxFrameBytes = 65_536,
    private readonly maxFrames = 20_000,
    private readonly maxStreamBytes = 8_388_608,
  ) {
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 1 || maxFrameBytes > 65_536
      || !Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > 20_000
      || !Number.isInteger(maxStreamBytes) || maxStreamBytes < 1 || maxStreamBytes > 16_777_216) {
      throw new RangeError("SSE_LIMIT_INVALID");
    }
  }

  push(chunk: Uint8Array): SsePushResultV1 {
    if (this.terminalError) return { ok: false, error: this.terminalError };
    if (this.closed) return { ok: false, error: "DECODER_CLOSED" };
    this.totalBytes += chunk.byteLength;
    if (this.totalBytes > this.maxStreamBytes) return this.fail("STREAM_LIMIT_EXCEEDED");
    let decoded: string;
    try { decoded = this.decoder.decode(chunk, { stream: true }); }
    catch { return this.fail("INVALID_UTF8"); }
    this.pending += decoded;
    return this.drain(false);
  }

  finish(): SsePushResultV1 {
    if (this.terminalError) return { ok: false, error: this.terminalError };
    if (this.closed) return { ok: false, error: "DECODER_CLOSED" };
    try { this.pending += this.decoder.decode(); }
    catch { return this.fail("INVALID_UTF8"); }
    const drained = this.drain(true);
    if (!drained.ok) return drained;
    this.closed = true;
    if (this.fields.data.length === 0 && this.fields.event === undefined && this.fields.id === undefined) this.recordBytes = 0;
    if (this.pending.length > 0 || this.recordBytes > 0 || this.fields.data.length > 0 || this.fields.event !== undefined || this.fields.id !== undefined) {
      this.terminalError = "INCOMPLETE_RECORD";
      return { ok: false, error: this.terminalError };
    }
    return drained;
  }

  private drain(eof: boolean): SsePushResultV1 {
    const records: SseRecordV1[] = [];
    while (true) {
      const newline = this.pending.indexOf("\n");
      const carriageReturn = this.pending.indexOf("\r");
      const delimiter = newline < 0 ? carriageReturn
        : carriageReturn < 0 ? newline : Math.min(newline, carriageReturn);
      if (delimiter < 0 || (!eof && this.pending[delimiter] === "\r" && delimiter === this.pending.length - 1)) {
        if (new TextEncoder().encode(this.pending).byteLength + this.recordBytes > this.maxFrameBytes) return this.fail("RECORD_LIMIT_EXCEEDED");
        break;
      }
      let delimiterBytes = 1;
      if (this.pending[delimiter] === "\r" && this.pending[delimiter + 1] === "\n") delimiterBytes = 2;
      const rawLine = this.pending.slice(0, delimiter);
      this.pending = this.pending.slice(delimiter + delimiterBytes);
      let line = rawLine;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const lineBytes = new TextEncoder().encode(rawLine).byteLength + delimiterBytes;
      this.recordBytes += lineBytes;
      if (this.recordBytes > this.maxFrameBytes) return this.fail("RECORD_LIMIT_EXCEEDED");
      const dispatched = this.consumeLine(line);
      if (dispatched === "limit") return this.fail("FRAME_LIMIT_EXCEEDED");
      if (dispatched) records.push(dispatched);
    }
    return { ok: true, records };
  }

  private consumeLine(line: string): SseRecordV1 | "limit" | null {
    if (line === "") {
      this.recordBytes = 0;
      if (this.fields.data.length === 0) { this.fields = { data: [] }; return null; }
      if (this.frameCount >= this.maxFrames) return "limit";
      this.frameCount += 1;
      const record: SseRecordV1 = {
        event: this.fields.event ? this.fields.event : "message",
        data: this.fields.data.join("\n"),
        ...(this.fields.id === undefined ? {} : { id: this.fields.id }),
      };
      this.fields = { data: [] };
      return record;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.fields.data.push(value);
    else if (field === "event") this.fields.event = value;
    else if (field === "id" && !value.includes("\u0000")) this.fields.id = value;
    return null;
  }

  private fail(error: SseDecodeErrorV1): SsePushResultV1 {
    this.terminalError = error;
    return { ok: false, error };
  }
}
