import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides this package at runtime; tests run without pi installed.
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
// Lets a test act on a session file's path just before prompts.ts opens it, standing in for a change made between
// the stat that selected the file and the open.
type OpenHook = (path: string) => void;
const hooks: { beforeOpen?: OpenHook } = {};
Object.assign(globalThis, { __openedFileHooks: hooks });
const HOOKED_FS = module(`
import * as fs from 'node:fs/promises';
export * from 'node:fs/promises';
export default fs.default;
export async function open(path, ...rest) {
  globalThis.__openedFileHooks.beforeOpen?.(String(path));
  return fs.open(path, ...rest);
}
`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/extensions/prompt-search/prompts.ts')) {
      return { url: HOOKED_FS, shortCircuit: true };
    }
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const prompts = await import('../extensions/prompt-search/prompts.ts');
const { collectPrompts } = prompts;
const maxLineBytes = (): number => (prompts as { MAX_LINE_BYTES?: number }).MAX_LINE_BYTES ?? Number.NaN;

const root = realpathSync(mkdtempSync(join(tmpdir(), 'prompt-search-opened-')));
after(() => rmSync(root, { recursive: true, force: true }));
let next = 0;
const freshDir = () => {
  const dir = join(root, `sessions-${next++}`);
  mkdirSync(dir);
  return dir;
};

const MIB = 1024 * 1024;
const PROMPT_MS = 2_000;
const TIMED_OUT = Symbol('timed out');

const header = (id: string) => JSON.stringify({ type: 'session', id, cwd: '/project' });
const userLine = (text: string, second: number) =>
  JSON.stringify({
    type: 'message',
    timestamp: `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`,
    message: { role: 'user', content: text },
  });
const session = (id: string, ...texts: string[]) => `${[header(id), ...texts.map((text, i) => userLine(text, i))].join('\n')}\n`;
const texts = (found: { text: string }[]) => found.map((p) => p.text).sort();

function onOpen(t: TestContext, hook: OpenHook): void {
  hooks.beforeOpen = hook;
  t.after(() => {
    hooks.beforeOpen = undefined;
  });
}

async function withinDeadline<T>(call: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), PROMPT_MS);
  });
  try {
    return await Promise.race([call, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

describe('prompt-search session files: opened-file checks', () => {
  it('exports MAX_LINE_BYTES as 1 MiB', () => {
    assert.equal(maxLineBytes(), MIB);
  });

  it('reads no prompts from a session file replaced by another file after it was selected, without failing the scan', async (t) => {
    const dir = freshDir();
    const path = join(dir, 'swapped.jsonl');
    writeFileSync(path, session('selected', 'selected prompt'));
    writeFileSync(join(dir, 'kept.jsonl'), session('kept', 'kept prompt'));
    const replacement = join(root, `replacement-${next++}`);
    // The same length as the selected file, so the bytes its stat size covers hold the replacement's whole prompt line.
    writeFileSync(replacement, session('replaced', 'replaced prompt'));
    onOpen(t, (opened) => {
      if (opened === path) renameSync(replacement, path);
    });
    const found = await collectPrompts({ root: dir, grouped: false });
    assert.deepEqual(texts(found), ['kept prompt'], 'the replaced file, whose inode differs from the selecting stat, yields nothing');
  });

  it('does not follow a session path replaced by a symbolic link, even to the selected file', async (t) => {
    const dir = freshDir();
    const path = join(dir, 'linked.jsonl');
    writeFileSync(path, session('linked', 'linked prompt'));
    writeFileSync(join(dir, 'kept.jsonl'), session('kept', 'kept prompt'));
    const moved = join(root, `moved-${next++}`);
    onOpen(t, (opened) => {
      if (opened !== path) return;
      // The link reaches the same inode the stat saw, so only refusing to follow it keeps the file unread.
      renameSync(path, moved);
      symlinkSync(moved, path);
    });
    const found = await collectPrompts({ root: dir, grouped: false });
    assert.deepEqual(texts(found), ['kept prompt']);
  });

  it('does not block on a session path replaced by a FIFO, and reads no prompts from it', async (t) => {
    const dir = freshDir();
    const path = join(dir, 'fifo.jsonl');
    writeFileSync(path, session('fifo', 'fifo prompt'));
    writeFileSync(join(dir, 'kept.jsonl'), session('kept', 'kept prompt'));
    try {
      execFileSync('mkfifo', [join(root, 'probe-fifo')], { stdio: 'ignore' });
    } catch {
      t.skip('this platform cannot create a FIFO (no mkfifo)');
      return;
    }
    onOpen(t, (opened) => {
      if (opened !== path) return;
      rmSync(path);
      execFileSync('mkfifo', [path], { stdio: 'ignore' });
    });
    t.after(() => {
      // Releases a reader still blocked opening the FIFO so the test process can exit.
      try {
        closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // No reader is waiting.
      }
    });
    const result = await withinDeadline(collectPrompts({ root: dir, grouped: false }).catch((error: unknown) => error));
    assert.notEqual(result, TIMED_OUT, `the scan blocked on a FIFO for over ${PROMPT_MS} ms`);
    assert.ok(Array.isArray(result), `the scan rejected: ${String(result)}`);
    assert.deepEqual(texts(result), ['kept prompt']);
  });

  it('skips a line longer than MAX_LINE_BYTES and still reads the prompts on both sides of it', async () => {
    const dir = freshDir();
    const oversized = `oversized-marker ${'x'.repeat(MIB)}`;
    const content = `${[header('long'), userLine('before the long line', 1), userLine(oversized, 2), userLine('after the long line', 3)].join('\n')}\n`;
    writeFileSync(join(dir, 'long.jsonl'), content);
    const found = await collectPrompts({ root: dir, grouped: false });
    // Compared shortened, so a failure does not print the megabyte-long line.
    assert.deepEqual(
      texts(found).map((text) => text.slice(0, 40)),
      ['after the long line', 'before the long line'],
    );
    assert.ok(!found.some((p) => p.text.includes('oversized-marker')), 'the oversized line is not parsed');
  });
});
