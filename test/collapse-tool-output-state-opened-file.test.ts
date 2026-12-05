import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as state from '../extensions/collapse-tool-output/state.ts';
import { readStoredStyle, STATE_FILE_NAME } from '../extensions/collapse-tool-output/state.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'collapse-state-opened-')));
after(() => rmSync(root, { recursive: true, force: true }));
let next = 0;
const freshDir = () => {
  const dir = join(root, `agent-${next++}`);
  mkdirSync(dir);
  return dir;
};
const statePath = (dir: string) => join(dir, STATE_FILE_NAME);
const maxBytes = (): number => (state as { MAX_STATE_FILE_BYTES?: number }).MAX_STATE_FILE_BYTES ?? Number.NaN;

const STATE_MODULE = pathToFileURL(join(import.meta.dirname, '..', 'extensions', 'collapse-tool-output', 'state.ts')).href;
const CHILD_TIMEOUT_MS = 5_000;

/** readStoredStyle is synchronous, so a blocked open would stall this process; a child with a deadline observes it. */
function readStoredStyleInChild(agentDir: string): { timedOut: boolean; style: unknown } {
  const script = `import { readStoredStyle } from ${JSON.stringify(STATE_MODULE)};
process.stdout.write(JSON.stringify({ style: readStoredStyle(${JSON.stringify(agentDir)}) ?? null }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: CHILD_TIMEOUT_MS,
    encoding: 'utf8',
    killSignal: 'SIGKILL',
  });
  const timedOut = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  if (timedOut || result.status !== 0) return { timedOut, style: `child failed: ${result.stderr}` };
  return { timedOut, style: (JSON.parse(result.stdout) as { style: unknown }).style };
}

/** Records every path opened through node:fs `openSync`, which state.ts imports by name. */
function recordOpens(t: TestContext): string[] {
  const opened: string[] = [];
  const original = fs.openSync;
  t.mock.method(fs, 'openSync', (path: Parameters<typeof original>[0], ...rest: unknown[]) => {
    opened.push(String(path));
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return opened;
}

describe('collapse-tool-output stored style: no open of a non-regular file', () => {
  it('does not open a state path that is a FIFO', (t) => {
    const dir = freshDir();
    try {
      execFileSync('mkfifo', [statePath(dir)], { stdio: 'ignore' });
    } catch {
      t.skip('this platform cannot create a FIFO (no mkfifo)');
      return;
    }
    const opened = recordOpens(t);
    assert.equal(readStoredStyle(dir), undefined);
    assert.deepEqual(
      opened.filter((p) => p === statePath(dir)),
      [],
      'the FIFO was opened',
    );
  });

  it('does not open a state path that is a directory', (t) => {
    const dir = freshDir();
    mkdirSync(statePath(dir));
    const opened = recordOpens(t);
    assert.equal(readStoredStyle(dir), undefined);
    assert.deepEqual(
      opened.filter((p) => p === statePath(dir)),
      [],
      'the directory was opened',
    );
  });

  it('still opens a regular state file', (t) => {
    const dir = freshDir();
    writeFileSync(statePath(dir), '{ "style": "minimal" }');
    const opened = recordOpens(t);
    assert.equal(readStoredStyle(dir), 'minimal');
    assert.deepEqual(opened, [statePath(dir)], 'the open was not observed, so the other tests in this group prove nothing');
  });
});

describe('collapse-tool-output stored style: opened-file checks', () => {
  it('exports MAX_STATE_FILE_BYTES as 4096', () => {
    assert.equal(maxBytes(), 4096);
  });

  it('still reads a valid regular state file', () => {
    const dir = freshDir();
    writeFileSync(statePath(dir), '{ "style": "minimal" }');
    assert.equal(readStoredStyle(dir), 'minimal');
  });

  it('ignores a state file that is a symbolic link, even to a valid state file', () => {
    const dir = freshDir();
    const target = join(dir, 'elsewhere.json');
    writeFileSync(target, '{ "style": "minimal" }');
    symlinkSync(target, statePath(dir));
    assert.equal(readStoredStyle(dir), undefined);
  });

  it('ignores a state path that is a directory', () => {
    const dir = freshDir();
    mkdirSync(statePath(dir));
    assert.equal(readStoredStyle(dir), undefined);
  });

  it('ignores a state file larger than MAX_STATE_FILE_BYTES', () => {
    const dir = freshDir();
    const content = '{ "style": "minimal" }';
    writeFileSync(statePath(dir), content + ' '.repeat(4097 - content.length));
    assert.equal(readStoredStyle(dir), undefined);
  });

  it('returns promptly with no style when the state path is a FIFO', (t) => {
    const dir = freshDir();
    try {
      execFileSync('mkfifo', [statePath(dir)], { stdio: 'ignore' });
    } catch {
      t.skip('this platform cannot create a FIFO (no mkfifo)');
      return;
    }
    const { timedOut, style } = readStoredStyleInChild(dir);
    assert.equal(timedOut, false, `readStoredStyle blocked on a FIFO for over ${CHILD_TIMEOUT_MS} ms`);
    assert.equal(style, null);
  });
});
