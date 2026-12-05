import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';

/** Default upper bound on one JSONL line, in UTF-8 bytes, excluding its LF. */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;

const LF = 0x0a;
const BOM = 0xfeff;

/** Serializes one record as a single LF-terminated JSONL line. */
export function encodeJsonl(record: unknown): string {
  // JSON.stringify escapes CR and LF inside strings, so the only raw LF is the terminator.
  return `${JSON.stringify(record)}\n`;
}

export interface JsonlDecoderOptions {
  /** Upper bound on one line in UTF-8 bytes, excluding its LF. Defaults to `MAX_LINE_BYTES`. */
  maxLineBytes?: number;
}

/**
 * Incremental JSONL decoder for a byte or text stream. Splits only on LF (not on
 * U+2028/U+2029), strips a CR before the LF and a BOM at the start of the stream,
 * skips blank lines, and counts unparsable lines in `invalidLines` instead of
 * throwing. Each input byte is searched for LF at most once. A line longer than
 * the budget sets `error` and stops decoding: every later call returns no records.
 */
export class JsonlDecoder {
  invalidLines = 0;
  /** Input bytes searched for LF so far. */
  scannedBytes = 0;
  /** Set once a line exceeds the budget. */
  error: Error | undefined;
  private readonly maxLineBytes: number;
  // Decoding the unterminated line as it arrives keeps no raw copy of it.
  private readonly partialDecoder = new StringDecoder('utf8');
  private partialText = '';
  private partialBytes = 0;
  // A string chunk may end between the halves of a surrogate pair.
  private highSurrogate = '';
  private atStreamStart = true;

  constructor(options: JsonlDecoderOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? MAX_LINE_BYTES;
  }

  push(chunk: Uint8Array | string): unknown[] {
    const records: unknown[] = [];
    if (this.error) return records;
    if (typeof chunk === 'string') {
      this.pushBytes(this.encodeText(chunk), records);
    } else {
      this.commitSurrogate(records);
      if (!this.error) this.pushBytes(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), records);
    }
    return records;
  }

  /** Decodes a final line that has no terminating LF. */
  flush(): unknown[] {
    const records: unknown[] = [];
    if (this.error) return records;
    this.commitSurrogate(records);
    if (!this.error) this.parseLine(this.takePartial(undefined), records);
    return records;
  }

  /** A carried high surrogate that no low surrogate followed becomes U+FFFD, counted like any other input. */
  private commitSurrogate(out: unknown[]): void {
    if (this.highSurrogate === '') return;
    const surrogate = this.highSurrogate;
    this.highSurrogate = '';
    this.pushBytes(Buffer.from(surrogate, 'utf8'), out);
  }

  private pushBytes(bytes: Buffer, records: unknown[]): void {
    const ends: number[] = [];
    let start = 0;
    let lineBytes = this.partialBytes;
    let newline = bytes.indexOf(LF);
    while (newline >= 0) {
      lineBytes += newline - start;
      if (lineBytes > this.maxLineBytes) {
        this.scannedBytes += newline + 1;
        this.parseLines(bytes, ends, records);
        this.fail();
        return;
      }
      ends.push(newline);
      start = newline + 1;
      lineBytes = 0;
      newline = bytes.indexOf(LF, start);
    }
    this.scannedBytes += bytes.length;
    this.parseLines(bytes, ends, records);
    if (lineBytes + bytes.length - start > this.maxLineBytes) {
      this.fail();
      return;
    }
    if (start < bytes.length) {
      this.partialText += this.partialDecoder.write(bytes.subarray(start));
      this.partialBytes += bytes.length - start;
    }
  }

  private encodeText(text: string): Buffer {
    let joined = this.highSurrogate + text;
    this.highSurrogate = '';
    const last = joined.charCodeAt(joined.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      this.highSurrogate = joined.slice(-1);
      joined = joined.slice(0, -1);
    }
    return Buffer.from(joined, 'utf8');
  }

  private parseLines(bytes: Buffer, ends: readonly number[], out: unknown[]): void {
    if (ends.length === 0) return;
    let index = 0;
    let start = 0;
    if (this.partialBytes > 0) {
      this.parseLine(this.takePartial(bytes.subarray(0, ends[0])), out);
      start = ends[0] + 1;
      index = 1;
    }
    if (index === ends.length) return;
    const regionStart = start;
    const end = ends[ends.length - 1];
    // One decode for the run of complete lines: decoding line by line costs more than the parse for small records.
    const text = bytes.toString('utf8', regionStart, end);
    // LF never belongs to a multi-byte or invalid UTF-8 sequence. When every byte decoded to one UTF-16 unit,
    // byte offsets are text offsets; otherwise each line is decoded on its own.
    const offsetsMatch = text.length === end - regionStart;
    for (; index < ends.length; index++) {
      const lineEnd = ends[index];
      const line = offsetsMatch ? text.slice(start - regionStart, lineEnd - regionStart) : bytes.toString('utf8', start, lineEnd);
      this.parseLine(line, out);
      start = lineEnd + 1;
    }
  }

  private takePartial(tail: Buffer | undefined): string {
    const line = this.partialText + (tail ? this.partialDecoder.end(tail) : this.partialDecoder.end());
    this.partialText = '';
    this.partialBytes = 0;
    return line;
  }

  private fail(): void {
    this.error = new Error(`JSONL line exceeds the limit of ${this.maxLineBytes} bytes`);
    this.partialDecoder.end();
    this.partialText = '';
    this.partialBytes = 0;
    this.highSurrogate = '';
  }

  private parseLine(raw: string, out: unknown[]): void {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (this.atStreamStart) {
      this.atStreamStart = false;
      if (line.charCodeAt(0) === BOM) line = line.slice(1);
    }
    if (line.trim() === '') return;
    try {
      out.push(JSON.parse(line));
    } catch {
      this.invalidLines++;
    }
  }
}
