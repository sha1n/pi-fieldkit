import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript, MAX_LIVE_MESSAGES } from '../../extensions/subagents/transcript.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, VIEWER_KEYS, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer, loadSessionMessages, MAX_SESSION_LINE_CHARS } = await import('../../extensions/subagents/ui/viewer.ts');

type Entry = Record<string, any>;

const CWD = '/work/project';
const userMessage = (text: string) => ({ role: 'user', content: text });
const HUGE = 'x'.repeat(MAX_SESSION_LINE_CHARS);

/** A session file of pi's tree entries; each message is linked to the one before it. */
function sessionFile(messages: unknown[], { ids = true } = {}): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-session-load-')), 'child.jsonl');
  const header = { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' };
  const entries = messages.map((message, i) =>
    ids
      ? { type: 'message', id: `e${i}`, parentId: i === 0 ? null : `e${i - 1}`, timestamp: '2026-01-01T00:00:01Z', message }
      : { type: 'message', timestamp: '2026-01-01T00:00:01Z', message },
  );
  writeFileSync(file, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  return file;
}

/**
 * A session reader that parses JSONL and projects the branch ending at the last entry, following
 * parent links as pi does when entries have ids; it records every parse and projection.
 */
function treeSession(onParse: () => void = () => {}) {
  const parsed: string[] = [];
  let projections = 0;
  return {
    parsed,
    get projections() {
      return projections;
    },
    parseSessionEntries(content: string) {
      parsed.push(content);
      onParse();
      return content
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as unknown);
    },
    buildSessionContext(entries: never[]) {
      projections++;
      const list = entries as Entry[];
      let branch = list;
      if (list.every((entry) => typeof entry.id === 'string')) {
        const byId = new Map(list.map((entry) => [entry.id, entry]));
        branch = [];
        for (let entry = list.at(-1); entry; entry = byId.get(entry.parentId)) branch.unshift(entry);
      }
      return { messages: branch.filter((entry) => entry.type === 'message').map((entry) => entry.message) };
    },
  };
}

function releasedRun(file: string, agentId = 'a1'): RunView {
  const transcript = createTranscript();
  transcript.apply({ type: 'message_end', message: userMessage('in memory question') });
  transcript.release();
  return { ...runView({ agentId, state: 'completed', endedAt: NOW, sessionFile: file }), transcript };
}

function viewer(runs: RunView[], session: Parameters<typeof createTranscriptViewer>[0]['session']) {
  const registry = fakeRegistry(runs);
  return createTranscriptViewer({
    registry: { ...registry, get: (agentId: string) => registry.list().find((run) => run.agentId === agentId) },
    agentId: runs[0]!.agentId,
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

async function until(condition: () => boolean, message: string, attempts = 1000) {
  for (let i = 0; i < attempts; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(message);
}

const visible = (frame: readonly string[], text: string) => frame.some((line) => line.includes(text));

describe('loadSessionMessages bounds the size of a single parse (issue #21)', () => {
  it('does not parse a line longer than MAX_SESSION_LINE_CHARS, and keeps the entries after it on the branch', async () => {
    const messages = [userMessage('before'), userMessage(HUGE), userMessage('after')];
    const session = treeSession();
    let oversized = 0;
    const loaded = await loadSessionMessages(sessionFile(messages), session, { onOversizedEntry: () => oversized++ });
    assert.ok(
      session.parsed.every((text) => text.length <= MAX_SESSION_LINE_CHARS),
      'no parse was given the oversized line',
    );
    assert.equal(oversized, 1);
    assert.deepEqual(loaded, [userMessage('before'), userMessage('after')]);
  });

  it('leaves out an oversized line of a session without entry ids', async () => {
    const messages = [userMessage('before'), userMessage(HUGE), userMessage('after')];
    const session = treeSession();
    let oversized = 0;
    const loaded = await loadSessionMessages(sessionFile(messages, { ids: false }), session, { onOversizedEntry: () => oversized++ });
    assert.equal(oversized, 1);
    assert.deepEqual(loaded, [userMessage('before'), userMessage('after')]);
  });

  it('stops parsing when aborted between chunks, without projecting', async () => {
    const file = sessionFile(Array.from({ length: 20_000 }, (_, i) => userMessage(`message ${i}`)));
    const controller = new AbortController();
    const session = treeSession(() => controller.abort());
    await assert.rejects(loadSessionMessages(file, session, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(session.parsed.length, 1);
    assert.equal(session.projections, 0);
  });
});

function rawSessionFile(lines: readonly string[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-session-load-')), 'child.jsonl');
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

const messageEntry = (id: string, parentId: string | null, message: unknown) =>
  JSON.stringify({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:01Z', message });

describe('loadSessionMessages with oversized lines and cancellation', () => {
  it('stops at an abort during consecutive oversized lines, without projecting', async () => {
    const file = sessionFile([userMessage('before'), userMessage(HUGE), userMessage(HUGE), userMessage('after')]);
    const controller = new AbortController();
    const session = treeSession();
    let oversized = 0;
    const load = loadSessionMessages(file, session, {
      signal: controller.signal,
      onOversizedEntry: () => {
        oversized++;
        controller.abort();
      },
    });
    await assert.rejects(load, { name: 'AbortError' });
    assert.equal(oversized, 1, 'the second oversized line was not scanned');
    assert.equal(session.projections, 0);
  });

  it('does not project after an abort at a final oversized line', async () => {
    const controller = new AbortController();
    const session = treeSession();
    const load = loadSessionMessages(sessionFile([userMessage('before'), userMessage(HUGE)]), session, {
      signal: controller.signal,
      onOversizedEntry: () => controller.abort(),
    });
    await assert.rejects(load, { name: 'AbortError' });
    assert.equal(session.projections, 0);
  });

  it('skips an oversized line whose id is not valid JSON, as pi skips malformed lines', async () => {
    const bad = `{"type":"message","id":"bad\\q","parentId":"e0","message":${JSON.stringify(userMessage(HUGE))}}`;
    assert.ok(bad.includes('"id":"bad\\q"'));
    const file = rawSessionFile([messageEntry('e0', null, userMessage('before')), bad, messageEntry('e2', 'e0', userMessage('after'))]);
    let oversized = 0;
    const loaded = await loadSessionMessages(file, treeSession(), { onOversizedEntry: () => oversized++ });
    assert.equal(oversized, 1);
    assert.deepEqual(loaded, [userMessage('before'), userMessage('after')]);
  });
});

describe('transcript viewer with oversized or cancelled session loads (issue #21)', () => {
  it('shows a notice when the dropped head of a live run cannot be recovered because its anchor is oversized', async () => {
    const total = MAX_LIVE_MESSAGES + 30;
    const messages = Array.from({ length: total }, (_, i) => userMessage(`message ${i}`));
    const transcript = createTranscript();
    for (const message of messages) transcript.apply({ type: 'message_end', message });
    assert.ok(transcript.omittedMessages > 0);
    // The file holds the attempt's first message too long to parse, so it cannot anchor the dropped head.
    const file = sessionFile([userMessage(HUGE), ...messages.slice(1)]);
    const run = { ...runView({ agentId: 'a1', state: 'running', sessionFile: file }), transcript };
    const component = viewer([run], treeSession());
    component.render(80);
    const notice = 'Earlier messages could not be loaded from the session file';
    await until(() => component.render(80).some((line) => line.includes(notice)), 'the notice is shown', 5000);
    assert.ok(visible(component.render(80), `user: message ${total - 1}`));
  });

  it('shows the other messages of a released run and a notice for an oversized entry', async () => {
    const file = sessionFile([userMessage('before'), userMessage(HUGE), userMessage('after')]);
    const component = viewer([releasedRun(file)], treeSession());
    component.render(80);
    await until(() => visible(component.render(80), 'user: after'), 'the released run is loaded');
    const frame = component.render(80);
    assert.ok(visible(frame, 'user: before'));
    assert.ok(visible(frame, '1 session entry over 8 MiB not shown.'));
    assert.ok(!visible(frame, 'xxxx'));
  });

  it('stops a load when the viewer moves to another agent while the file is parsed', async () => {
    const file = sessionFile(Array.from({ length: 20_000 }, (_, i) => userMessage(`message ${i}`)));
    const other = sessionFile([userMessage('other question')]);
    let component: ReturnType<typeof viewer> | undefined;
    const session = treeSession(() => {
      if (session.parsed.length === 1) component!.handleInput(VIEWER_KEYS.right);
    });
    component = viewer([releasedRun(file, 'a1'), releasedRun(other, 'a2')], session);
    component.render(80);
    await until(() => session.parsed.length > 0, 'the load started');
    await until(() => visible(component!.render(80), 'user: other question'), 'the other run is shown');
    const parsedFirst = session.parsed.filter((text) => text.includes('message 0"')).length;
    assert.equal(parsedFirst, 1, 'the first run was parsed once');
    assert.ok(!session.parsed.some((text) => text.includes('message 19999"')), 'the first load stopped before its last chunk');
    assert.equal(session.projections, 1, 'only the other run was projected');
    component.handleInput(VIEWER_KEYS.left);
    await until(() => visible(component!.render(80), 'user: message 19999'), 'the first run loads again on return');
  });
});
