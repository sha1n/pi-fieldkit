import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { type CraftedPaths, craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

const { MAX_TRANSCRIPT_FILE_BYTES } = await import('../../extensions/subagents/ui/viewer.ts');
const { MAX_SESSION_HEADER_BYTES } = await import('../../extensions/subagents/session-file.ts');

const sessions = craftedSessions();
after(() => sessions.cleanup());

/** A pi session header, the first record of a session file, as pi writes it. */
function sessionHeader(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ type: 'session', version: 3, id: '0198c0de-0000-7000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', ...fields })}\n`;
}

/** A sparse regular file of `bytes` bytes at `file` that starts with `prefix`. */
function fileOfSize(file: string, bytes: number, prefix = ''): string {
  if (prefix === '') closeSync(openSync(file, 'w'));
  else writeFileSync(file, prefix);
  truncateSync(file, bytes);
  return file;
}

/** A restored session whose run `abc123` has the session file `make` creates in the session directory. */
function sessionResuming(make: (file: string, paths: CraftedPaths) => void) {
  return sessions.sessionWith((paths) => {
    mkdirSync(paths.sessionDir, { recursive: true, mode: 0o700 });
    const file = join(paths.sessionDir, 'child.jsonl');
    make(file, paths);
    return [runRecord('abc123', file)];
  });
}

/** A session file whose header names the parent's working directory. */
const inParentProject = (file: string, { cwd }: CraftedPaths) => writeFileSync(file, sessionHeader({ cwd }));

type Session = Awaited<ReturnType<typeof sessionResuming>>;

async function assertResumesOnFile(h: Session): Promise<void> {
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.notEqual(resumed.isError, true, textOf(resumed));
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
}

/** Asserts the resume is refused without spawning a child; returns the refusal text. */
async function assertRefusesResume(h: Session): Promise<string> {
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.deepEqual(
    h.spawns.filter((args) => args.includes('--session')),
    [],
    'no child is started with --session',
  );
  assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
  assert.equal(resumed.isError, true, textOf(resumed));
  assert.match(textOf(resumed), /cannot resume the session: /);
  return textOf(resumed);
}

describe('resuming a run on its session file', () => {
  it('starts the child with --session for a regular file', async () => {
    await assertResumesOnFile(await sessionResuming(inParentProject));
  });

  it('starts the child with --session for a file of exactly MAX_TRANSCRIPT_FILE_BYTES', async () => {
    await assertResumesOnFile(
      await sessionResuming((file, { cwd }) => fileOfSize(file, MAX_TRANSCRIPT_FILE_BYTES, sessionHeader({ cwd }))),
    );
  });

  it('fails without starting a child for a file one byte over MAX_TRANSCRIPT_FILE_BYTES', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { cwd }) => fileOfSize(file, MAX_TRANSCRIPT_FILE_BYTES + 1, sessionHeader({ cwd }))),
    );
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

describe("binding a resumed child to the parent's project", () => {
  // pi resolves the header cwd lexically and runs the child in that spelling, so only the parent's exact cwd is accepted.
  it('fails without starting a child when the header names the parent project through a symbolic link', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { root, cwd }) => {
        const link = join(root, 'project-link');
        symlinkSync(cwd, link, 'dir');
        writeFileSync(file, sessionHeader({ cwd: link }));
      }),
    );
  });

  it('fails without starting a child when a symbolic link followed by .. leads to the parent project but resolves lexically elsewhere', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { root, cwd }) => {
        mkdirSync(join(cwd, 'sub'));
        const link = join(root, 'into-project-sub');
        symlinkSync(join(cwd, 'sub'), link, 'dir');
        // Its real path is the parent project; lexically it is `root`.
        writeFileSync(file, sessionHeader({ cwd: `${link}/..` }));
      }),
    );
  });

  it('resumes when a symbolic link followed by .. resolves lexically to the parent project although its real path is elsewhere', async () => {
    await assertResumesOnFile(
      await sessionResuming((file, { root }) => {
        mkdirSync(join(root, 'elsewhere', 'deep'), { recursive: true });
        mkdirSync(join(root, 'elsewhere', 'project'));
        const link = join(root, 'into-elsewhere-deep');
        symlinkSync(join(root, 'elsewhere', 'deep'), link, 'dir');
        // Lexically it is `root/project`, the parent's cwd, where pi runs the child; its real path is `root/elsewhere/project`.
        writeFileSync(file, sessionHeader({ cwd: `${link}/../project` }));
      }),
    );
  });

  it('names neither the session file nor an error code when the session file cannot be read', async (t: TestContext) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      t.skip('file modes do not deny reading here');
      return;
    }
    let path = '';
    const h = await sessionResuming((file, paths) => {
      inParentProject(file, paths);
      chmodSync(file, 0o000);
      path = file;
    });
    const text = await assertRefusesResume(h);
    assert.ok(!text.includes(path), `the refusal names the session file: ${text}`);
    assert.ok(!text.includes(h.sessionDir), `the refusal names the session directory: ${text}`);
    assert.doesNotMatch(text, /\bE[A-Z]{2,}\b/, 'the refusal carries an error code');
  });

  it('resumes when the header names the parent project in a non-normalized form', async () => {
    await assertResumesOnFile(
      await sessionResuming((file, { cwd }) => {
        mkdirSync(join(cwd, 'nested'));
        writeFileSync(file, sessionHeader({ cwd: `${cwd}/./nested/../` }));
      }),
    );
  });

  it('fails without starting a child when the header names a different existing project', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { root }) => {
        const other = join(root, 'other-project');
        mkdirSync(other);
        writeFileSync(file, sessionHeader({ cwd: other }));
      }),
    );
  });

  it('fails without starting a child when the header names a directory inside the parent project', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { cwd }) => {
        mkdirSync(join(cwd, 'nested'));
        writeFileSync(file, sessionHeader({ cwd: join(cwd, 'nested') }));
      }),
    );
  });

  it('fails without starting a child when the header names a missing directory', async () => {
    await assertRefusesResume(await sessionResuming((file, { root }) => writeFileSync(file, sessionHeader({ cwd: join(root, 'gone') }))));
  });

  it('fails without starting a child when a symbolic link in the header leads to a different project', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { root }) => {
        const other = join(root, 'other-project');
        mkdirSync(other);
        const link = join(root, 'project-alias');
        symlinkSync(other, link, 'dir');
        writeFileSync(file, sessionHeader({ cwd: link }));
      }),
    );
  });

  it('fails without starting a child for an empty session file', async () => {
    await assertRefusesResume(await sessionResuming((file) => writeFileSync(file, '')));
  });

  it('fails without starting a child for a sparse file with no header', async () => {
    await assertRefusesResume(await sessionResuming((file) => fileOfSize(file, 4096)));
  });

  it('fails without starting a child when the first record is not JSON', async () => {
    await assertRefusesResume(await sessionResuming((file) => writeFileSync(file, '{"type":"session",\n')));
  });

  it('fails without starting a child when a malformed first line hides a header naming a different project', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { root }) => {
        const other = join(root, 'other-project');
        mkdirSync(other);
        writeFileSync(file, `not json\n${sessionHeader({ cwd: other })}`);
      }),
    );
  });

  it('fails without starting a child when the first record is not a session header', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { cwd }) =>
        writeFileSync(file, `${JSON.stringify({ type: 'message', id: 'm1', cwd })}\n${sessionHeader({ cwd })}`),
      ),
    );
  });

  it('fails without starting a child when the header has no cwd', async () => {
    await assertRefusesResume(await sessionResuming((file) => writeFileSync(file, sessionHeader({}))));
  });

  it('fails without starting a child when the header cwd is not a string', async () => {
    await assertRefusesResume(await sessionResuming((file) => writeFileSync(file, sessionHeader({ cwd: 42 }))));
  });

  it('fails without starting a child when the header cwd is empty', async () => {
    await assertRefusesResume(await sessionResuming((file) => writeFileSync(file, sessionHeader({ cwd: '' }))));
  });

  it('resumes when the header line is exactly MAX_SESSION_HEADER_BYTES long', async () => {
    await assertResumesOnFile(await sessionResuming((file, { cwd }) => writeFileSync(file, paddedHeader(cwd, MAX_SESSION_HEADER_BYTES))));
  });

  it('fails without starting a child when a same-project header line is longer than MAX_SESSION_HEADER_BYTES', async () => {
    await assertRefusesResume(
      await sessionResuming((file, { cwd }) => writeFileSync(file, paddedHeader(cwd, MAX_SESSION_HEADER_BYTES + 1))),
    );
  });
});

/** A valid header naming `cwd`, padded to exactly `bytes` bytes before its newline. */
function paddedHeader(cwd: string, bytes: number): string {
  const line = sessionHeader({ cwd, pad: '' }).slice(0, -1);
  const padded = sessionHeader({ cwd, pad: 'x'.repeat(bytes - Buffer.byteLength(line, 'utf8')) });
  assert.equal(Buffer.byteLength(padded, 'utf8'), bytes + 1);
  return padded;
}
