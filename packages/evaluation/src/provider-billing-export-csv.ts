export type ProviderBillingCsvParseResultV1 =
  | {
      ok: false;
      reason:
        | "INPUT_INVALID"
        | "FILE_TOO_LARGE"
        | "UTF8_INVALID"
        | "CSV_MALFORMED"
        | "HEADER_INVALID"
        | "REPEATED_HEADER"
        | "ROW_WIDTH_INVALID"
        | "ROW_LIMIT_EXCEEDED"
        | "COLUMN_LIMIT_EXCEEDED"
        | "FIELD_LIMIT_EXCEEDED";
    }
  | { ok: true; headers: string[]; rows: string[][]; byteLength: number; hadUtf8Bom: boolean };

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_DATA_ROWS = 10_000;
const MAX_COLUMNS = 128;
const MAX_FIELD_LENGTH = 4_096;

/** Parse bounded UTF-8 CSV as inert cells; provider mapping and import authorization are separate. */
export function parseProviderBillingCsvV1(input: unknown): ProviderBillingCsvParseResultV1 {
  if (!(input instanceof Uint8Array)) return { ok: false, reason: "INPUT_INVALID" };
  if (input.byteLength > MAX_BYTES) return { ok: false, reason: "FILE_TOO_LARGE" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    return { ok: false, reason: "UTF8_INVALID" };
  }
  const hadUtf8Bom = text.charCodeAt(0) === 0xfeff;
  if (hadUtf8Bom) text = text.slice(1);

  const parsed: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let afterQuote = false;
  let atFieldStart = true;
  let failure: Extract<ProviderBillingCsvParseResultV1, { ok: false }>["reason"] | null = null;

  const finishField = () => {
    row.push(field);
    field = "";
    afterQuote = false;
    atFieldStart = true;
    if (row.length > MAX_COLUMNS) failure = "COLUMN_LIMIT_EXCEEDED";
  };
  const finishRow = () => {
    finishField();
    parsed.push(row);
    row = [];
    if (parsed.length > MAX_DATA_ROWS + 1) failure = "ROW_LIMIT_EXCEEDED";
  };
  const append = (value: string) => {
    field += value;
    atFieldStart = false;
    if (field.length > MAX_FIELD_LENGTH) failure = "FIELD_LIMIT_EXCEEDED";
  };

  for (let index = 0; index < text.length && failure === null; index += 1) {
    const character = text[index]!;
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          append('"');
          index += 1;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else append(character);
      continue;
    }

    if (afterQuote) {
      if (character === ",") finishField();
      else if (character === "\n") finishRow();
      else if (character === "\r" && text[index + 1] === "\n") {
        finishRow();
        index += 1;
      } else failure = "CSV_MALFORMED";
      continue;
    }

    if (character === '"') {
      if (!atFieldStart) failure = "CSV_MALFORMED";
      else inQuotes = true;
    } else if (character === ",") finishField();
    else if (character === "\n") finishRow();
    else if (character === "\r" && text[index + 1] === "\n") {
      finishRow();
      index += 1;
    } else if (character === "\r") failure = "CSV_MALFORMED";
    else append(character);
  }

  if (failure !== null) return { ok: false, reason: failure };
  if (inQuotes) return { ok: false, reason: "CSV_MALFORMED" };
  if (field.length > 0 || row.length > 0 || afterQuote) finishRow();
  if (failure !== null) return { ok: false, reason: failure };
  if (parsed.length === 0 || parsed[0]!.length === 0 || parsed[0]!.some((header) => header.trim().length === 0)) {
    return { ok: false, reason: "HEADER_INVALID" };
  }
  const headers = parsed[0]!;
  const normalizedHeaders = headers.map((header) => header.trim().toLowerCase());
  if (new Set(normalizedHeaders).size !== normalizedHeaders.length) return { ok: false, reason: "HEADER_INVALID" };
  const rows = parsed.slice(1);
  if (rows.some((cells) => cells.length !== headers.length)) return { ok: false, reason: "ROW_WIDTH_INVALID" };
  if (rows.some((cells) => cells.every((cell, index) => cell.trim().toLowerCase() === normalizedHeaders[index]))) {
    return { ok: false, reason: "REPEATED_HEADER" };
  }
  return { ok: true, headers, rows, byteLength: input.byteLength, hadUtf8Bom };
}
