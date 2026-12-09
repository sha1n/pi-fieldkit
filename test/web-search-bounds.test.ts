import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { readConfig } from '../extensions/web-search/config.ts';
import { WebSearchError } from '../extensions/web-search/errors.ts';
import { readApiError } from '../extensions/web-search/http.ts';
import { normalizeRequest } from '../extensions/web-search/request.ts';

const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
const HOSTILE = '\u001b[31mred\u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007\u009b2J\u007f\r\nnext\u0085line';
const MIB = 1024 * 1024;

function inputError(fn: () => unknown): WebSearchError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof WebSearchError, `expected WebSearchError, got ${String(error)}`);
    assert.equal(error.kind, 'input');
    return error;
  }
  assert.fail('expected an input error');
}

function configError(fn: () => unknown): WebSearchError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof WebSearchError, `expected WebSearchError, got ${String(error)}`);
    assert.equal(error.kind, 'config');
    return error;
  }
  assert.fail('expected a config error');
}

const notDomain = (field: string, index: number) =>
  `WebSearch failed (input): ${field}[${index}] is not a domain name such as example.com.`;

describe('domain filters are normalized to validated hostnames', () => {
  const accepted: [string, string][] = [
    ['example.com', 'example.com'],
    ['  Example.COM  ', 'example.com'],
    ['\texample.com\n', 'example.com'],
    ['docs.python.org', 'docs.python.org'],
    ['123.example', '123.example'],
    ['a-b.example', 'a-b.example'],
    ['example.com.', 'example.com'],
    ['https://example.com', 'example.com'],
    ['HTTPS://EXAMPLE.COM', 'example.com'],
    ['http://example.com/', 'example.com'],
    ['https://docs.github.com/en/x', 'docs.github.com'],
    ['https://example.com./a/b', 'example.com'],
    ['Bücher.example', 'xn--bcher-kva.example'],
    ['https://Bücher.example/x', 'xn--bcher-kva.example'],
    ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
    ['example\u3002com', 'example.com'],
    ['EXAMPLE\uFF0ECOM', 'example.com'],
    ['example\uFF61com', 'example.com'],
    ['https://example\u3002com/', 'example.com'],
    [`${'a'.repeat(63)}.example`, `${'a'.repeat(63)}.example`],
  ];
  for (const [input, expected] of accepted) {
    it(`accepts ${JSON.stringify(input)} as ${JSON.stringify(expected)}`, () => {
      assert.deepEqual(normalizeRequest({ query: 'q', allowedDomains: [input] }).allowedDomains, [expected]);
      assert.deepEqual(normalizeRequest({ query: 'q', blockedDomains: [input] }).blockedDomains, [expected]);
    });
  }

  // 253 characters: four 62-character labels and a 1-character label joined by dots.
  const name253 = `${['a', 'b', 'c', 'd'].map((c) => c.repeat(62)).join('.')}.e`;
  it('accepts a 253-character name, with or without a trailing dot, bare or as a URL', () => {
    assert.equal(name253.length, 253);
    for (const input of [name253, `${name253}.`, `https://${name253}/`, `https://${name253}./`]) {
      assert.deepEqual(normalizeRequest({ query: 'q', allowedDomains: [input] }).allowedDomains, [name253]);
    }
  });

  const rejected: [string, string][] = [
    ['empty', ''],
    ['blank', '   '],
    ['scheme only', 'https://'],
    ['http scheme only', 'http://'],
    ['userinfo', 'user@example.com'],
    ['URL userinfo', 'https://user@example.com/'],
    ['URL user and password', 'https://u:p@example.com/'],
    ['backslash userinfo', 'https://example.com\\@evil.example/'],
    ['port', 'example.com:443'],
    ['URL default port', 'https://example.com:443/'],
    ['URL other port', 'http://example.com:8080'],
    ['URL query', 'https://example.com/a?b=1'],
    ['URL empty query', 'https://example.com?'],
    ['URL fragment', 'https://example.com#f'],
    ['URL empty fragment', 'https://example.com/#'],
    ['other scheme', 'ftp://example.com'],
    ['file URL', 'file:///etc/hosts'],
    ['javascript URL', 'javascript:alert(1)'],
    ['special scheme without slashes', 'https:example.com'],
    ['scheme-relative', '//example.com'],
    ['bare host with a path', 'example.com/docs'],
    ['backslash path', 'example.com\\evil'],
    ['URL backslash path', 'https://example.com\\evil'],
    ['wildcard', '*.example.com'],
    ['URL wildcard', 'https://*.example.com/'],
    ['inner space', 'exa mple.com'],
    ['inner tab', 'exa\tmple.com'],
    ['inner newline', 'exa\nmple.com'],
    ['URL inner tab', 'https://exa\tmple.com/'],
    ['percent-encoding', 'exa%6Dple.com'],
    ['URL percent-encoding', 'https://exa%6Dple.com/'],
    ['IPv4', '127.0.0.1'],
    ['URL IPv4', 'https://1.2.3.4/'],
    ['IPv4 shorthand', '0x7f.1'],
    ['numeric last label', 'example.123'],
    ['IPv6', '[::1]'],
    ['URL IPv6', 'https://[::1]/'],
    ['bare IPv6', '::1'],
    ['empty label', 'a..example'],
    ['leading dot', '.example.com'],
    ['two trailing dots', 'example.com..'],
    ['lone dot', '.'],
    ['leading hyphen', '-a.example'],
    ['trailing hyphen', 'a-.example'],
    ['underscore', '_dmarc.example.com'],
    ['64-character label', `${'a'.repeat(64)}.example`],
    ['ESC', '\u001b[31mexample.com'],
    ['NUL', 'example.com\u0000'],
    ['C1', 'example\u009b.com'],
    ['DEL', 'example\u007f.com'],
    ['invalid punycode', 'xn--a.example'],
  ];
  for (const [label, input] of rejected) {
    it(`rejects a ${label} entry with fixed text`, () => {
      const allowed = inputError(() => normalizeRequest({ query: 'q', allowedDomains: ['nodejs.org', input] }));
      assert.equal(allowed.message, notDomain('allowed_domains', 1));
      const blocked = inputError(() => normalizeRequest({ query: 'q', blockedDomains: [input] }));
      assert.equal(blocked.message, notDomain('blocked_domains', 0));
    });
  }

  it('rejects a 254-character name, bare or as a URL', () => {
    const name254 = `a${name253}`;
    for (const input of [name254, `${name254}.`, `https://${name254}/`]) {
      const error = inputError(() => normalizeRequest({ query: 'q', allowedDomains: [input] }));
      assert.equal(error.message, notDomain('allowed_domains', 0));
    }
  });

  it('rejects a MiB entry with fixed text that does not quote it', () => {
    for (const input of ['a'.repeat(4 * MIB), `https://example.com/${'"\\'.repeat(2 * MIB)}?`, HOSTILE.repeat(64 * 1024)]) {
      const error = inputError(() => normalizeRequest({ query: 'q', blockedDomains: [input] }));
      assert.equal(error.message, notDomain('blocked_domains', 0));
    }
  });

  it('accepts at most 100 entries per filter, with fixed text past that', () => {
    const domains = Array.from({ length: 101 }, (_, i) => `d${i}.example`);
    assert.equal(normalizeRequest({ query: 'q', allowedDomains: domains.slice(0, 100) }).allowedDomains.length, 100);
    for (const field of ['allowed_domains', 'blocked_domains'] as const) {
      const key = field === 'allowed_domains' ? 'allowedDomains' : 'blockedDomains';
      const error = inputError(() => normalizeRequest({ query: 'q', [key]: domains }));
      assert.equal(error.message, `WebSearch failed (input): ${field} has more than 100 entries.`);
    }
  });
});

describe('unknown webSearch settings keys are bounded in the error', () => {
  const KNOWN = 'Known settings: enabled, model, effort, contextSize, timeoutSeconds, provider.';
  const unknown = (shown: string) => `WebSearch failed (config): Unknown setting webSearch.${shown}. ${KNOWN}`;

  it('names a 64-character key in full', () => {
    const key = 'k'.repeat(64);
    assert.equal(configError(() => readConfig({ webSearch: { [key]: 1 } })).message, unknown(key));
  });

  it('cuts a 65-character key to 63 characters and an ellipsis', () => {
    const key = 'k'.repeat(65);
    assert.equal(configError(() => readConfig({ webSearch: { [key]: 1 } })).message, unknown(`${'k'.repeat(63)}…`));
  });

  it('makes a key with control sequences one line without control characters', () => {
    const message = configError(() => readConfig({ webSearch: { [HOSTILE]: 1 } })).message;
    assert.doesNotMatch(message, CONTROLS);
    assert.equal(message, unknown('[31mred]8;;https://evil.examplelink]8;;2J nextline'));
  });

  it('bounds a MiB key and names only one unknown key', () => {
    const settings = { webSearch: { [HOSTILE.repeat(16 * 1024)]: 1, ['x'.repeat(MIB)]: 2, other: 3 } };
    const message = configError(() => readConfig(settings)).message;
    assert.doesNotMatch(message, CONTROLS);
    assert.ok(message.length <= unknown('').length + 64, `message is ${message.length} characters`);
    assert.ok(!message.includes('xxxx'), 'a second unknown key was named');
    assert.ok(!message.includes('other'), 'a third unknown key was named');
  });
});

describe('error-body reading keeps only an owned copy of the capped bytes', () => {
  const CAP = 64 * 1024;
  const realDecode = TextDecoder.prototype.decode;
  let decoded: { bytes: number; backing: number }[] = [];

  function spyDecode(): void {
    decoded = [];
    TextDecoder.prototype.decode = function (
      this: TextDecoder,
      input?: Parameters<TextDecoder['decode']>[0],
      options?: Parameters<TextDecoder['decode']>[1],
    ) {
      if (input && ArrayBuffer.isView(input)) decoded.push({ bytes: input.byteLength, backing: input.buffer.byteLength });
      return realDecode.call(this, input, options);
    };
  }

  afterEach(() => {
    TextDecoder.prototype.decode = realDecode;
  });

  function response(chunks: Uint8Array[]): Response {
    let i = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (i < chunks.length) controller.enqueue(chunks[i++]);
          else controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 500 });
  }

  /** `text` at the start of a fresh `backing`-byte buffer, as a view of only its bytes. */
  function viewInto(text: string, backing: number): Uint8Array {
    const bytes = new Uint8Array(backing);
    const { written } = new TextEncoder().encodeInto(text, bytes);
    return bytes.subarray(0, written);
  }

  function assertOwned(): void {
    assert.ok(decoded.length > 0, 'the error body was not decoded with TextDecoder');
    for (const { bytes, backing } of decoded) {
      assert.ok(bytes <= CAP, `decoded ${bytes} bytes`);
      assert.ok(backing <= CAP, `decoded a view of a ${backing}-byte buffer`);
    }
  }

  it('decodes a small body delivered as a view of a 4 MiB chunk from a buffer of at most the cap', async () => {
    spyDecode();
    const chunk = viewInto(JSON.stringify({ error: { message: 'boom' } }), 4 * MIB);
    const error = await readApiError(response([chunk]), new AbortController().signal);
    assert.equal(error.message, 'boom');
    assertOwned();
  });

  it('decodes a body split across views of large chunks and empty chunks from a buffer of at most the cap', async () => {
    spyDecode();
    const json = JSON.stringify({ error: { message: 'x'.repeat(CAP - 100) } });
    const half = Math.floor(json.length / 2);
    const chunks = [new Uint8Array(0), viewInto(json.slice(0, half), 2 * MIB), new Uint8Array(0), viewInto(json.slice(half), 3 * MIB)];
    const error = await readApiError(response(chunks), new AbortController().signal);
    assert.equal(error.message, 'x'.repeat(CAP - 100));
    assertOwned();
  });

  it('decodes at most the cap of a single several-MiB chunk, from a buffer of at most the cap', async () => {
    spyDecode();
    const chunk = new Uint8Array(4 * MIB).fill(0x61);
    const error = await readApiError(response([chunk]), new AbortController().signal);
    assert.deepEqual(error, {});
    for (const { bytes, backing } of decoded) {
      assert.ok(bytes <= CAP, `decoded ${bytes} bytes`);
      assert.ok(backing <= CAP, `decoded a view of a ${backing}-byte buffer`);
    }
  });

  it('decodes at most the cap of chunks crossing it, from a buffer of at most the cap', async () => {
    spyDecode();
    const chunks = [viewInto('a'.repeat(CAP - 10), 2 * MIB), new Uint8Array(0), new Uint8Array(MIB).fill(0x62)];
    const error = await readApiError(response(chunks), new AbortController().signal);
    assert.deepEqual(error, {});
    const total = decoded.reduce((sum, d) => sum + d.bytes, 0);
    assert.ok(total <= CAP, `decoded ${total} bytes`);
    for (const { backing } of decoded) assert.ok(backing <= CAP, `decoded a view of a ${backing}-byte buffer`);
  });
});
