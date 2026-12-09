import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides this package at runtime; tests run without pi installed.
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
// Lets a test fail the open or a read of a chosen session file, and count the bytes read from it.
type Hooks = {
  beforeOpen?: (path: string) => void;
  beforeRead?: (path: string) => void;
  onRead?: (path: string, bytesRead: number) => void;
};
const hooks: Hooks = {};
Object.assign(globalThis, { __fileIsolationHooks: hooks });
const HOOKED_FS = module(`
import * as fs from 'node:fs/promises';
export * from 'node:fs/promises';
export default fs.default;
export async function open(path, ...rest) {
  const hooks = globalThis.__fileIsolationHooks;
  hooks.beforeOpen?.(String(path));
  const handle = await fs.open(path, ...rest);
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    hooks.beforeRead?.(String(path));
    const result = await read(...args);
    hooks.onRead?.(String(path), result.bytesRead);
    return result;
  };
  return handle;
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

const { collectPrompts, MAX_LINE_BYTES } = await import('../extensions/prompt-search/prompts.ts');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'prompt-search-isolation-')));
after(() => {
  // A test may leave a file unreadable; restore access so the directory can be removed.
  try {
    chmodSync(root, 0o700);
  } catch {
    // Already removed.
  }
  rmSync(root, { recursive: true, force: true });
});
let next = 0;
const freshDir = () => {
  const dir = join(root, `sessions-${next++}`);
  mkdirSync(dir);
  return dir;
};

const header = (id: string) => JSON.stringify({ type: 'session', id, cwd: '/project' });
const userLine = (text: string, second: number) =>
  JSON.stringify({
    type: 'message',
    timestamp: `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`,
    message: { role: 'user', content: text },
  });
const session = (id: string, ...texts: string[]) => `${[header(id), ...texts.map((text, i) => userLine(text, i))].join('\n')}\n`;
const texts = (found: { text: string }[]) => found.map((p) => p.text).sort();

function setHooks(t: TestContext, set: Hooks): void {
  Object.assign(hooks, set);
  t.after(() => {
    hooks.beforeOpen = undefined;
    hooks.beforeRead = undefined;
    hooks.onRead = undefined;
  });
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

/** A session directory holding two healthy files and `broken.jsonl`; returns the directory and the broken path. */
function withBrokenSibling(): { dir: string; broken: string } {
  const dir = freshDir();
  writeFileSync(join(dir, 'first.jsonl'), session('first', 'first prompt'));
  writeFileSync(join(dir, 'second.jsonl'), session('second', 'second prompt'));
  const broken = join(dir, 'broken.jsonl');
  writeFileSync(broken, session('broken', 'broken prompt'));
  return { dir, broken };
}

const HEALTHY = ['first prompt', 'second prompt'];

describe('prompt-search scan: a failing session file does not fail the scan', () => {
  it('returns the prompts of the other files when one cannot be opened for lack of permission', async (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root reads files regardless of their mode');
      return;
    }
    const { dir, broken } = withBrokenSibling();
    chmodSync(broken, 0o000);
    t.after(() => chmodSync(broken, 0o600));
    const result = await collectPrompts({ root: dir, grouped: false }).catch((error: unknown) => error);
    assert.ok(Array.isArray(result), `the scan rejected: ${String(result)}`);
    assert.deepEqual(texts(result), HEALTHY);
  });

  it('returns the prompts of the other files when opening one fails with ENXIO', async (t) => {
    const { dir, broken } = withBrokenSibling();
    setHooks(t, {
      beforeOpen: (path) => {
        if (path === broken) throw errno('ENXIO');
      },
    });
    const result = await collectPrompts({ root: dir, grouped: false }).catch((error: unknown) => error);
    assert.ok(Array.isArray(result), `the scan rejected: ${String(result)}`);
    assert.deepEqual(texts(result), HEALTHY);
  });

  it('returns the prompts of the other files when reading one fails with EIO', async (t) => {
    const { dir, broken } = withBrokenSibling();
    setHooks(t, {
      beforeRead: (path) => {
        if (path === broken) throw errno('EIO');
      },
    });
    const result = await collectPrompts({ root: dir, grouped: false }).catch((error: unknown) => error);
    assert.ok(Array.isArray(result), `the scan rejected: ${String(result)}`);
    assert.deepEqual(texts(result), HEALTHY);
  });

  it('still rejects with the abort reason when the scan is aborted', async (t) => {
    const { dir, broken } = withBrokenSibling();
    const controller = new AbortController();
    const reason = new Error('scan aborted by the test');
    setHooks(t, {
      beforeOpen: (path) => {
        if (path === broken) controller.abort(reason);
      },
    });
    await assert.rejects(
      collectPrompts({ root: dir, grouped: false }, undefined, { signal: controller.signal }),
      (error) => error === reason,
    );
  });
});

describe('prompt-search scan: incremental parsing past a skipped line', () => {
  it('reads each prompt appended after an oversized line exactly once, and reads the file at most once per scan', async (t) => {
    const dir = freshDir();
    const path = join(dir, 'growing.jsonl');
    const oversized = userLine(`oversized-marker ${'x'.repeat(MAX_LINE_BYTES)}`, 1);
    writeFileSync(path, `${header('growing')}\n${oversized}`);
    let bytesRead = 0;
    setHooks(t, {
      onRead: (opened, count) => {
        if (opened === path) bytesRead += count;
      },
    });
    const scan = async () => {
      const found = await collectPrompts({ root: dir, grouped: false });
      assert.ok(!found.some((p) => p.text.includes('oversized-marker')), 'the oversized line is not parsed');
      return texts(found);
    };

    assert.deepEqual(await scan(), [], 'the first scan, with the oversized line unterminated');

    appendFileSync(path, `\n${userLine('first appended prompt', 2)}\n`);
    assert.deepEqual(await scan(), ['first appended prompt'], 'the second scan, after the oversized line was terminated');

    appendFileSync(path, `${userLine('second appended prompt', 3)}\n`);
    bytesRead = 0;
    assert.deepEqual(await scan(), ['first appended prompt', 'second appended prompt'], 'the third scan');
    assert.ok(bytesRead > 0, 'no read was observed, so the bound below proves nothing');
    // Verifying that the cached prefix is unchanged reads the skipped line again, but only once.
    const size = statSync(path).size;
    assert.ok(bytesRead <= size, `the third scan read ${bytesRead} bytes of ${size}, reading some twice`);
  });
});
