import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { createRun, type Run } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

after(() => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs a child to completion whose `get_state` reports the session file `reported(sessionDir)`; the run is
 * told that child sessions live in `sessionDir`, or in no directory with `withoutSessionDir`.
 */
async function completedRun(reported: (sessionDir: string) => unknown, { withoutSessionDir = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reported-session-file-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  const launches: Array<string | undefined> = [];
  const run: Run = createRun({
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'reports a session file',
    prompt: 'p',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: sessionDir,
    sessionDir: withoutSessionDir ? undefined : sessionDir,
    buildLaunch: (input) => {
      launches.push(input.resumeSessionFile);
      return {
        command: process.execPath,
        args: [STUB],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_SCENARIO: 'normal', STUB_OPTIONS: JSON.stringify({ sessionFile: reported(sessionDir) }) },
      };
    },
    spawn: asSpawn((command: string, args: readonly string[], options: Record<string, unknown>) => {
      const proc = nodeSpawn(command, args, options);
      spawned.push(proc);
      return proc;
    }),
    requestTimeoutMs: 2_000,
    abortGraceMs: 1_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
  });
  run.start();
  assert.equal(await run.whenTerminal(), 'completed');
  await run.whenClosed();
  return { run, sessionDir, launches };
}

describe('the session file a subagent reports', () => {
  it("is kept when it lies in the session's subagent directory", async () => {
    const { run, sessionDir } = await completedRun((dir) => join(dir, 'child.jsonl'));
    assert.equal(run.sessionFile, join(sessionDir, 'child.jsonl'));
  });

  it('is the file a later resume continues', async () => {
    const { run, sessionDir, launches } = await completedRun((dir) => existingFile(join(dir, 'child.jsonl')));
    await run.sendMessage('more');
    assert.equal(await run.whenTerminal(), 'completed');
    assert.deepEqual(launches, [undefined, join(sessionDir, 'child.jsonl')]);
    await run.whenClosed();
  });

  const outside: Array<[string, (sessionDir: string) => unknown]> = [
    ['/etc/passwd', () => '/etc/passwd'],
    ['/dev/zero', () => '/dev/zero'],
    ['a path that leaves the session directory through ..', (dir) => `${dir}${sep}..${sep}..${sep}other.jsonl`],
    ["a file in a sibling directory whose name starts with the session directory's", (dir) => join(`${dir}-other`, 'child.jsonl')],
    ['a relative path', () => 'child.jsonl'],
    ['a file that is not .jsonl', (dir) => join(dir, 'child.txt')],
    ['an empty path', () => ''],
  ];

  for (const [label, reported] of outside) {
    it(`is ignored, and the run cannot be resumed: ${label}`, async () => {
      const { run, launches } = await completedRun(reported);
      assert.equal(run.sessionFile, undefined);
      await assert.rejects(run.sendMessage('more'));
      assert.deepEqual(launches, [undefined], 'no child was launched for the resume');
      await run.whenClosed();
    });
  }

  it('is ignored when the main session has no session file', async () => {
    const { run } = await completedRun((dir) => join(dir, 'child.jsonl'), { withoutSessionDir: true });
    assert.equal(run.sessionFile, undefined);
  });
});
