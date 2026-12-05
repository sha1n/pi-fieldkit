import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, VIEWER_KEYS, viewerKeybindings, type ViewerStubLog } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');
const { viewerStubLog } = await importStub<{ viewerStubLog: ViewerStubLog }>('@earendil-works/pi-coding-agent');

type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];
type StubComponent = { render(width: number): string[]; ui: { requestRender(): void } };

const CWD = '/work/project';
const ROWS = 12;
const VIEWPORT = ROWS - 4;

const userMessage = (text: string) => ({ role: 'user', content: text });
const assistantMessage = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const messageAt = (i: number) => (i % 2 === 0 ? userMessage(`message ${i}`) : assistantMessage(`message ${i}`));
const toolCallMessage = (id: string) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name: 'bash', arguments: { command: 'ls' } }],
  stopReason: 'toolUse',
});
const toolResultMessage = (id: string) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'bash',
  content: [{ type: 'text', text: 'out' }],
  isError: false,
});

function releasedTranscript(): Transcript {
  const transcript = createTranscript();
  transcript.apply({ type: 'message_end', message: userMessage('in memory question') });
  transcript.release();
  return transcript;
}

function emptySessionFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-viewer-index-')), 'child.jsonl');
  writeFileSync(file, '');
  return file;
}

/** A session reader whose projection is the given messages, counting each read of a message from the array. */
function countingSession(messages: unknown[]) {
  const counter = { reads: 0 };
  const proxy = new Proxy(messages, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) counter.reads++;
      return Reflect.get(target, property, receiver);
    },
  });
  return { counter, session: { parseSessionEntries: () => [], buildSessionContext: () => ({ messages: proxy }) } };
}

function viewer(run: RunView, session: ViewerOptions['session']) {
  const registry = fakeRegistry([run]);
  return createTranscriptViewer({
    registry: { ...registry, get: (agentId: string) => registry.list().find((view) => view.agentId === agentId) },
    agentId: run.agentId,
    tui: { requestRender: () => {}, terminal: { rows: ROWS } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: () => {},
  });
}

const releasedRun = (): RunView => ({
  ...runView({ state: 'completed', endedAt: NOW, sessionFile: emptySessionFile() }),
  transcript: releasedTranscript(),
});

const content = (frame: readonly string[]) => frame.slice(2, -2).map((line) => line.trimEnd());

async function loaded(component: ReturnType<typeof viewer>, text: string) {
  for (let i = 0; i < 500; i++) {
    if (component.render(80).some((line) => line.includes(text))) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail('the released run did not load');
}

/** Reads of the transcript's messages made by each of a series of scroll steps and frames. */
async function readsPerScroll(length: number): Promise<number[]> {
  const { counter, session } = countingSession(Array.from({ length }, (_, i) => messageAt(i)));
  const component = viewer(releasedRun(), session);
  await loaded(component, `message ${length - 1}`);
  for (let i = 0; i < 3; i++) component.render(80);
  const reads: number[] = [];
  for (const key of [VIEWER_KEYS.up, VIEWER_KEYS.up, VIEWER_KEYS.pageUp, VIEWER_KEYS.pageUp, VIEWER_KEYS.down]) {
    const before = counter.reads;
    component.handleInput(key);
    component.render(80);
    reads.push(counter.reads - before);
  }
  return reads;
}

/** A released run with a tool call near the top, scrolled so that `top` is its first visible line. */
async function toolRun(top: number) {
  const messages = [
    userMessage('message 0'),
    toolCallMessage('call-1'),
    toolResultMessage('call-1'),
    ...Array.from({ length: 40 }, (_, i) => messageAt(i + 1)),
  ];
  const component = viewer(releasedRun(), { parseSessionEntries: () => [], buildSessionContext: () => ({ messages }) });
  const toolsBefore = viewerStubLog.tools.length;
  await loaded(component, 'message 40');
  const tool = viewerStubLog.tools[toolsBefore] as unknown as StubComponent;
  for (let i = 0; i < 100; i++) component.handleInput(VIEWER_KEYS.pageUp);
  for (let i = 0; i < top; i++) component.handleInput(VIEWER_KEYS.down);
  return { component, tool, frame: content(component.render(80)) };
}

/** Makes the tool component draw `extra` more lines, as pi's image transcoder does when it finishes. */
function grow(tool: StubComponent, extra: number) {
  const render = tool.render.bind(tool);
  tool.render = (width: number) => [...render(width), ...Array.from({ length: extra }, (_, i) => `image row ${i}`)];
}

describe('transcript viewer layout index (issue #21)', () => {
  it('does no work proportional to the transcript length when scrolling', async () => {
    for (const length of [1_000, 10_000]) {
      const reads = await readsPerScroll(length);
      assert.deepEqual(
        reads,
        reads.map(() => 0),
        `scroll steps over ${length} messages read ${reads.join(', ')} messages`,
      );
    }
  });

  it('keeps a detached view on its lines when a component above it grows', async () => {
    const { component, tool, frame } = await toolRun(5);
    assert.ok(!frame.some((line) => line.startsWith('tool ')), 'the tool is above the viewport');
    grow(tool, 4);
    tool.ui.requestRender();
    assert.deepEqual(content(component.render(80)), frame);
    assert.equal(component.following, false);
    component.handleInput(VIEWER_KEYS.up);
    assert.deepEqual(content(component.render(80)), ['assistant: message 3', ...frame.slice(0, VIEWPORT - 1)]);
    for (let i = 0; i < 10; i++) component.handleInput(VIEWER_KEYS.pageUp);
    assert.deepEqual(content(component.render(80)), [
      'user: message 0',
      'tool bash done expanded=false',
      ...Array.from({ length: 4 }, (_, i) => `image row ${i}`),
      'assistant: message 1',
      'user: message 2',
    ]);
  });

  it('draws a component in the viewport that grows in full, before the lines after it', async () => {
    const { component, tool, frame } = await toolRun(0);
    assert.deepEqual(frame.slice(0, 3), ['user: message 0', 'tool bash done expanded=false', 'assistant: message 1']);
    grow(tool, 3);
    tool.ui.requestRender();
    assert.deepEqual(content(component.render(80)), [
      'user: message 0',
      'tool bash done expanded=false',
      'image row 0',
      'image row 1',
      'image row 2',
      ...frame.slice(2, VIEWPORT - 3),
    ]);
  });

  it('corrects the layout when a visible component changes height unannounced', async () => {
    const { component, tool, frame } = await toolRun(1);
    grow(tool, 2);
    assert.deepEqual(content(component.render(80)), [
      'tool bash done expanded=false',
      'image row 0',
      'image row 1',
      ...frame.slice(1, VIEWPORT - 2),
    ]);
  });

  it('keeps following the end when a component grows', async () => {
    const { component, tool } = await toolRun(0);
    component.handleInput(VIEWER_KEYS.end);
    component.render(80);
    grow(tool, 6);
    tool.ui.requestRender();
    const frame = content(component.render(80));
    assert.equal(frame.at(-1), 'user: message 40');
    assert.equal(component.following, true);
  });
});
