import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

interface Layout {
  sessionDir: string;
  /** A regular session file outside the session directory. */
  outsideFile: string;
  outsideDir: string;
}

/** Lays out a session directory and, beside it, a directory holding a regular session file. */
function layout(sessionDir: string, root: string): Layout {
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const outsideDir = join(root, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'child.jsonl');
  writeFileSync(outsideFile, SESSION_CONTENT);
  return { sessionDir, outsideFile, outsideDir };
}

/** Each way a lexically contained session file can lead outside the session directory, as the path it gives. */
const escapes: Array<[string, (l: Layout) => string]> = [
  [
    'a symlinked file below the session directory that points outside it',
    (l) => {
      const link = join(l.sessionDir, 'child.jsonl');
      symlinkSync(l.outsideFile, link);
      return link;
    },
  ],
  [
    'a file below a symlinked directory in the session directory that points outside it',
    (l) => {
      symlinkSync(l.outsideDir, join(l.sessionDir, 'nested'), 'dir');
      return join(l.sessionDir, 'nested', 'child.jsonl');
    },
  ],
];

function tempLayout(): Layout {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-file-symlinks-')));
  tempDirs.push(root);
  return layout(join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents'), root);
}

function releasedRun(file: string): RunView {
  const transcript = createTranscript();
  transcript.release();
  return { ...runView({ agentId: 'a1', state: 'completed', endedAt: NOW, sessionFile: file }), transcript };
}

function viewerOf(run: RunView, sessionDir: string) {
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

/** The viewer's lines once the session file load settled, when it no longer says it is loading. */
async function settledLines(component: { render(width: number): readonly string[] }): Promise<readonly string[]> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const lines = component.render(200);
    if (!lines.some((text) => text.includes('Loading the transcript'))) return lines;
    if (Date.now() > deadline) assert.fail(`the load did not settle: ${lines.join(' | ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const loadIn = (sessionDir: string, file: string) => loadSessionMessages(file, session, { sessionDir });

describe('loading a session file for the transcript, given the session directory', () => {
  it('loads a regular file below the session directory', async () => {
    const l = tempLayout();
    const file = join(l.sessionDir, 'child.jsonl');
    writeFileSync(file, SESSION_CONTENT);
    assert.deepEqual(await loadIn(l.sessionDir, file), [QUESTION]);
  });

  it('loads a file below a session directory whose main session directory is reached through a symlink', async () => {
    const l = tempLayout();
    writeFileSync(join(l.sessionDir, 'child.jsonl'), SESSION_CONTENT);
    const linkedSessions = join(l.outsideDir, 'linked-sessions');
    symlinkSync(join(l.sessionDir, '..', '..'), linkedSessions, 'dir');
    const sessionDir = join(linkedSessions, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
    assert.deepEqual(await loadIn(sessionDir, join(sessionDir, 'child.jsonl')), [QUESTION]);
  });

  for (const [label, escapeRoute] of escapes) {
    it(`refuses ${label}`, async () => {
      const l = tempLayout();
      await assert.rejects(loadIn(l.sessionDir, escapeRoute(l)));
    });
  }
});

describe('the transcript viewer, given the session directory', () => {
  for (const [label, escapeRoute] of escapes) {
    it(`shows a load error for ${label}`, async () => {
      const l = tempLayout();
      const component = viewerOf(releasedRun(escapeRoute(l)), l.sessionDir);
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
  }
});

describe('resuming a run whose session file leads outside the session directory', () => {
  it('resumes on a regular file below the session directory', async () => {
    const h = await sessions.sessionWith(({ root, cwd, sessionDir }) => {
      layout(sessionDir, root);
      const file = join(sessionDir, 'child.jsonl');
      writeFileSync(file, sessionHeaderLine(cwd));
      return [runRecord('abc123', file)];
    });
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.deepEqual(flagValues(h.spawns[0] ?? [], '--session'), [join(h.sessionDir, 'child.jsonl')]);
  });

  for (const [label, escapeRoute] of escapes) {
    it(`fails without starting a child: ${label}`, async () => {
      const h = await sessions.sessionWith(({ root, sessionDir }) => [runRecord('abc123', escapeRoute(layout(sessionDir, root)))]);
      const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
      assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
      assert.equal(resumed.isError, true, textOf(resumed));
    });
  }
});
