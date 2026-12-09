import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parseSessionFileEntries } from '../../extensions/subagents/session-file.ts';

// Pi 1.8.0 loads a resumed session file with `loadEntriesFromFile` (`dist/core/session-manager.js:328-372`), which its
// package entry point does not export. It only parses; nothing here projects or walks a session.
const piModule = import.meta.resolve('@earendil-works/pi-coding-agent');
const { loadEntriesFromFile } = (await import(new URL('./core/session-manager.js', piModule).href)) as {
  loadEntriesFromFile: (file: string) => unknown[];
};

const dir = mkdtempSync(join(tmpdir(), 'subagents-session-parse-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
/** What pi's own loader returns for a file holding `content`. */
function piEntries(content: string): unknown[] {
  const file = join(dir, `${files++}.jsonl`);
  writeFileSync(file, content);
  return loadEntriesFromFile(file);
}

const json = (value: unknown) => JSON.stringify(value);
const HEADER = json({ type: 'session', version: 3, id: 'h', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/work' });
const entry = (id: string, parentId: string | null) => json({ type: 'message', id, parentId, message: { role: 'user', content: id } });

const CASES: Record<string, string> = {
  'plain entries': `${HEADER}\n${entry('a', null)}\n${entry('b', 'a')}\n`,
  'a last line without a newline': `${HEADER}\n${entry('a', null)}\n${entry('b', 'a')}`,
  'blank and whitespace-only lines': `${HEADER}\n\n   \n\t\r\n${entry('a', null)}\n \u00A0 \n`,
  'JSON whitespace around an entry': `${HEADER}\n \t${entry('a', null)}\r\n${entry('b', 'a')}  \n`,
  'a byte order mark before an entry': `${HEADER}\n${entry('a', null)}\n\uFEFF${entry('b', 'a')}\n`,
  'a byte order mark before the header': `\uFEFF${HEADER}\n${entry('a', null)}\n`,
  'Unicode spaces around entries': `${HEADER}\n\u00A0${entry('a', null)}\n${entry('b', 'a')}\u2028\n\u000B${entry('c', 'b')}\n\u3000${entry('d', 'c')}\n`,
  'falsy values': `${HEADER}\nnull\nfalse\n0\n""\n${entry('a', null)}\n`,
  'truthy values that are not objects': `${HEADER}\n1\n"text"\n[]\ntrue\n${entry('a', null)}\n`,
  'malformed lines': `${HEADER}\n{"type":\n${entry('a', null)}\n}{\n`,
  'a carriage return alone as a line break': `${HEADER}\r${entry('a', null)}\r${entry('b', 'a')}\n`,
  'a first line that is not a header': `${entry('a', null)}\n${HEADER}\n`,
  'a header without a string id': `${json({ type: 'session', id: 5, cwd: '/work' })}\n${entry('a', null)}\n`,
  'a second session entry': `${HEADER}\n${entry('a', null)}\n${HEADER}\n${entry('b', 'a')}\n`,
  'a replacement character': `${HEADER}\n${entry('a', null)}\n`.replace('"a"', '"\uFFFD"'),
  'an empty file': '',
};

describe('parseSessionFileEntries returns the entries pi loads from a session file', () => {
  for (const [name, content] of Object.entries(CASES)) {
    it(`matches pi for ${name}`, async () => {
      const expected = piEntries(content);
      assert.deepEqual(await parseSessionFileEntries(content), expected);
    });
  }

  it('matches pi for a file with bytes that are not valid UTF-8', async () => {
    const file = join(dir, 'invalid-utf8.jsonl');
    writeFileSync(
      file,
      Buffer.concat([
        Buffer.from(`${HEADER}\n{"type":"message","id":"`),
        Buffer.from([0xc3, 0x28, 0xff]),
        Buffer.from('","parentId":null}\n'),
      ]),
    );
    const content = readFileSync(file, 'utf8');
    assert.deepEqual(await parseSessionFileEntries(content), loadEntriesFromFile(file));
  });
});
