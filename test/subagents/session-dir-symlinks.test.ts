import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript } from '../../extensions/subagents/transcript.ts';
import { craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';
import { sessionHeaderLine } from './fixtures/existing-file.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer, loadSessionMessages } = await import('../../extensions/subagents/ui/viewer.ts');

const sessions = craftedSessions();
const tempDirs: string[] = [];
after(async () => {
  await sessions.cleanup();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const CWD = '/work/project';
const LOAD_ERROR = 'Could not load the transcript';
const QUESTION = { role: 'user', content: 'the question' };
const SESSION_CONTENT = `${[
  { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' },
  { type: 'message', id: 'e0', parentId: null, timestamp: '2026-01-01T00:00:01Z', message: QUESTION },
]
  .map((entry) => JSON.stringify(entry))
  .join('\n')}\n`;

const session = {
  parseSessionEntries: (content: string) =>
    content
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as unknown),
  buildSessionContext: (entries: never[]) => ({
    messages: (entries as Array<Record<string, unknown>>).filter((entry) => entry.type === 'message').map((entry) => entry.message),
  }),
};

/**
 * Makes one component of `sessionDir` (`<main session dir>/<id>/subagents`) a symlink to a directory beside the
 * main session directory, with `child.jsonl` in the redirected session directory; returns that file's recorded path.
 * The file's real path lies inside the real path of the redirected session directory.
 */
const redirections: Array<[string, (sessionDir: string, root: string) => string]> = [
  [
    'the session id component is a symlink',
    (sessionDir, root) => {
      const elsewhere = join(root, 'elsewhere-id');
      mkdirSync(join(elsewhere, 'subagents'), { recursive: true, mode: 0o700 });
      writeFileSync(join(elsewhere, 'subagents', 'child.jsonl'), SESSION_CONTENT);
      mkdirSync(dirname(dirname(sessionDir)), { recursive: true });
      symlinkSync(elsewhere, dirname(sessionDir), 'dir');
      return join(sessionDir, 'child.jsonl');
    },
  ],
  [
    'the subagents component is a symlink',
    (sessionDir, root) => {
      const elsewhere = join(root, 'elsewhere-subagents');
      mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
      writeFileSync(join(elsewhere, 'child.jsonl'), SESSION_CONTENT);
      mkdirSync(dirname(sessionDir), { recursive: true, mode: 0o700 });
      symlinkSync(elsewhere, sessionDir, 'dir');
      return join(sessionDir, 'child.jsonl');
    },
  ],
];

function tempRoot(): { root: string; sessionDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'session-dir-symlinks-'));
  tempDirs.push(root);
  return { root, sessionDir: join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents') };
}

function viewerOf(file: string, sessionDir: string) {
  const transcript = createTranscript();
  transcript.release();
  const run: RunView = { ...runView({ agentId: 'a1', state: 'completed', endedAt: NOW, sessionFile: file }), transcript };
  const registry = fakeRegistry([run]);
  return createTranscriptViewer({
    registry: { ...registry, get: (agentId: string) => registry.list().find((view) => view.agentId === agentId) },
    agentId: run.agentId,
    tui: { requestRender: () => {}, terminal: { rows: 12 } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    sessionDir,
    done: () => {},
  });
}

async function settledLines(component: { render(width: number): readonly string[] }): Promise<readonly string[]> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const lines = component.render(200);
    if (!lines.some((text) => text.includes('Loading the transcript'))) return lines;
    if (Date.now() > deadline) assert.fail(`the load did not settle: ${lines.join(' | ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('a session directory with a symlinked component below the main session directory', () => {
  for (const [label, redirect] of redirections) {
    it(`is not trusted by the loader: ${label}`, async () => {
      const { root, sessionDir } = tempRoot();
      const file = redirect(sessionDir, root);
      await assert.rejects(loadSessionMessages(file, session, { sessionDir }));
    });

    it(`is not trusted by the viewer: ${label}`, async () => {
      const { root, sessionDir } = tempRoot();
      const component = viewerOf(redirect(sessionDir, root), sessionDir);
      try {
        const lines = await settledLines(component);
        assert.ok(
          lines.some((text) => text.includes(LOAD_ERROR)),
          `a load error is shown: ${lines.join(' | ')}`,
        );
      } finally {
        component.dispose();
      }
    });

    it(`is not trusted for a resume: ${label}`, async () => {
      const h = await sessions.sessionWith(({ root, sessionDir }) => [runRecord('abc123', redirect(sessionDir, root))]);
      const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
      assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
      assert.equal(resumed.isError, true, textOf(resumed));
    });
  }
});

describe('the session file a resumed child receives', () => {
  it('is the real path when the main session directory is reached through a symlink', async () => {
    let recorded = '';
    const h = await sessions.sessionWith(
      ({ cwd, sessionDir }) => {
        mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        recorded = join(sessionDir, 'child.jsonl');
        writeFileSync(recorded, sessionHeaderLine(cwd));
        return [runRecord('abc123', recorded)];
      },
      { linkSessionsDir: true },
    );
    const real = realpathSync(recorded);
    assert.notEqual(real, recorded, 'the recorded path is not the real one');
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [real]);
  });

  // Strict session paths: a file reached through a link, even one leading to another file in the session directory,
  // is another name for that file and cannot be attributed to one run, so the resume is refused.
  it('is never a symlinked file, even one that leads to another file in the session directory', async () => {
    const h = await sessions.sessionWith(({ cwd, sessionDir }) => {
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      const target = join(sessionDir, 'real-child.jsonl');
      writeFileSync(target, sessionHeaderLine(cwd));
      const link = join(sessionDir, 'child.jsonl');
      symlinkSync(target, link);
      return [runRecord('abc123', link)];
    });
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    const text = textOf(resumed);
    assert.equal(resumed.isError, true, text);
    assert.match(text, /cannot resume the session: the session file is reached through a symbolic link/);
    assert.equal(text.includes(h.root), false, 'the reason names no path');
    assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
  });
});
