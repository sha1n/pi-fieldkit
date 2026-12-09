import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript } from '../../extensions/subagents/transcript.ts';
import { waitFor } from '../helpers/wait.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer, loadSessionMessages } = await import('../../extensions/subagents/ui/viewer.ts');

type Entry = Record<string, unknown>;

const INVALID_TREE = 'the session file holds an invalid entry tree';
const CWD = '/work/project';
// An id carrying terminal controls and a marker, so a notice that echoes file content is detectable.
const HOSTILE_ID = '\u001b[2J\u001b]0;pwned\u0007MARKER-ID';

const userMessage = (text: string) => ({ role: 'user', content: text });
const entry = (id: unknown, parentId: unknown, text = `message ${String(id)}`): Entry => {
  const value: Entry = { type: 'message', parentId, timestamp: '2026-01-01T00:00:01Z', message: userMessage(text) };
  if (id !== undefined) value.id = id;
  return value;
};

function sessionFile(entries: readonly Entry[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-session-branch-')), 'child.jsonl');
  const header = { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' };
  writeFileSync(file, `${[header, ...entries].map((value) => JSON.stringify(value)).join('\n')}\n`);
  return file;
}

/**
 * pi's session reader with its projection's branch walk (`buildSessionPath` in pi 1.8.0: index by `id`, start at the
 * last entry, follow truthy `parentId`s), except that a walk longer than the entries throws instead of running forever
 * as pi's does. Records every projection.
 */
function piLikeSession() {
  let projections = 0;
  return {
    get projections() {
      return projections;
    },
    parseSessionEntries(content: string) {
      return content
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as unknown);
    },
    buildSessionContext(entries: never[]) {
      projections++;
      const list = entries as Entry[];
      const byId = new Map(list.map((value) => [value.id, value]));
      const path: Entry[] = [];
      for (let current = list.at(-1); current; current = current.parentId ? byId.get(current.parentId) : undefined) {
        if (path.length > list.length) throw new Error('pi projection would not terminate');
        path.unshift(current);
      }
      return { messages: path.filter((value) => value.type === 'message').map((value) => value.message) };
    },
  };
}

/** Graphs whose active branch pi's projection cannot walk safely, or that the viewer must not show as a branch. */
const INVALID_GRAPHS: Record<string, Entry[]> = {
  'an entry that is its own parent': [entry('e0', null), entry('e1', 'e1')],
  'a two-entry loop': [entry('a', 'b'), entry('b', 'a')],
  'a three-entry loop below the leaf': [entry('a', 'c'), entry('b', 'a'), entry('c', 'b'), entry('leaf', 'c')],
  'a loop of numeric ids': [entry('e0', null), entry(7, 7)],
  'a leaf without an id above a loop': [entry('a', 'b'), entry('b', 'a'), entry(undefined, 'b')],
  'an entry whose id is not a string': [entry('e0', null), entry(42, 'e0')],
  'a dangling parent': [entry('e0', null), entry('e1', 'gone')],
  'a hostile id in a loop': [entry(HOSTILE_ID, HOSTILE_ID)],
};

describe('loadSessionMessages refuses a session file whose active branch is not a valid entry tree', () => {
  for (const [name, entries] of Object.entries(INVALID_GRAPHS)) {
    for (const uncompacted of [false, true]) {
      it(`rejects ${name}${uncompacted ? ' when un-compacted' : ''} without projecting it`, async () => {
        const session = piLikeSession();
        await assert.rejects(loadSessionMessages(sessionFile(entries), session, { uncompacted }), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, INVALID_TREE);
          return true;
        });
        assert.equal(session.projections, 0, "pi's projection was not called");
      });
    }
  }

  it('still projects a valid tree, from its root to its last entry', async () => {
    const session = piLikeSession();
    const entries = [entry('r', null, 'root'), entry('a', 'r', 'side'), entry('b', 'r', 'main')];
    assert.deepEqual(await loadSessionMessages(sessionFile(entries), session), [userMessage('root'), userMessage('main')]);
    assert.equal(session.projections, 1);
  });

  it('projects only the validated branch, so entries off the branch cannot reach the projection', async () => {
    let projected: Entry[] = [];
    const session = piLikeSession();
    const recording = {
      parseSessionEntries: session.parseSessionEntries,
      buildSessionContext(entries: never[]) {
        projected = entries as Entry[];
        return session.buildSessionContext(entries);
      },
    };
    // The loop is off the active branch, which ends at e1.
    const entries = [entry('x', 'x'), entry(9, 9), entry('e0', null), entry('e1', 'e0')];
    assert.deepEqual(await loadSessionMessages(sessionFile(entries), recording), [userMessage('message e0'), userMessage('message e1')]);
    assert.deepEqual(
      projected.map((value) => value.id),
      ['e0', 'e1'],
    );
  });
});

function releasedRun(file: string): RunView {
  const transcript = createTranscript();
  transcript.apply({ type: 'message_end', message: userMessage('in memory question') });
  transcript.release();
  return { ...runView({ agentId: 'a1', state: 'completed', endedAt: NOW, sessionFile: file }), transcript };
}

function viewer(run: RunView, session: Parameters<typeof createTranscriptViewer>[0]['session']) {
  const registry = fakeRegistry([run]);
  return createTranscriptViewer({
    registry: { ...registry, get: (agentId: string) => registry.list().find((r) => r.agentId === agentId) },
    agentId: run.agentId,
    tui: { requestRender: () => {}, terminal: { rows: 12 } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: () => {},
  });
}

const visible = (frame: readonly string[], text: string) => frame.some((line) => line.includes(text));

describe('transcript viewer with a released run whose session file is not a valid entry tree', () => {
  for (const [name, entries] of Object.entries(INVALID_GRAPHS)) {
    it(`shows that the transcript cannot be shown for ${name}, without projecting it`, async () => {
      const session = piLikeSession();
      const component = viewer(releasedRun(sessionFile(entries)), session);
      component.render(80);
      const notice = `Could not load the transcript: ${INVALID_TREE}`;
      await waitFor(() => visible(component.render(80), notice), 'the notice', { timeoutMs: 2000 });
      const frame = component.render(80).join('\n');
      assert.equal(session.projections, 0, "pi's projection was not called");
      assert.ok(!frame.includes('MARKER-ID'), 'the notice names no id from the file');
      assert.ok(!frame.includes('\u001b'), 'the frame carries no terminal control');
      assert.ok(!frame.includes('would not terminate'), 'the notice is not an error of the projection');
    });
  }

  it('shows the messages of a valid tree as before', async () => {
    const session = piLikeSession();
    const component = viewer(releasedRun(sessionFile([entry('e0', null, 'first'), entry('e1', 'e0', 'second')])), session);
    component.render(80);
    await waitFor(() => visible(component.render(80), 'user: second'), 'the transcript', { timeoutMs: 2000 });
    assert.ok(visible(component.render(80), 'user: first'));
  });
});
