import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import {
  MAX_LIVE_MESSAGES,
  MAX_LIVE_TRANSCRIPT_BYTES,
  MAX_PAYLOAD_BYTES,
  createTranscript,
  type Transcript,
} from '../../extensions/subagents/transcript.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, VIEWER_KEYS, viewerKeybindings } from './fixtures/viewer-stubs.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');
const { viewerStubLog } = await importStub<{
  viewerStubLog: { tools: Array<{ toolCallId: string; result?: { content: Array<{ text?: string }> } }> };
}>('@earendil-works/pi-coding-agent');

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

function viewerOf(transcript: Transcript, file: string, session: ViewerOptions['session'], others: RunView[] = []) {
  const run: RunView = { ...runView({ state: transcript.released ? 'completed' : 'running', sessionFile: file }), transcript };
  const registry = fakeRegistry([run, ...others]);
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
  return join(mkdtempSync(join(tmpdir(), 'subagents-viewer-anchor-')), 'child.jsonl');
}

const BLOB = 'b'.repeat(MAX_LIVE_TRANSCRIPT_BYTES);

describe('live viewer history anchored to the current attempt', () => {
  it('does not take a stale previous attempt for the dropped head of an empty live window, and reads again', async () => {
    const previous = [message('previous 0', 0), message('previous 1', 1), message('previous 2', 2)];
    const current = [
      { role: 'user', content: 'resume 0', timestamp: 2_000 },
      { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }], stopReason: 'stop', timestamp: 2_001 },
      { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }], stopReason: 'stop', timestamp: 2_002, blob: BLOB },
    ];
    const transcript = liveTranscript(current);
    assert.equal(transcript.messages.length, 0);
    assert.equal(transcript.omittedMessages, 3);
    const file = tempFile();
    writeSession(file, entriesOf(previous));
    const session = fakeSession();
    const component = viewerOf(transcript, file, session);
    component.render(120);
    await waitFor(() => session.parsed.length >= 2, 'a second read');
    assert.equal(component.render(120).filter((line) => line.includes('previous')).length, 0);
    writeSession(file, entriesOf([...previous, ...current]));
    await waitFor(() => drawn(component.render(120), 'answer 1') > 0, 'the current attempt');
    const lines = component.render(120);
    assert.equal(drawn(lines, 'resume 0'), 1);
    assert.equal(lines.filter((line) => line.includes('previous')).length, 0);
    component.dispose();
  });

  it('does not match a previous message with the same role and timestamp', async () => {
    const current = Array.from({ length: TOTAL }, (_, i) => message(`message ${i}`, i));
    const transcript = liveTranscript(current);
    const omitted = transcript.omittedMessages;
    assert.ok(omitted > 0);
    const twin = { ...(current[omitted] as object), content: 'previous twin' };
    const previous = [...Array.from({ length: omitted }, (_, i) => message(`previous ${i}`, i + 500)), twin];
    const file = tempFile();
    writeSession(file, entriesOf(previous));
    const session = fakeSession();
    const component = viewerOf(transcript, file, session);
    component.render(120);
    await waitFor(() => session.parsed.length >= 2, 'a second read');
    assert.equal(component.render(120).filter((line) => line.includes('previous')).length, 0);
    writeSession(file, entriesOf([...previous, ...current]));
    await waitFor(() => drawn(component.render(120), 'message 0') > 0, 'the oldest message');
    assertEachDrawnOnce(component.render(120));
    component.dispose();
  });
});

describe('live viewer history with messages pi stores apart from message entries', () => {
  it('anchors on persisted messages only and skips custom messages and other entries in the file', async () => {
    const custom = (i: number, timestamp: number) => ({
      role: 'custom',
      customType: 'note',
      content: `custom ${i}`,
      display: true,
      timestamp,
    });
    const current = Array.from({ length: TOTAL }, (_, i) => message(`message ${i}`, i));
    const live: unknown[] = [custom(0, 900)];
    current.forEach((m, i) => {
      live.push(m);
      if (i % 10 === 3) live.push(custom(i + 1, 900 + i));
    });
    // pi stores custom messages as custom_message entries with a new timestamp, and other entries between messages.
    const stored: Entry[] = [];
    live.forEach((m: any, i) => {
      if (i % 7 === 0) stored.push({ type: 'model_change', id: `x${i}`, provider: 'p', modelId: 'm' });
      stored.push({ type: 'message', id: `e${i}`, message: m.role === 'custom' ? { ...m, timestamp: m.timestamp + 50_000 } : m });
    });
    stored.forEach((entry, i) => {
      entry.parentId = i === 0 ? null : stored[i - 1]!.id;
    });
    const transcript = liveTranscript(live);
    assert.ok(transcript.omittedMessages > 0);
    const file = tempFile();
    writeSession(file, stored);
    const component = viewerOf(transcript, file, fakeSession());
    component.render(120);
    await waitFor(() => drawn(component.render(120), 'message 0') > 0, 'the oldest message');
    assertEachDrawnOnce(component.render(120));
    component.dispose();
  });
});

describe('finished run in the viewer', () => {
  it("shows pi's projection, without the messages a compaction summarized", async () => {
    const current = Array.from({ length: 8 }, (_, i) => message(`message ${i}`, i));
    const entries = entriesOf(current);
    const compaction = { type: 'compaction', id: 'c', parentId: 'm3', firstKeptEntryId: 'm2', summary: 'S' };
    entries[4] = { ...entries[4], parentId: 'c' };
    entries.splice(4, 0, compaction);
    const file = tempFile();
    writeSession(file, entries);
    const transcript = createTranscript();
    transcript.release();
    const component = viewerOf(transcript, file, fakeSession());
    component.render(120);
    await waitFor(() => drawn(component.render(120), 'message 7') > 0, 'the transcript');
    const lines = component.render(120);
    assert.equal(drawn(lines, 'message 0'), 0);
    assert.equal(drawn(lines, 'message 1'), 0);
    for (let i = 2; i < 8; i++) assert.equal(drawn(lines, `message ${i}`), 1, `message ${i} is drawn once`);
  });
});

describe('history reads of an agent no longer shown', () => {
  it('stop when the viewer moves to another agent, and start again on return', async () => {
    const current = Array.from({ length: TOTAL }, (_, i) => message(`message ${i}`, i));
    const file = tempFile();
    writeSession(file, entriesOf(current.slice(0, 5)));
    const session = fakeSession();
    const other: RunView = { ...runView({ state: 'running' }), agentId: 'a2', transcript: createTranscript() };
    const component = viewerOf(liveTranscript(current), file, session, [other]);
    component.render(120);
    await waitFor(() => session.parsed.length === 1, 'the first read');
    component.handleInput!(VIEWER_KEYS.right);
    assert.equal(component.agentId, 'a2');
    component.render(120);
    await sleep(600);
    const reads = session.parsed.length;
    assert.ok(reads <= 2, `read ${reads} times while another agent was shown`);
    writeSession(file, entriesOf(current));
    component.handleInput!(VIEWER_KEYS.left);
    assert.equal(component.agentId, 'a1');
    component.render(120);
    await waitFor(() => drawn(component.render(120), 'message 0') > 0, 'the oldest message after the return');
    assertEachDrawnOnce(component.render(120));
    component.dispose();
  });
});

describe('completed tool results in the live viewer', () => {
  it('shows the full toolResult message rather than the capped tool state', () => {
    const text = `${'r'.repeat(MAX_PAYLOAD_BYTES + 1024)}END`;
    const transcript = liveTranscript([]);
    transcript.apply({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'big', name: 'bash', arguments: {} }], timestamp: 1 },
    });
    transcript.apply({ type: 'tool_execution_start', toolCallId: 'big', toolName: 'bash', args: {} });
    transcript.apply({ type: 'tool_execution_end', toolCallId: 'big', toolName: 'bash', result: { content: [{ type: 'text', text }] } });
    transcript.apply({
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 'big', toolName: 'bash', content: [{ type: 'text', text }], timestamp: 2 },
    });
    assert.equal(transcript.tools.get('big')?.status, 'done');
    const component = viewerOf(transcript, tempFile(), fakeSession());
    component.render(120);
    const tool = viewerStubLog.tools.findLast((t) => t.toolCallId === 'big');
    assert.ok(tool?.result?.content[0]?.text?.endsWith('END'), 'the full result is shown');
    component.dispose();
  });
});
