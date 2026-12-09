import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createRun } from '../../extensions/subagents/run.ts';
import { ensureSessionDir } from '../../extensions/subagents/session-file.ts';
import { craftedSessions, textOf } from './fixtures/crafted-session.ts';
import { asSpawn } from './fixtures/fake-child.ts';

const NOT_PRIVATE = 'the prompt directory is not private';
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX owner and mode bits do not apply on Windows' : false };

const sessions = craftedSessions();
const tempDirs: string[] = [];
after(async () => {
  await sessions.cleanup();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'private-prompt-dir-')));
  tempDirs.push(root);
  return root;
}

/** `<root>/sessions/<storage id>/subagents`, with both components created private. */
function existingSessionDir(root: string): string {
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  chmodSync(dirname(sessionDir), 0o700);
  chmodSync(sessionDir, 0o700);
  return sessionDir;
}

/** Group or other permission bits, alone and together; each alone opens the directory to another user. */
const BROADER_MODES = [0o710, 0o720, 0o740, 0o750, 0o770, 0o701, 0o702, 0o704, 0o705, 0o755, 0o777];
const octal = (mode: number) => `0${mode.toString(8)}`;

describe('an existing session directory that is not private', () => {
  for (const [label, component] of [
    ['subagents', (sessionDir: string) => sessionDir],
    ['storage id', (sessionDir: string) => dirname(sessionDir)],
  ] as const) {
    for (const mode of BROADER_MODES) {
      it(`is refused with a fixed text that names no path: the ${label} component with mode ${octal(mode)}`, posixOnly, async () => {
        const sessionDir = existingSessionDir(tempRoot());
        chmodSync(component(sessionDir), mode);
        await assert.rejects(ensureSessionDir(sessionDir), (error: Error) => {
          assert.equal(error.message, NOT_PRIVATE);
          return true;
        });
      });
    }
  }

  it('is accepted when both components are owned and have mode 0700', posixOnly, async () => {
    await ensureSessionDir(existingSessionDir(tempRoot()));
  });

  it('is created with mode 0700 when absent', posixOnly, async () => {
    const sessionDir = join(tempRoot(), 'sessions', 'custom-name', 'subagents');
    mkdirSync(dirname(dirname(sessionDir)), { recursive: true });
    await ensureSessionDir(sessionDir);
    // Under any umask, mode 0700 can only lose bits.
    for (const dir of [dirname(sessionDir), sessionDir]) {
      assert.equal(statSync(dir).mode & 0o077, 0, `${dir} has no group or other bits`);
    }
  });
});

describe('an existing session directory on Windows', () => {
  it('is accepted without an owner or mode check', {
    skip: process.platform === 'win32' ? false : 'Windows only: POSIX mode bits do not apply there',
  }, async () => {
    const sessionDir = existingSessionDir(tempRoot());
    chmodSync(sessionDir, 0o777);
    await ensureSessionDir(sessionDir);
  });
});

describe('a fresh Agent launch whose existing session directory is not private', () => {
  it('fails without writing a prompt file or spawning a child, naming no path', posixOnly, async () => {
    let sessionDir = '';
    const h = await sessions.sessionWith((paths) => {
      sessionDir = paths.sessionDir;
      mkdirSync(paths.sessionDir, { recursive: true, mode: 0o700 });
      chmodSync(paths.sessionDir, 0o770);
      return [];
    });
    const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
    const text = textOf(started);
    assert.equal(started.isError, true, text);
    assert.match(text, new RegExp(NOT_PRIVATE));
    assert.equal(text.includes(h.root), false, 'the error names no path');
    assert.deepEqual(h.spawns, [], 'no child is spawned');
    assert.deepEqual(readdirSync(sessionDir), [], 'no prompt file is written');
  });
});

describe('a run whose existing prompt directory is not private', () => {
  for (const mode of [0o750, 0o705, 0o777]) {
    it(`fails without writing a prompt file or spawning a child: mode ${octal(mode)}`, posixOnly, async () => {
      const promptDir = join(tempRoot(), 'prompts');
      mkdirSync(promptDir, { mode: 0o700 });
      chmodSync(promptDir, mode);
      let spawns = 0;
      const run = createRun({
        agentId: 'abc123',
        type: 'general-purpose',
        description: 'd',
        prompt: 'p',
        systemPrompt: 'secret prompt\n',
        systemPromptDir: promptDir,
        buildLaunch: () => ({ command: process.execPath, args: [] }),
        spawn: asSpawn(() => {
          spawns++;
          throw new Error('no child may be spawned');
        }),
      });
      run.start();
      assert.equal(await run.whenTerminal(), 'failed');
      assert.equal(run.reason, NOT_PRIVATE);
      await run.whenClosed();
      assert.equal(spawns, 0);
      assert.deepEqual(readdirSync(promptDir), []);
    });
  }
});
