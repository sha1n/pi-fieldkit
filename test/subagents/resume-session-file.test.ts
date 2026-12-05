import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

const { MAX_TRANSCRIPT_FILE_BYTES } = await import('../../extensions/subagents/ui/viewer.ts');

const sessions = craftedSessions();
after(() => sessions.cleanup());

/** A sparse regular file of `bytes` bytes at `file`. */
function fileOfSize(file: string, bytes: number): string {
  closeSync(openSync(file, 'w'));
  truncateSync(file, bytes);
  return file;
}

/** A restored session whose run `abc123` has the session file `make` creates in the session directory. */
function sessionResuming(make: (file: string) => void) {
  return sessions.sessionWith(({ sessionDir }) => {
    mkdirSync(sessionDir, { recursive: true });
    const file = join(sessionDir, 'child.jsonl');
    make(file);
    return [runRecord('abc123', file)];
  });
}

type Session = Awaited<ReturnType<typeof sessionResuming>>;

async function assertResumesOnFile(h: Session): Promise<void> {
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.notEqual(resumed.isError, true, textOf(resumed));
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
}

async function assertRefusesResume(h: Session): Promise<void> {
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.deepEqual(
    h.spawns.filter((args) => args.includes('--session')),
    [],
    'no child is started with --session',
  );
  assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
  assert.equal(resumed.isError, true, textOf(resumed));
}

describe('resuming a run on its session file', () => {
  it('starts the child with --session for a regular file', async () => {
    await assertResumesOnFile(await sessionResuming((file) => writeFileSync(file, '')));
  });

  it('starts the child with --session for a file of exactly MAX_TRANSCRIPT_FILE_BYTES', async () => {
    await assertResumesOnFile(await sessionResuming((file) => fileOfSize(file, MAX_TRANSCRIPT_FILE_BYTES)));
  });

  it('fails without starting a child for a file one byte over MAX_TRANSCRIPT_FILE_BYTES', async () => {
    await assertRefusesResume(await sessionResuming((file) => fileOfSize(file, MAX_TRANSCRIPT_FILE_BYTES + 1)));
  });

  it('fails without starting a child for a session file that no longer exists', async () => {
    await assertRefusesResume(await sessionResuming(() => {}));
  });

  it('fails without starting a child for a directory named like a session file', async () => {
    await assertRefusesResume(await sessionResuming((file) => mkdirSync(file)));
  });

  it('fails without starting a child for a FIFO, without opening it', async (t: TestContext) => {
    let created = true;
    const h = await sessionResuming((file) => {
      try {
        execFileSync('mkfifo', [file], { stdio: 'ignore' });
      } catch {
        created = false;
      }
    });
    if (!created) {
      t.skip('this platform cannot create a FIFO (no mkfifo)');
      return;
    }
    await assertRefusesResume(h);
  });
});
