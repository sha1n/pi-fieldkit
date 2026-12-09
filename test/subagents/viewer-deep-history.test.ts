import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { MAX_EVENT_DEPTH, createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';
import { waitFor } from '../helpers/wait.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');
const { viewerStubLog } = await importStub<{
  viewerStubLog: {
    assistants: Array<{ message: unknown }>;
    tools: Array<{ toolCallId: string; args: unknown; result?: { content: Array<{ text?: string }>; details?: unknown } }>;
  };
}>('@earendil-works/pi-coding-agent');

type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** The text the viewer draws in place of a value nested deeper than `MAX_EVENT_DEPTH`. */
const TOO_DEEP = '[too deeply nested]';
/** Far beyond the nesting at which a recursive walk overflows V8's stack. */
const OVERFLOW_DEPTH = 100_000;
const CWD = '/work/project';
const DEEP = '__deep__';
const deepJson = `${'['.repeat(OVERFLOW_DEPTH)}0${']'.repeat(OVERFLOW_DEPTH)}`;

/** JSON text of `value` with the deep JSON text spliced in for the `DEEP` marker; the deep part is never serialized. */
function jsonWithDeep(value: unknown): string {
  const marker = JSON.stringify(DEEP);
  return JSON.stringify(value).split(marker).join(deepJson);
}

// Message shapes follow pi 1.8.0's session entries: an assistant message with a toolCall block, then its
// toolResult message with free-form details (pi-ai types; pi-agent-core dist/agent-loop.js:656-673).
const conversation = [
  { role: 'user', content: 'question', timestamp: 1 },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'calling' },
      { type: 'toolCall', id: 'deep-call', name: 'custom', arguments: { value: DEEP } },
    ],
    stopReason: 'toolUse',
    timestamp: 2,
  },
  {
    role: 'toolResult',
    toolCallId: 'deep-call',
    toolName: 'custom',
    content: [{ type: 'text', text: 'result text' }],
    details: { value: DEEP },
    isError: false,
    timestamp: 3,
  },
  { role: 'assistant', content: [{ type: 'text', text: 'after' }], stopReason: 'stop', timestamp: 4 },
];

/** Each message as the child sent it, deep values included, parsed from its JSON text. */
const parsedConversation = () => conversation.map((message) => JSON.parse(jsonWithDeep(message)) as Record<string, unknown>);

/** A session file whose message entries hold the deep values, each the child of the one before. */
function sessionFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'subagents-viewer-deep-'));
  tempDirs.push(dir);
  const file = join(dir, 'child.jsonl');
  const header = { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' };
  const entries = conversation.map((message, i) => ({ type: 'message', id: `m${i}`, parentId: i === 0 ? null : `m${i - 1}`, message }));
  writeFileSync(file, [JSON.stringify(header), ...entries.map(jsonWithDeep)].join('\n'));
  return file;
}

/** pi's projection in small: the parsed messages of the branch, in file order. */
function fakeSession() {
  return {
    parseSessionEntries: (content: string) =>
      content
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    buildSessionContext: (entries: Array<Record<string, unknown>>) => ({
      messages: entries.filter((entry) => entry.type === 'message').map((entry) => entry.message),
    }),
  };
}

function viewerOf(transcript: Transcript, file: string) {
  const run: RunView = { ...runView({ state: transcript.released ? 'completed' : 'running', sessionFile: file }), transcript };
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
    session: fakeSession(),
    done: () => {},
  } as ViewerOptions);
}

/** Whether `value` nests arrays and objects at most `max` levels deep; walks iteratively and stops past `max`. */
function withinDepth(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop()!;
    if (typeof current !== 'object' || current === null) continue;
    if (depth > max) return false;
    for (const child of Object.values(current)) stack.push([child, depth + 1]);
  }
  return true;
}

/** Whether the string `text` occurs as a value within `value`; walks iteratively. */
function holdsString(value: unknown, text: string): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === text) return true;
    if (typeof current === 'object' && current !== null) stack.push(...Object.values(current));
  }
  return false;
}

/** Renders without letting a stack overflow escape, and reports what was drawn or thrown. */
function renderSafely(component: { render(width: number): readonly string[] }): { lines: readonly string[]; error?: unknown } {
  try {
    return { lines: component.render(120) };
  } catch (error) {
    return { lines: [], error };
  }
}

function assertBoundedRendering(lines: readonly string[], assistantsBefore: number, toolsBefore: number): void {
  for (const text of ['question', 'calling', 'after']) {
    assert.ok(
      lines.some((line) => line.trimEnd().endsWith(`: ${text}`)),
      `"${text}" is drawn`,
    );
  }
  for (const { message } of viewerStubLog.assistants.slice(assistantsBefore)) {
    assert.ok(withinDepth(message, MAX_EVENT_DEPTH), 'an assistant message reaches its renderer within the depth bound');
  }
  const tool = viewerStubLog.tools.slice(toolsBefore).findLast((t) => t.toolCallId === 'deep-call');
  assert.ok(tool, 'the recovered tool call is drawn');
  assert.ok(withinDepth(tool.args, MAX_EVENT_DEPTH), 'tool arguments reach the renderer within the depth bound');
  assert.ok(holdsString(tool.args, TOO_DEEP), `the cut arguments show ${TOO_DEEP}`);
  assert.ok(tool.result, 'the recovered tool result is drawn');
  assert.ok(withinDepth(tool.result, MAX_EVENT_DEPTH), 'the tool result reaches the renderer within the depth bound');
  assert.ok(holdsString(tool.result.details, TOO_DEEP), `the cut details show ${TOO_DEEP}`);
  assert.equal(tool.result.content[0]?.text, 'result text', 'the safe result text is drawn');
}

describe('the transcript viewer bounds the depth of recovered history before drawing it', () => {
  it('draws a live run whose over-deep messages are read back from the session file', async () => {
    const transcript = createTranscript();
    for (const message of parsedConversation()) transcript.apply({ type: 'message_end', message });
    assert.ok(transcript.omittedMessages >= 3, 'the live transcript withheld the over-deep messages');
    assert.equal(transcript.messages.length, 1, 'the message after them is live');

    const assistantsBefore = viewerStubLog.assistants.length;
    const toolsBefore = viewerStubLog.tools.length;
    const component = viewerOf(transcript, sessionFile());
    const startedAt = Date.now();
    let outcome = renderSafely(component);
    await waitFor(
      () => {
        outcome = renderSafely(component);
        return outcome.error !== undefined || outcome.lines.some((line) => line.trimEnd().endsWith(': question'));
      },
      'the recovered history to be drawn',
      { timeoutMs: 10_000 },
    );
    assert.equal(outcome.error, undefined, `drawing threw: ${String(outcome.error)}`);
    assert.ok(Date.now() - startedAt < 10_000, 'drawing is bounded in time');
    assertBoundedRendering(outcome.lines, assistantsBefore, toolsBefore);
    component.dispose();
  });

  it('draws a released run whose session file holds over-deep messages', async () => {
    const transcript = createTranscript();
    for (const message of parsedConversation()) transcript.apply({ type: 'message_end', message });
    transcript.release();

    const assistantsBefore = viewerStubLog.assistants.length;
    const toolsBefore = viewerStubLog.tools.length;
    const component = viewerOf(transcript, sessionFile());
    let outcome = renderSafely(component);
    await waitFor(
      () => {
        outcome = renderSafely(component);
        return outcome.error !== undefined || outcome.lines.some((line) => line.trimEnd().endsWith(': question'));
      },
      'the session file to be drawn',
      { timeoutMs: 10_000 },
    );
    assert.equal(outcome.error, undefined, `drawing threw: ${String(outcome.error)}`);
    assertBoundedRendering(outcome.lines, assistantsBefore, toolsBefore);
    component.dispose();
  });
});
