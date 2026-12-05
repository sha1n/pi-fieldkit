import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { current } from '../helpers/current.ts';
import { JsonlDecoder, MAX_LINE_BYTES } from '../../extensions/subagents/jsonl.ts';

const bytes = (s: string) => new TextEncoder().encode(s);

function split(text: string, size: number): Uint8Array[] {
  const encoded = bytes(text);
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < encoded.length; at += size) chunks.push(encoded.subarray(at, at + size));
  return chunks;
}

/** A JSON string literal that is exactly `length` ASCII bytes long. */
function jsonOfLength(length: number): string {
  return `"${'a'.repeat(length - 2)}"`;
}

describe('JsonlDecoder newline scan', () => {
  it('scans a record that arrives in many chunks once', () => {
    const line = `{"pad":"${'x'.repeat(100_000)}"}\n`;
    const chunks = split(line, 100);
    const decoder = new JsonlDecoder();
    const records: unknown[] = [];
    for (const chunk of chunks) records.push(...decoder.push(chunk));
    assert.equal(chunks.length > 1000, true);
    assert.deepEqual(records, [{ pad: 'x'.repeat(100_000) }]);
    assert.equal(decoder.scannedBytes, line.length);
  });

  it('scans a chunk of many lines once', () => {
    const text = `${Array.from({ length: 500 }, (_, i) => `{"i":${i}}\n`).join('')}{"i":`;
    const decoder = new JsonlDecoder();
    assert.equal(decoder.push(bytes(text)).length, 500);
    assert.equal(decoder.scannedBytes, text.length);
    assert.deepEqual(decoder.push(bytes('500}\n')), [{ i: 500 }]);
    assert.equal(decoder.scannedBytes, text.length + 5);
  });

  it('scans string chunks once', () => {
    const decoder = new JsonlDecoder();
    const chunks = ['{"a":', '"bc', 'd"}\n{"b"', ':2}\n'];
    const records = chunks.flatMap((chunk) => decoder.push(chunk));
    assert.deepEqual(records, [{ a: 'bcd' }, { b: 2 }]);
    assert.equal(decoder.scannedBytes, chunks.join('').length);
  });
});

describe('JsonlDecoder line budget', () => {
  it('defaults to a 64 MiB line budget', () => {
    assert.equal(MAX_LINE_BYTES, 64 * 1024 * 1024);
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push('x'.repeat(MAX_LINE_BYTES)), []);
    assert.equal(decoder.error, undefined);
    decoder.push('x');
    const error = current(() => decoder.error);
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(`\\b${MAX_LINE_BYTES} bytes\\b`));
  });

  it('accepts a line of exactly the budget, not counting the LF', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 64 });
    const line = jsonOfLength(64);
    assert.deepEqual(decoder.push(bytes(`${line}\n`)), [line.slice(1, -1)]);
    assert.equal(decoder.error, undefined);
  });

  it('rejects a complete line one byte over the budget', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 64 });
    assert.deepEqual(decoder.push(bytes(`{"a":1}\n${jsonOfLength(65)}\n`)), [{ a: 1 }]);
    assert.ok(decoder.error instanceof Error);
    assert.match(decoder.error.message, /\b64 bytes\b/);
    assert.match(decoder.error.message, /line/i);
  });

  it('stops buffering on the chunk that takes a partial line past the budget', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 100 });
    assert.deepEqual(decoder.push(bytes('{"a":1}\n"')), [{ a: 1 }]);
    for (let i = 0; i < 3; i++) {
      decoder.push(bytes('a'.repeat(33)));
      assert.equal(decoder.error, undefined, `partial line of ${1 + 33 * (i + 1)} bytes is within the budget`);
    }
    decoder.push(bytes('a'.repeat(33)));
    assert.ok(decoder.error instanceof Error, 'a partial line of 133 bytes exceeds the budget');
    assert.match(decoder.error.message, /\b100 bytes\b/);
  });

  it('measures the budget in UTF-8 bytes, not characters', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 100 });
    decoder.push(bytes(`"${'é'.repeat(60)}`));
    assert.ok(decoder.error instanceof Error, '60 two-byte characters exceed a 100-byte budget');
  });

  it('ignores all input after the budget is exceeded', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 16 });
    decoder.push(bytes(`"${'a'.repeat(20)}`));
    const error = decoder.error;
    assert.ok(error instanceof Error);
    assert.deepEqual(decoder.push(bytes('"\n{"a":1}\n')), []);
    assert.deepEqual(decoder.push('{"b":2}'), []);
    assert.deepEqual(decoder.flush(), []);
    assert.equal(decoder.error, error);
    assert.equal(decoder.invalidLines, 0);
  });
});

describe('JsonlDecoder framing on raw bytes', () => {
  it('searches the LF shared by a partial line and the rest of the chunk once', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(bytes('{"a":')), []);
    assert.deepEqual(decoder.push(bytes('1}\n{"b":')), [{ a: 1 }]);
    assert.deepEqual(decoder.push(bytes('2}\n')), [{ b: 2 }]);
    assert.equal(decoder.scannedBytes, '{"a":1}\n{"b":2}\n'.length);
  });

  it('stops scanning at the LF of an oversized line', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 8 });
    const chunk = `{"a":1}\n${jsonOfLength(9)}\n{"b":2}\n`;
    assert.deepEqual(decoder.push(bytes(chunk)), [{ a: 1 }]);
    assert.ok(decoder.error instanceof Error);
    assert.equal(decoder.scannedBytes, 8 + 9 + 1);
  });

  it('measures invalid UTF-8 by its bytes, not by its decoded replacement characters', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 4 });
    const records = decoder.push(new Uint8Array([34, 255, 97, 34, 10, 49, 10, 50, 10]));
    assert.equal(decoder.error, undefined);
    assert.deepEqual(records, ['\ufffda', 1, 2]);
  });

  it('decodes multi-byte characters in complete and partial lines', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 64 });
    const text = '{"a":"é"}\n{"b":"日本"}\n{"c":"😀"}\n';
    const records = split(text, 5).flatMap((chunk) => decoder.push(chunk));
    assert.deepEqual(records, [{ a: 'é' }, { b: '日本' }, { c: '😀' }]);
    assert.equal(decoder.error, undefined);
  });

  it('accepts a line of exactly the budget that arrives in many chunks', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 1000 });
    const line = `"${'é'.repeat(499)}"`;
    assert.equal(bytes(line).length, 1000);
    const records = split(`${line}\n`, 7).flatMap((chunk) => decoder.push(chunk));
    assert.deepEqual(records, ['é'.repeat(499)]);
    assert.equal(decoder.error, undefined);
  });
});

describe('JsonlDecoder text boundaries', () => {
  it('decodes a string chunk that ends between the halves of a surrogate pair', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push('{"a":"\ud83d'), []);
    assert.deepEqual(decoder.push('\ude00"}\n'), [{ a: '😀' }]);
    assert.equal(decoder.invalidLines, 0);
  });

  it('counts a lone high surrogate on flush against the budget and the scan', () => {
    const decoder = new JsonlDecoder({ maxLineBytes: 1 });
    assert.deepEqual(decoder.push('\ud800'), []);
    assert.deepEqual(decoder.flush(), []);
    assert.ok(decoder.error instanceof Error, 'U+FFFD takes 3 bytes, over a 1-byte budget');
    assert.match(decoder.error.message, /\b1 bytes\b/);
    assert.equal(decoder.scannedBytes, 3);
  });

  it('keeps a lone high surrogate ahead of the byte chunk that follows it', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push('"\ud800'), []);
    assert.deepEqual(decoder.push(bytes('foobar"\n')), ['\ufffdfoobar']);
    assert.equal(decoder.scannedBytes, 1 + 3 + 8);
  });

  it('flushes a lone high surrogate as U+FFFD', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push('"x\ud800'), []);
    assert.deepEqual(decoder.push('"'), []);
    assert.deepEqual(decoder.flush(), ['x\ufffd']);
  });

  it('strips a BOM at the start of the byte stream', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('{"a":1}\n')])), [{ a: 1 }]);
    assert.equal(decoder.invalidLines, 0);
  });

  it('strips a BOM split across the first chunks', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(new Uint8Array([0xef])), []);
    assert.deepEqual(decoder.push(new Uint8Array([0xbb, 0xbf, ...bytes('{"a":1}\n')])), [{ a: 1 }]);
    assert.equal(decoder.invalidLines, 0);
  });

  it('keeps a BOM that is not at the start of the stream', () => {
    const decoder = new JsonlDecoder();
    const records = decoder.push(new Uint8Array([...bytes('{"a":1}\n'), 0xef, 0xbb, 0xbf, ...bytes('{"b":2}\n')]));
    assert.deepEqual(records, [{ a: 1 }]);
    assert.equal(decoder.invalidLines, 1);
  });
});
