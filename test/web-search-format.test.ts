import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as format from '../extensions/web-search/format.ts';
import type { SearchResult } from '../extensions/web-search/search.ts';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

const base: SearchResult = { answer: 'The answer.', citations: [], sources: [], queries: ['q'], model: 'm1' };

function answerMarker(originalBytes: number): string {
  return `(answer truncated from ${originalBytes} bytes)`;
}

/** The answer bytes left once the marker for an answer of `originalBytes` and its newline are in the budget. */
function answerRoom(originalBytes: number): number {
  return 16 * 1024 - bytes(`\n${answerMarker(originalBytes)}`);
}

function sourcesMarker(omitted: number, originalBytes: number): string {
  return `(${omitted} more sources omitted; sources truncated from ${originalBytes} bytes)`;
}

/** The sources section without the omission marker: the heading and the numbered entry lines. */
function sourcesSection(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf('Sources:');
  assert.ok(start >= 0, 'no Sources: heading');
  const section = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (!/^\d+\. /.test(line)) break;
    section.push(line);
  }
  return section;
}

describe('formatResult byte budgets', () => {
  it('exports the answer and sources budgets', () => {
    assert.equal(format.MAX_ANSWER_BYTES, 16 * 1024);
    assert.equal(format.MAX_SOURCES_BYTES, 4 * 1024);
  });

  it('keeps an answer of exactly the budget whole and unmarked', () => {
    const answer = 'a'.repeat(16 * 1024);
    assert.equal(format.formatResult({ ...base, answer }), answer);
  });

  it('cuts an over-budget answer to the budget and states the original size', () => {
    const answer = 'a'.repeat(40_000);
    const text = format.formatResult({ ...base, answer });
    assert.equal(text, `${'a'.repeat(answerRoom(40_000))}\n${answerMarker(40_000)}`);
    assert.equal(bytes(text), 16 * 1024);
  });

  it('cuts an answer one byte over the budget to exactly the budget, marker included', () => {
    const answer = 'a'.repeat(16 * 1024 + 1);
    const text = format.formatResult({ ...base, answer });
    assert.equal(text, `${'a'.repeat(answerRoom(16 * 1024 + 1))}\n${answerMarker(16 * 1024 + 1)}`);
    assert.equal(bytes(text), 16 * 1024);
  });

  it('cuts a multi-byte answer on a character boundary', () => {
    const answer = '€'.repeat(10_000); // 3 bytes each
    assert.equal(format.formatResult({ ...base, answer }), `${'€'.repeat(Math.floor(answerRoom(30_000) / 3))}\n${answerMarker(30_000)}`);
  });

  it('never splits a surrogate pair', () => {
    const answer = `a${'😀'.repeat(5000)}`; // 1 + 4 * 5000 bytes
    assert.equal(
      format.formatResult({ ...base, answer }),
      `a${'😀'.repeat(Math.floor((answerRoom(20_001) - 1) / 4))}\n${answerMarker(20_001)}`,
    );
  });

  it('puts the answer marker before the sources section', () => {
    const answer = 'a'.repeat(20_000);
    const text = format.formatResult({ ...base, answer, sources: ['https://a.example/'] });
    assert.equal(text, `${'a'.repeat(answerRoom(20_000))}\n${answerMarker(20_000)}\n\nSources:\n1. https://a.example/`);
  });

  it('drops whole source entries past the sources budget and states the original size', () => {
    const sources = Array.from({ length: 20 }, (_, i) => `https://s${String(i).padStart(2, '0')}.example/${'p'.repeat(380)}`);
    const full = ['Sources:', ...sources.map((url, i) => `${i + 1}. ${url}`)];
    const fullBytes = bytes(full.join('\n'));
    const block = (lines: number) => `\n\n${full.slice(0, lines).join('\n')}\n${sourcesMarker(20 - (lines - 1), fullBytes)}`;
    let fits = 1;
    while (fits < full.length && bytes(block(fits + 1)) <= 4 * 1024) fits++;
    const shown = full.slice(0, fits);

    const text = format.formatResult({ ...base, sources });

    assert.deepEqual(sourcesSection(text), shown);
    assert.equal(text, `${base.answer}${block(fits)}`);
    assert.ok(bytes(block(fits)) <= 4 * 1024);
  });

  it('counts sources beyond the 20-entry cap in the omitted total when the budget also cuts', () => {
    const sources = Array.from({ length: 50 }, (_, i) => `https://s${String(i).padStart(2, '0')}.example/${'p'.repeat(380)}`);
    const capped = ['Sources:', ...sources.slice(0, 20).map((url, i) => `${i + 1}. ${url}`)];
    const text = format.formatResult({ ...base, sources });
    const shownEntries = sourcesSection(text).length - 1;
    assert.ok(text.endsWith(`\n${sourcesMarker(50 - shownEntries, bytes(capped.join('\n')))}`), text.slice(-200));
    assert.ok(bytes(text.slice(base.answer.length)) <= 4 * 1024);
  });

  it('skips an entry over the budget and keeps later entries that fit, in order', () => {
    const citations = [{ title: 'T'.repeat(10_000), url: 'https://a.example/' }];
    const sources = ['https://a.example/', 'https://b.example/', 'https://c.example/'];
    const full = ['Sources:', `1. ${'T'.repeat(10_000)} - https://a.example/`, '2. https://b.example/', '3. https://c.example/'];
    const text = format.formatResult({ ...base, citations, sources });
    assert.equal(
      text,
      `${base.answer}\n\nSources:\n1. https://b.example/\n2. https://c.example/\n${sourcesMarker(1, bytes(full.join('\n')))}`,
    );
  });

  it('keeps a later entry that fits after the first 20 entries are all over the budget', () => {
    const oversized = Array.from({ length: 20 }, (_, i) => `https://s${i}.example/${'p'.repeat(5_000)}`);
    const sources = [...oversized, 'https://short.example/'];
    const full = ['Sources:', ...oversized.map((url, i) => `${i + 1}. ${url}`)];
    const text = format.formatResult({ ...base, sources });
    assert.equal(text, `${base.answer}\n\nSources:\n1. https://short.example/\n${sourcesMarker(20, bytes(full.join('\n')))}`);
  });

  it('keeps all 20 entries with the count-only marker when they fit the budget exactly', () => {
    const urls = Array.from({ length: 20 }, (_, i) => `https://s${String(i).padStart(2, '0')}.example/${'p'.repeat(150)}`);
    const blockOf = (list: string[]) =>
      `\n\n${['Sources:', ...list.map((url, i) => `${i + 1}. ${url}`)].join('\n')}\n(1 more sources omitted)`;
    urls[19] += 'q'.repeat(4 * 1024 - bytes(blockOf(urls)));
    const block = blockOf(urls);
    assert.equal(bytes(block), 4 * 1024);

    const text = format.formatResult({ ...base, sources: [...urls, 'https://extra.example/'] });
    assert.equal(text, `${base.answer}${block}`);
  });

  it('emits only the marker, without a heading, when no entry fits', () => {
    const citations = [{ title: 'T'.repeat(10_000), url: 'https://a.example/' }];
    const full = ['Sources:', `1. ${'T'.repeat(10_000)} - https://a.example/`];
    const text = format.formatResult({ ...base, citations, sources: ['https://a.example/'] });
    assert.equal(text, `${base.answer}\n\n${sourcesMarker(1, bytes(full.join('\n')))}`);
  });

  it('bounds the whole output by the two budgets plus the markers', () => {
    const citations = Array.from({ length: 40 }, (_, i) => ({ title: `Title ${i} ${'t'.repeat(2000)}`, url: `https://c${i}.example/` }));
    const sources = Array.from({ length: 60 }, (_, i) => `https://s${i}.example/${'p'.repeat(1000)}`);
    const text = format.formatResult({ ...base, answer: 'x'.repeat(100_000), citations, sources });
    assert.ok(bytes(text) <= 16 * 1024 + 4 * 1024, `output is ${bytes(text)} bytes`);
    const sourcesAt = text.indexOf('\n\nSources:');
    assert.equal(bytes(text.slice(0, sourcesAt)), 16 * 1024);
    assert.ok(bytes(text.slice(sourcesAt)) <= 4 * 1024);
  });
});

describe('toDetails', () => {
  it('bounds an oversized model string full of escape characters and keeps the JSON under 8 KiB', () => {
    const model = '"\\\n\u0001'.repeat(5_000);
    const details = format.toDetails({ ...base, model, usage: { input: 1, output: 2 } }, 5);
    assert.ok(model.startsWith(details.model) && details.model.length > 0);
    assert.ok(bytes(JSON.stringify(details)) <= 8 * 1024, `details are ${bytes(JSON.stringify(details))} bytes`);
  });

  it('keeps the JSON under 8 KiB when every field is oversized and escape-heavy', () => {
    const noisy = (i: number) => `${i}${'"\\\u0001'.repeat(2_000)}`;
    const details = format.toDetails(
      {
        answer: 'a',
        model: noisy(0),
        queries: Array.from({ length: 60 }, (_, i) => noisy(i)),
        sources: Array.from({ length: 60 }, (_, i) => `https://s${i}.example/${'p'.repeat(900)}`),
        citations: Array.from({ length: 60 }, (_, i) => ({ title: noisy(i), url: `https://c${i}.example/${'x'.repeat(900)}` })),
        usage: { input: 1, output: 2 },
      },
      5,
    );
    assert.ok(bytes(JSON.stringify(details)) <= 8 * 1024, `details are ${bytes(JSON.stringify(details))} bytes`);
    assert.ok(details.queries.length >= 1 && details.sources.length >= 1 && details.citations.length >= 1);
  });

  it('never cuts URLs and drops entries whose URL is too long', () => {
    const long = `https://long.example/${'l'.repeat(5_000)}`;
    const sources = [long, 'https://a.example/x', 'https://b.example/y'];
    const citations = [
      { title: 'Long', url: long },
      { title: 'A', url: 'https://a.example/x' },
    ];
    const details = format.toDetails({ ...base, sources, citations }, 5);
    assert.deepEqual(details.sources, ['https://a.example/x', 'https://b.example/y']);
    assert.deepEqual(details.citations, [{ title: 'A', url: 'https://a.example/x' }]);
  });
});
