import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeJsonl, JsonlDecoder } from '../../extensions/subagents/jsonl.ts';

const bytes = (s: string) => new TextEncoder().encode(s);

function decodeAll(chunks: Array<Uint8Array | string>) {
  const decoder = new JsonlDecoder();
  const records: unknown[] = [];
  for (const chunk of chunks) records.push(...decoder.push(chunk));
  records.push(...decoder.flush());
  return { records, decoder };
}

describe('JsonlDecoder', () => {
  it('decodes one record per LF-terminated line', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(bytes('{"a":1}\n{"b":2}\n')), [{ a: 1 }, { b: 2 }]);
    assert.equal(decoder.invalidLines, 0);
  });

  it('joins a record split across chunk boundaries', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(bytes('{"type":"mess')), []);
    assert.deepEqual(decoder.push(bytes('age_start"}\n{"x"')), [{ type: 'message_start' }]);
    assert.deepEqual(decoder.push(bytes(':true}\n')), [{ x: true }]);
  });

  it('joins a record split inside a multi-byte UTF-8 character', () => {
    const encoded = bytes('{"text":"héllo → 🎉"}\n');
    for (let cut = 1; cut < encoded.length; cut++) {
      const { records, decoder } = decodeAll([encoded.subarray(0, cut), encoded.subarray(cut)]);
      assert.deepEqual(records, [{ text: 'héllo → 🎉' }], `cut at ${cut}`);
      assert.equal(decoder.invalidLines, 0);
    }
  });

  it('decodes a stream fed one byte at a time', () => {
    const encoded = bytes('{"a":"ü"}\n{"b":"日本"}\n');
    const chunks = Array.from(encoded, (b) => Uint8Array.of(b));
    assert.deepEqual(decodeAll(chunks).records, [{ a: 'ü' }, { b: '日本' }]);
  });

  it('accepts string chunks', () => {
    assert.deepEqual(decodeAll(['{"a":', '1}\n']).records, [{ a: 1 }]);
  });

  it('strips a CR before the LF', () => {
    const { records, decoder } = decodeAll([bytes('{"a":1}\r\n{"b":2}\r'), bytes('\n')]);
    assert.deepEqual(records, [{ a: 1 }, { b: 2 }]);
    assert.equal(decoder.invalidLines, 0);
  });

  it('does not split a record at U+2028 or U+2029 inside a JSON string', () => {
    const line = '{"text":"one\u2028two\u2029three"}\n';
    const { records, decoder } = decodeAll([bytes(line)]);
    assert.deepEqual(records, [{ text: 'one\u2028two\u2029three' }]);
    assert.equal(decoder.invalidLines, 0);
  });

  it('holds a partial last line until it is completed', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(bytes('{"a":1}\n{"b":')), [{ a: 1 }]);
    assert.deepEqual(decoder.push(bytes('2}')), []);
    assert.deepEqual(decoder.push(bytes('\n')), [{ b: 2 }]);
    assert.deepEqual(decoder.flush(), []);
  });

  it('returns a partial last line on flush', () => {
    const decoder = new JsonlDecoder();
    assert.deepEqual(decoder.push(bytes('{"a":1}\n{"b":2}')), [{ a: 1 }]);
    assert.deepEqual(decoder.flush(), [{ b: 2 }]);
  });

  it('counts an unparsable line without throwing and keeps decoding', () => {
    const decoder = new JsonlDecoder();
    let records: unknown[] = [];
    assert.doesNotThrow(() => {
      records = decoder.push(bytes('{"a":1}\nnot json\n{"b":2}\n{"broken":\n'));
    });
    assert.deepEqual(records, [{ a: 1 }, { b: 2 }]);
    assert.equal(decoder.invalidLines, 2);
  });

  it('counts an unparsable partial last line on flush', () => {
    const decoder = new JsonlDecoder();
    decoder.push(bytes('{"a":'));
    assert.deepEqual(decoder.flush(), []);
    assert.equal(decoder.invalidLines, 1);
  });

  it('skips blank lines without counting them', () => {
    const { records, decoder } = decodeAll([bytes('\n{"a":1}\n\n  \n\r\n{"b":2}\n')]);
    assert.deepEqual(records, [{ a: 1 }, { b: 2 }]);
    assert.equal(decoder.invalidLines, 0);
  });
});

describe('encodeJsonl', () => {
  it('writes one LF-terminated line per record', () => {
    const line = encodeJsonl({ type: 'prompt', id: '1', message: 'a\nb\r\nc' });
    assert.ok(line.endsWith('\n'));
    assert.equal(line.indexOf('\n'), line.length - 1);
    assert.ok(!line.includes('\r'));
    assert.deepEqual(JSON.parse(line), { type: 'prompt', id: '1', message: 'a\nb\r\nc' });
  });

  it('round-trips through the decoder, including U+2028 and U+2029', () => {
    const input = [
      { type: 'steer', message: 'x\u2028y\u2029z' },
      { type: 'abort', id: 'é' },
    ];
    const stream = input.map(encodeJsonl).join('');
    assert.deepEqual(decodeAll([bytes(stream)]).records, input);
  });
});
