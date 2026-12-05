import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript, MAX_LIVE_MESSAGES, type Transcript } from '../../extensions/subagents/transcript.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, VIEWER_KEYS, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const viewerModule = await import('../../extensions/subagents/ui/viewer.ts');
const { createTranscriptViewer, loadSessionMessages } = viewerModule;
const pi = await importStub<Record<string, { prototype: { render(width: number): string[] } }>>('@earendil-works/pi-coding-agent');

type Event = Record<string, any>;
type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];

const CWD = '/work/project';
const ROWS = 12;
/** Header, separator, separator, key help. */
const VIEWPORT = ROWS - 4;
/** Components a frame may draw: those overlapping the viewport, plus one partly visible at each edge. */
const FRAME_BOUND = VIEWPORT + 2;

const userMessage = (text: string) => ({ role: 'user', content: text });
const assistantMessage = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const messageAt = (i: number) => (i % 2 === 0 ? userMessage(`message ${i}`) : assistantMessage(`message ${i}`));
const lineOf = (i: number) => `${i % 2 === 0 ? 'user' : 'assistant'}: message ${i}`;
const endOf = (message: unknown): Event => ({ type: 'message_end', message });

function fixture(name: string): Event[] {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Event);
}

function transcriptOf(events: Event[]): Transcript {
  const transcript = createTranscript();
  for (const event of events) transcript.apply(event);
  return transcript;
}

function liveTranscript(count: number): Transcript {
  return transcriptOf(Array.from({ length: count }, (_, i) => endOf(messageAt(i))));
}

function releasedTranscript(): Transcript {
  const transcript = transcriptOf([endOf(userMessage('in memory question'))]);
  transcript.release();
  return transcript;
}

/** A session file holding the given messages as pi's JSONL message entries. */
function sessionFile(messages: unknown[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-viewer-viewport-')), 'child.jsonl');
  const header = { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' };
  const entries = messages.map((message, i) => ({
    type: 'message',
    id: `e${i}`,
    parentId: i === 0 ? null : `e${i - 1}`,
    timestamp: '2026-01-01T00:00:01Z',
    message,
  }));
  writeFileSync(file, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  return file;
}

/** A session reader that parses the JSONL it is given, as pi's does, and records each call. */
function jsonlSession(onParse: () => void = () => {}) {
  const parsed: string[] = [];
  return {
    parsed,
    parseSessionEntries(content: string) {
      parsed.push(content);
      onParse();
      return content
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as unknown);
    },
    buildSessionContext(entries: never[]) {
      const messages = (entries as Event[]).filter((entry) => entry.type === 'message').map((entry) => entry.message);
      return { messages, thinkingLevel: 'off', model: null };
    },
  };
}

function registryWithGet(runs: RunView[]) {
  const registry = fakeRegistry(runs);
  return { ...registry, get: (agentId: string) => registry.list().find((run) => run.agentId === agentId) };
}

function viewer(runs: RunView[], session: ViewerOptions['session'], agentId = runs[0]!.agentId) {
  const registry = registryWithGet(runs);
  const component = createTranscriptViewer({
    registry,
    agentId,
    tui: { requestRender: () => {}, terminal: { rows: ROWS } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: () => {},
  });
  return { component, registry };
}

const liveRun = (transcript: Transcript, overrides: Parameters<typeof runView>[0] = {}): RunView => ({
  ...runView(overrides),
  transcript,
});

const releasedRun = (file: string, overrides: Parameters<typeof runView>[0] = {}): RunView =>
  liveRun(releasedTranscript(), { state: 'completed', endedAt: NOW, sessionFile: file, ...overrides });

const content = (frame: readonly string[]) => frame.slice(2, -2).map((line) => line.trimEnd());
const visible = (frame: readonly string[], text: string) => frame.some((line) => line.includes(text));

async function until(condition: () => boolean, message: string) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(message);
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Component render accounting

const COMPONENTS = ['UserMessageComponent', 'AssistantMessageComponent', 'ToolExecutionComponent'];
let componentRenders: number[] = [];
const originals = new Map<string, (width: number) => string[]>();

beforeEach(() => {
  componentRenders = [];
  for (const name of COMPONENTS) {
    const prototype = pi[name]!.prototype;
    const original = prototype.render;
    originals.set(name, original);
    prototype.render = function (this: unknown, width: number) {
      componentRenders.push(width);
      return original.call(this, width);
    };
  }
});

afterEach(() => {
  for (const name of COMPONENTS) pi[name]!.prototype.render = originals.get(name)!;
});

/** How many message and tool components `fn` drew. */
function rendersDuring(fn: () => void): number {
  const before = componentRenders.length;
  fn();
  return componentRenders.length - before;
}

/** Steps a line at a time from the top to the bottom and returns every content line passed, once each. */
function stepThrough(component: ReturnType<typeof viewer>['component']): string[] {
  for (let i = 0; i < 1000; i++) component.handleInput(VIEWER_KEYS.pageUp);
  let window = content(component.render(80));
  const lines = [window[0]!];
  for (let i = 0; i < 10_000; i++) {
    component.handleInput(VIEWER_KEYS.down);
    const next = content(component.render(80));
    if (next.every((line, j) => line === window[j])) return [...lines, ...window.slice(1)];
    lines.push(next[0]!);
    window = next;
  }
  assert.fail('never reached the bottom');
}

// ---------------------------------------------------------------------------

describe('transcript viewer renders only the visible range (issue #21)', () => {
  it('draws components for the viewport only while scrolling a long released run', async () => {
    const all = Array.from({ length: 1000 }, (_, i) => messageAt(i));
    const { component } = viewer([releasedRun(sessionFile(all))], jsonlSession());
    component.render(80);
    await until(() => visible(component.render(80), lineOf(999)), 'the released run is loaded');
    for (let i = 0; i < 20; i++) {
      component.handleInput(VIEWER_KEYS.up);
      const drawn = rendersDuring(() => component.render(80));
      assert.ok(drawn <= FRAME_BOUND, `scroll step ${i} drew ${drawn} components; at most ${FRAME_BOUND} expected`);
    }
    for (let i = 0; i < 5; i++) {
      component.handleInput(VIEWER_KEYS.pageUp);
      const drawn = rendersDuring(() => component.render(80));
      assert.ok(drawn <= FRAME_BOUND, `page step ${i} drew ${drawn} components; at most ${FRAME_BOUND} expected`);
    }
  });

  it('draws components for the viewport only while scrolling a live transcript', () => {
    const { component } = viewer([liveRun(liveTranscript(MAX_LIVE_MESSAGES - 10))], jsonlSession());
    component.render(80);
    for (let i = 0; i < 20; i++) {
      component.handleInput(VIEWER_KEYS.up);
      const drawn = rendersDuring(() => component.render(80));
      assert.ok(drawn <= FRAME_BOUND, `scroll step ${i} drew ${drawn} components; at most ${FRAME_BOUND} expected`);
    }
  });

  it('draws only the viewport on each stream update of a followed run, and shows the new text', () => {
    const transcript = liveTranscript(MAX_LIVE_MESSAGES - 10);
    const runs = [liveRun(transcript, { state: 'running' })];
    const { component, registry } = viewer(runs, jsonlSession());
    transcript.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    transcript.apply({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'chunk0' } });
    component.render(80);
    for (let i = 1; i <= 10; i++) {
      transcript.apply({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `\nchunk${i}` } });
      registry.update(runs);
      let frame: readonly string[] = [];
      const drawn = rendersDuring(() => (frame = component.render(80)));
      assert.ok(drawn <= FRAME_BOUND, `stream update ${i} drew ${drawn} components; at most ${FRAME_BOUND} expected`);
      assert.equal(content(frame).at(-1), `assistant: chunk${i}`, `stream update ${i} is shown`);
    }
  });

  it('draws only the viewport when a message arrives while following', () => {
    const transcript = liveTranscript(MAX_LIVE_MESSAGES - 10);
    const runs = [liveRun(transcript, { state: 'running' })];
    const { component, registry } = viewer(runs, jsonlSession());
    component.render(80);
    transcript.apply(endOf(assistantMessage('late answer')));
    registry.update(runs);
    let frame: readonly string[] = [];
    const drawn = rendersDuring(() => (frame = component.render(80)));
    assert.ok(drawn <= FRAME_BOUND, `the new message drew ${drawn} components; at most ${FRAME_BOUND} expected`);
    assert.equal(content(frame).at(-1), 'assistant: late answer');
    assert.equal(component.following, true);
  });

  it('does not serialize the arguments of completed tools on each render', () => {
    const transcript = transcriptOf(fixture('transcript-parallel-tools.jsonl'));
    let serialized = 0;
    const count = (args: unknown) => {
      if (typeof args !== 'object' || args === null || Object.isFrozen(args)) return;
      Object.defineProperty(args, 'toJSON', {
        enumerable: false,
        configurable: true,
        value: () => {
          serialized++;
          return {};
        },
      });
    };
    for (const message of transcript.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content as Event[]) if (block?.type === 'toolCall') count(block.arguments);
    }
    for (const state of transcript.tools.values()) count(state.args);
    const { component } = viewer([liveRun(transcript)], jsonlSession());
    component.render(120);
    serialized = 0;
    for (let i = 0; i < 5; i++) component.render(120);
    component.handleInput(VIEWER_KEYS.up);
    component.render(120);
    assert.equal(serialized, 0, 'completed tool arguments were serialized on later renders');
  });

  it('shows every line of a long released run exactly once, in order, when stepping through it', async () => {
    const all = Array.from({ length: 1000 }, (_, i) => messageAt(i));
    const { component } = viewer([releasedRun(sessionFile(all))], jsonlSession());
    component.render(80);
    await until(() => visible(component.render(80), lineOf(999)), 'the released run is loaded');
    assert.deepEqual(
      stepThrough(component),
      all.map((_, i) => lineOf(i)),
    );
  });

  it('shows every line of a live run with its dropped head recovered exactly once, in order', async () => {
    const total = MAX_LIVE_MESSAGES + 30;
    const all = Array.from({ length: total }, (_, i) => messageAt(i));
    const transcript = createTranscript();
    for (const message of all) transcript.apply(endOf(message));
    assert.ok(transcript.omittedMessages > 0, 'the live transcript dropped its oldest messages');
    const session = {
      parseSessionEntries: () => [],
      buildSessionContext: () => ({ messages: all }),
    };
    const run = liveRun(transcript, { state: 'running', sessionFile: sessionFile([]) });
    const { component } = viewer([run], session);
    component.render(80);
    for (let i = 0; i < 1000; i++) component.handleInput(VIEWER_KEYS.pageUp);
    await until(() => content(component.render(80))[0] === lineOf(0), 'the dropped head is shown');
    assert.deepEqual(
      stepThrough(component),
      all.map((_, i) => lineOf(i)),
    );
  });

  it('draws again at a new width', () => {
    const { component } = viewer([liveRun(liveTranscript(40))], jsonlSession());
    component.render(80);
    let frame: readonly string[] = [];
    componentRenders = [];
    frame = component.render(12);
    assert.ok(componentRenders.length > 0 && componentRenders.every((width) => width === 12));
    assert.ok(frame.every((line) => line.length <= 12));
    assert.equal(content(frame).at(-1), 'assistant: m');
  });

  it('draws again after invalidate', () => {
    const { component } = viewer([liveRun(liveTranscript(40))], jsonlSession());
    component.render(80);
    component.invalidate();
    assert.ok(rendersDuring(() => component.render(80)) > 0);
  });

  it('shows the tools toggle and a tool result that arrives after a render', () => {
    const events = fixture('transcript-parallel-tools.jsonl');
    const update = events.findIndex((event) => event.type === 'tool_execution_update');
    const transcript = transcriptOf(events.slice(0, update + 1));
    const runs = [liveRun(transcript, { state: 'running' })];
    const { component, registry } = viewer(runs, jsonlSession());
    assert.ok(visible(component.render(120), 'tool bash partial expanded=false'));
    component.handleInput('o');
    assert.ok(visible(component.render(120), 'tool bash partial expanded=true'));
    for (const event of events.slice(update + 1)) transcript.apply(event);
    registry.update(runs);
    const frame = component.render(120);
    assert.equal(frame.filter((line) => line.includes('tool bash done expanded=true')).length, 1);
    assert.ok(!visible(frame, 'tool bash partial'));
  });

  it('shows the live transcript of a finished run that resumed, after its released history', async () => {
    const loaded = [userMessage('first question'), assistantMessage('first answer')];
    const file = sessionFile(loaded);
    const runs = [releasedRun(file)];
    const { component, registry } = viewer(runs, jsonlSession());
    component.render(80);
    await until(() => visible(component.render(80), 'assistant: first answer'), 'the released run is loaded');
    const resumed = liveRun(transcriptOf([endOf(userMessage('follow-up question'))]), { state: 'running', sessionFile: file });
    registry.update([resumed]);
    const frame = component.render(80);
    assert.ok(visible(frame, 'user: follow-up question'));
    assert.ok(!visible(frame, 'Loading'));
    assert.equal(frame.filter((line) => line.includes('follow-up question')).length, 1);
    assert.equal(component.following, true);
  });
});

describe('transcript viewer loads released runs asynchronously (issue #21)', () => {
  it('shows a loading state at once and handles input while the session file loads', () => {
    const session = jsonlSession();
    const { component } = viewer([releasedRun(sessionFile([userMessage('loaded question')]))], session);
    const frame = component.render(80);
    assert.ok(visible(frame, 'Loading the transcript'));
    assert.deepEqual(session.parsed, [], 'nothing is parsed on the render path');
    component.handleInput(VIEWER_KEYS.up);
    assert.ok(visible(component.render(80), 'Loading the transcript'));
  });

  it('parses a large session file in chunks of whole lines, yielding to the event loop between them', async () => {
    const all = Array.from({ length: 20_000 }, (_, i) => messageAt(i));
    const file = sessionFile(all);
    let yielded = false;
    const sawYield: boolean[] = [];
    const session = jsonlSession(() => {
      sawYield.push(yielded);
      if (sawYield.length === 1) setImmediate(() => (yielded = true));
    });
    const messages = await loadSessionMessages(file, session);
    assert.ok(session.parsed.length > 1, `parsed in ${session.parsed.length} call(s); several chunks expected`);
    assert.equal(sawYield.at(-1), true, 'the event loop ran between the first and the last chunk');
    assert.deepEqual(messages, all, 'no message is missing or duplicated across chunks');
  });

  it('cancels the load when the viewer moves to another agent, and loads again on return', async () => {
    const session = jsonlSession();
    const runs = [
      releasedRun(sessionFile([userMessage('loaded question')]), { agentId: 'a1' }),
      liveRun(transcriptOf([endOf(userMessage('live question'))]), { agentId: 'a2' }),
    ];
    const { component } = viewer(runs, session, 'a1');
    component.render(80);
    component.handleInput(VIEWER_KEYS.right);
    component.render(80);
    await tick();
    assert.deepEqual(session.parsed, [], 'the abandoned load was not parsed');
    component.handleInput(VIEWER_KEYS.left);
    component.render(80);
    await until(() => visible(component.render(80), 'user: loaded question'), 'the run loads again on return');
    assert.equal(session.parsed.length, 1);
  });

  it('cancels the load when the viewer is disposed', async () => {
    const session = jsonlSession();
    const { component } = viewer([releasedRun(sessionFile([userMessage('loaded question')]))], session);
    component.render(80);
    component.dispose();
    await tick();
    assert.deepEqual(session.parsed, []);
  });

  it('keeps the loaded transcripts of at most MAX_CACHED_SESSION_LOADS released runs', async () => {
    const limit = (viewerModule as Record<string, unknown>).MAX_CACHED_SESSION_LOADS;
    assert.equal(typeof limit, 'number', 'viewer.ts exports MAX_CACHED_SESSION_LOADS');
    const count = (limit as number) + 1;
    const files = Array.from({ length: count }, (_, i) => sessionFile([userMessage(`run ${i} question`)]));
    const runs = files.map((file, i) => releasedRun(file, { agentId: `a${i}` }));
    const session = jsonlSession();
    const { component } = viewer(runs, session, 'a0');
    const reads = (i: number) => session.parsed.filter((text) => text.includes(`run ${i} question`)).length;
    const show = async (i: number) => {
      component.render(80);
      await until(() => visible(component.render(80), `user: run ${i} question`), `run ${i} is shown`);
    };
    await show(0);
    for (let i = 1; i < count; i++) {
      component.handleInput(VIEWER_KEYS.right);
      await show(i);
    }
    for (let i = count - 2; i >= 0; i--) {
      component.handleInput(VIEWER_KEYS.left);
      await show(i);
    }
    assert.equal(reads(0), 2, 'the least recently shown run was evicted and read again');
    for (let i = 1; i < count; i++) assert.equal(reads(i), 1, `run ${i} stayed loaded`);
  });
});
