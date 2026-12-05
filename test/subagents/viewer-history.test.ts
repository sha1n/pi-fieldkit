import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import * as transcriptModule from '../../extensions/subagents/transcript.ts';
import { createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');

type Event = Record<string, any>;
type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];

const CWD = '/work/project';
const MAX_LIVE_MESSAGES = (transcriptModule as Record<string, unknown>).MAX_LIVE_MESSAGES as number | undefined;

const userMessage = (text: string) => ({ role: 'user', content: text });
const assistantMessage = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const messageAt = (i: number) => (i % 2 === 0 ? userMessage(`message ${i}`) : assistantMessage(`message ${i}`));
const endOf = (message: unknown): Event => ({ type: 'message_end', message });

function fakeSession(messages: unknown[]) {
  const parsed: string[] = [];
  return {
    parsed,
    parseSessionEntries(content: string) {
      parsed.push(content);
      return [{ type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' }];
    },
    buildSessionContext() {
      return { messages, thinkingLevel: 'off', model: null };
    },
  };
}

function sessionFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-viewer-history-')), 'child.jsonl');
  writeFileSync(file, 'RAW SESSION');
  return file;
}

function viewerOf(run: RunView, session: ViewerOptions['session']) {
  const registry = fakeRegistry([run]);
  const component = createTranscriptViewer({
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
  return component;
}

async function until(condition: () => boolean, message: string) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(message);
}

const drawn = (lines: readonly string[], i: number) => lines.filter((line) => line.trimEnd().endsWith(`: message ${i}`)).length;

describe('transcript viewer with bounded live history (issue #22)', () => {
  it('shows the full history of a running run, reading what is no longer in memory from its session file', async () => {
    assert.equal(typeof MAX_LIVE_MESSAGES, 'number', 'transcript.ts exports MAX_LIVE_MESSAGES');
    const total = MAX_LIVE_MESSAGES! + 6;
    const all = Array.from({ length: total }, (_, i) => messageAt(i));
    const transcript: Transcript = createTranscript();
    for (const message of all) transcript.apply(endOf(message));
    transcript.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    transcript.apply({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'streaming tail' },
    });
    assert.ok(transcript.messages.length < total, 'the live transcript dropped its oldest messages');

    const session = fakeSession(all);
    const run: RunView = { ...runView({ state: 'running', sessionFile: sessionFile() }), transcript };
    const component = viewerOf(run, session);
    component.render(120);
    await until(() => drawn(component.render(120), 0) > 0, 'the oldest message, read from the session file, is shown');

    const lines = component.render(120);
    for (const i of [0, 5, total - 1]) assert.equal(drawn(lines, i), 1, `message ${i} is drawn exactly once`);
    assert.ok(
      lines.some((line) => line.includes('streaming tail')),
      'the streaming message is still shown',
    );
    assert.equal(session.parsed.length, 1);
  });

  it('still keeps a running run whose history fits in memory off the session file', async () => {
    const transcript = createTranscript();
    for (let i = 0; i < 4; i++) transcript.apply(endOf(messageAt(i)));
    const session = fakeSession([]);
    const run: RunView = { ...runView({ state: 'running', sessionFile: sessionFile() }), transcript };
    const component = viewerOf(run, session);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const lines = component.render(120);
    for (let i = 0; i < 4; i++) assert.equal(drawn(lines, i), 1);
    assert.deepEqual(session.parsed, []);
  });
});
