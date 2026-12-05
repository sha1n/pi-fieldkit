import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { MAX_LIVE_MESSAGES, createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');

type Entry = Record<string, any>;
type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];

const CWD = '/work/project';
const TOTAL = MAX_LIVE_MESSAGES + 6;

const message = (text: string, i: number) =>
  i % 2 === 0
    ? { role: 'user', content: text, timestamp: 1_000 + i }
    : { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 1_000 + i };

/** A session file: one message entry per message, each the child of the one before. */
function entriesOf(messages: unknown[], idPrefix = 'm'): Entry[] {
  return messages.map((m, i) => ({ type: 'message', id: `${idPrefix}${i}`, parentId: i === 0 ? null : `${idPrefix}${i - 1}`, message: m }));
}

/** pi's projection in small: the branch ending at the last entry, cut at its latest compaction. */
function fakeSession() {
  const parsed: string[] = [];
  return {
    parsed,
    parseSessionEntries(content: string) {
      parsed.push(content);
      return content
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    buildSessionContext(entries: Entry[]) {
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const path: Entry[] = [];
      for (let entry = entries.at(-1); entry; entry = byId.get(entry.parentId)) path.unshift(entry);
      const compaction = path.findLast((entry) => entry.type === 'compaction');
      let kept = path;
      if (compaction) {
        const first = path.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
        kept = [
          { type: 'message', message: { role: 'compactionSummary', summary: 'S' } },
          ...path.slice(first).filter((e) => e !== compaction),
        ];
      }
      return { messages: kept.filter((entry) => entry.type === 'message').map((entry) => entry.message) };
    },
  };
}

function writeSession(file: string, entries: Entry[]): void {
  const header = { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' };
  writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n'));
}

function liveTranscript(messages: unknown[]): Transcript {
  const transcript = createTranscript();
  for (const m of messages) transcript.apply({ type: 'message_end', message: m });
  return transcript;
}

function viewerOf(transcript: Transcript, file: string, session: ViewerOptions['session']) {
  const run: RunView = { ...runView({ state: 'running', sessionFile: file }), transcript };
  const registry = fakeRegistry([run]);
  return createTranscriptViewer({
    registry: { ...registry, get: (agentId: string) => registry.list().find((view) => view.agentId === agentId) },
    agentId: run.agentId,
    tui: { requestRender: () => {}, terminal: { rows: 10_000 } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: () => {},
  } as ViewerOptions);
}

const drawn = (lines: readonly string[], text: string) => lines.filter((line) => line.trimEnd().endsWith(`: ${text}`)).length;

function assertEachDrawnOnce(lines: readonly string[]) {
  for (let i = 0; i < TOTAL; i++) assert.equal(drawn(lines, `message ${i}`), 1, `message ${i} is drawn once`);
}

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'subagents-viewer-reconcile-')), 'child.jsonl');
}

describe('live viewer history against the session file', () => {
  const current = Array.from({ length: TOTAL }, (_, i) => message(`message ${i}`, i));

  it('shows the messages a compaction summarized', async () => {
    const entries = entriesOf(current);
    const compaction = { type: 'compaction', id: 'c', parentId: 'm3', firstKeptEntryId: 'm2', summary: 'S' };
    entries[4] = { ...entries[4], parentId: 'c' };
    entries.splice(4, 0, compaction);
    const file = tempFile();
    writeSession(file, entries);
    const session = fakeSession();
    const component = viewerOf(liveTranscript(current), file, session);
    component.render(120);
    await waitFor(() => drawn(component.render(120), 'message 0') > 0, 'the oldest message');
    assertEachDrawnOnce(component.render(120));
  });

  it('shows only the dropped messages of the current attempt of a resumed run', async () => {
    const previous = Array.from({ length: 10 }, (_, i) => message(`previous ${i}`, i + 500));
    const file = tempFile();
    writeSession(file, entriesOf([...previous, ...current]));
    const session = fakeSession();
    const component = viewerOf(liveTranscript(current), file, session);
    component.render(120);
    await waitFor(() => drawn(component.render(120), 'message 0') > 0, 'the oldest message');
    const lines = component.render(120);
    assertEachDrawnOnce(lines);
    assert.equal(lines.filter((line) => line.includes('previous')).length, 0);
  });

  it('reads the file again, without a render, when it did not yet hold the dropped messages', async () => {
    const file = tempFile();
    writeSession(file, entriesOf(current.slice(0, 5)));
    const session = fakeSession();
    const component = viewerOf(liveTranscript(current), file, session);
    component.render(120);
    await waitFor(() => session.parsed.length === 1, 'the first read');
    writeSession(file, entriesOf(current));
    await waitFor(() => session.parsed.length === 2, 'a second read');
    await sleep(20);
    assertEachDrawnOnce(component.render(120));
    component.dispose();
  });

  it('stops reading again once the viewer is closed', async () => {
    const file = tempFile();
    writeSession(file, entriesOf(current.slice(0, 5)));
    const session = fakeSession();
    const component = viewerOf(liveTranscript(current), file, session);
    component.render(120);
    await waitFor(() => session.parsed.length === 1, 'the first read');
    component.dispose();
    await sleep(600);
    assert.equal(session.parsed.length, 1);
  });
});
