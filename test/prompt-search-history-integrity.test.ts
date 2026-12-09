import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides this package at runtime; tests run without pi installed.
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const { collectPrompts } = await import('../extensions/prompt-search/prompts.ts');

type SavedPrompt = Awaited<ReturnType<typeof collectPrompts>>[number];

const headerWith = (fields: Record<string, unknown>) => ({ type: 'session', version: 3, timestamp: '2026-01-01T00:00:00.000Z', ...fields });
const header = (id: string, cwd = '/work/a') => headerWith({ id, cwd });
const user = (id: string, timestamp: unknown, content: unknown) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp,
  message: { role: 'user', content },
});
const assistant = (id: string, text: string) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp: '2026-01-01T00:00:01.000Z',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
const jsonl = (...entries: unknown[]) => entries.map(line).join('');
const texts = (prompts: readonly SavedPrompt[]) => prompts.map((p) => p.text);

let dir: string;
let counter = 0;
const freshRoot = async (name: string) => {
  const root = join(dir, `${name}-${counter++}`);
  await mkdir(root, { recursive: true });
  return root;
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prompt-search-integrity-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A root holding a valid session and one whose first line is `badHeader`; returns the prompts collected from it. */
async function scanWithSibling(badHeader: unknown) {
  const root = await freshRoot('header');
  await writeFile(join(root, 'good.jsonl'), jsonl(header('good'), user('u1', '2026-01-02T00:00:00.000Z', 'good prompt')));
  await writeFile(join(root, 'bad.jsonl'), jsonl(badHeader, user('u1', '2026-01-03T00:00:00.000Z', 'bad prompt')));
  return collectPrompts({ root, grouped: false });
}

const assertStringFields = (prompts: readonly SavedPrompt[]) => {
  for (const p of prompts) {
    for (const field of ['text', 'timestamp', 'cwd', 'sessionId', 'sessionFile'] as const) {
      assert.equal(typeof p[field], 'string', `${field} is a string`);
    }
  }
};

describe('collectPrompts session header narrowing', () => {
  const nonStringIds: [string, unknown][] = [
    ['an object with a non-callable toString', { toString: 1 }],
    ['an object with non-callable toString and valueOf', { toString: 1, valueOf: 1 }],
    ['an array holding an object with a non-callable toString', [{ toString: 1 }]],
    ['a plain object', { a: 1 }],
    ['a number', 42],
    ['a boolean', true],
    ['null', null],
    ['an array of strings', ['x']],
  ];
  for (const [what, id] of nonStringIds) {
    it(`skips a session whose header id is ${what}, keeping its siblings`, async () => {
      const prompts = await scanWithSibling(headerWith({ id, cwd: '/work/bad' }));

      assert.deepEqual(texts(prompts), ['good prompt']);
      assert.deepEqual(
        prompts.map((p) => p.sessionId),
        ['good'],
      );
      assertStringFields(prompts);
    });
  }

  it('keeps a legacy session whose header has no id, with an empty session id', async () => {
    const prompts = await scanWithSibling(headerWith({ cwd: '/work/legacy' }));

    assert.deepEqual(texts(prompts), ['bad prompt', 'good prompt']);
    assert.equal(prompts[0].sessionId, '');
    assert.equal(prompts[0].cwd, '/work/legacy');
  });

  const nonStringCwds: [string, unknown][] = [
    ['an object with a non-callable toString', { toString: 1 }],
    ['a number', 42],
    ['null', null],
    ['an array of strings', ['/work/x']],
  ];
  for (const [what, cwd] of nonStringCwds) {
    it(`keeps a session whose header cwd is ${what} with an empty cwd, without coercing it`, async () => {
      const prompts = await scanWithSibling(headerWith({ id: 'bad', cwd }));

      assert.deepEqual(texts(prompts), ['bad prompt', 'good prompt']);
      assert.equal(prompts[0].cwd, '');
      assertStringFields(prompts);
    });
  }

  const nonStringTimestamps: [string, unknown][] = [
    ['an object with a non-callable toString', { toString: 1 }],
    ['a number', 1767225600000],
    ['null', null],
    ['an array of strings', ['2026-01-04T00:00:00.000Z']],
  ];
  for (const [what, timestamp] of nonStringTimestamps) {
    it(`skips an entry whose timestamp is ${what}, keeping the rest of its session`, async () => {
      const root = await freshRoot('timestamp');
      await writeFile(
        join(root, 's.jsonl'),
        jsonl(header('s'), user('u1', timestamp, 'odd timestamp'), user('u2', '2026-01-02T00:00:00.000Z', 'valid entry')),
      );

      const prompts = await collectPrompts({ root, grouped: false });

      assert.deepEqual(texts(prompts), ['valid entry']);
      assertStringFields(prompts);
    });
  }

  const nonStringContents: [string, unknown][] = [
    ['an object with a non-callable toString', { toString: 1 }],
    ['a number', 7],
    ['a text part whose text is an object with a non-callable toString', [{ type: 'text', text: { toString: 1 } }]],
    ['a text part whose text is an array', [{ type: 'text', text: ['x'] }]],
    ['a part that is null', [null]],
  ];
  for (const [what, content] of nonStringContents) {
    it(`skips a user entry whose content is ${what}, keeping the rest of its session`, async () => {
      const root = await freshRoot('content');
      await writeFile(
        join(root, 's.jsonl'),
        jsonl(header('s'), user('u1', '2026-01-03T00:00:00.000Z', content), user('u2', '2026-01-02T00:00:00.000Z', 'valid entry')),
      );

      const prompts = await collectPrompts({ root, grouped: false });

      assert.deepEqual(texts(prompts), ['valid entry']);
      assertStringFields(prompts);
    });
  }
});

const FIXED_TIME = new Date('2026-01-10T00:00:00.000Z');
// Lets a later write get a later status-change time on file systems with coarse timestamps.
const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

/** `text` with the line holding `secret` blanked to spaces of the same byte length. */
const blank = (text: string, secret: string) =>
  text
    .split('\n')
    .map((l) => (l.includes(secret) ? ' '.repeat(Buffer.byteLength(l)) : l))
    .join('\n');

describe('collectPrompts cache validation', () => {
  it('drops a prompt blanked in place when size and modification time are unchanged', async () => {
    const root = await freshRoot('same-size');
    const file = join(root, 's.jsonl');
    const original = jsonl(
      header('s'),
      user('u1', '2026-01-01T00:00:00.000Z', 'kept one'),
      user('u2', '2026-01-02T00:00:00.000Z', 'secret two'),
      user('u3', '2026-01-03T00:00:00.000Z', 'kept three'),
    );
    await writeFile(file, original);
    await utimes(file, FIXED_TIME, FIXED_TIME);
    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['kept three', 'secret two', 'kept one']);
    const before = await stat(file);
    await tick();

    await writeFile(file, blank(original, 'secret two'));
    await utimes(file, FIXED_TIME, FIXED_TIME);
    const after = await stat(file);
    assert.equal(after.size, before.size, 'precondition: same size');
    assert.equal(after.mtimeMs, before.mtimeMs, 'precondition: same modification time');
    assert.equal(after.ino, before.ino, 'precondition: same inode');

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['kept three', 'kept one']);
  });

  it('drops a prompt blanked in the middle of a file that was also appended to', async () => {
    const root = await freshRoot('middle');
    const file = join(root, 's.jsonl');
    const padding = (from: number) => Array.from({ length: 3 }, (_, i) => assistant(`a${from + i}`, 'x'.repeat(2000)));
    const original = jsonl(
      header('s'),
      ...padding(0),
      user('u1', '2026-01-01T00:00:00.000Z', 'secret middle'),
      ...padding(3),
      user('u2', '2026-01-02T00:00:00.000Z', 'kept tail'),
    );
    await writeFile(file, original);
    await utimes(file, FIXED_TIME, FIXED_TIME);
    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['kept tail', 'secret middle']);
    await tick();

    await writeFile(file, blank(original, 'secret middle'));
    await appendFile(file, line(user('u3', '2026-01-03T00:00:00.000Z', 'appended')));
    const later = new Date(FIXED_TIME.getTime() + 60_000);
    await utimes(file, later, later);

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['appended', 'kept tail']);
  });

  it('keeps the cached prompts of a file that was only appended to, and adds the new one', async () => {
    const root = await freshRoot('append');
    const file = join(root, 's.jsonl');
    await writeFile(file, jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'first'), assistant('a1', 'y'.repeat(4000))));
    await utimes(file, FIXED_TIME, FIXED_TIME);
    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['first']);
    await tick();

    await appendFile(file, line(user('u2', '2026-01-02T00:00:00.000Z', 'second')));
    // The append leaves the modification time where it was, as a restored timestamp would.
    await utimes(file, FIXED_TIME, FIXED_TIME);

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['second', 'first']);
  });
});
