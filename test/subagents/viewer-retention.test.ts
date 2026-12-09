import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { MAX_TRANSCRIPT_FILE_BYTES } from '../../extensions/subagents/session-file.ts';
import { MAX_LIVE_MESSAGES, MAX_PAYLOAD_BYTES, createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, VIEWER_KEYS, viewerKeybindings } from './fixtures/viewer-stubs.ts';
import { waitFor } from '../helpers/wait.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');
const { viewerStubLog } = await importStub<{
  viewerStubLog: { users: object[]; assistants: object[]; tools: object[] };
}>('@earendil-works/pi-coding-agent');

type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];
type Message = Transcript['messages'][number];

/** Total raw bytes of session files whose parsed transcripts one viewer keeps cached, least recently shown evicted first. */
const MAX_CACHED_SESSION_LOAD_BYTES = 64 * 1024 * 1024;

const CWD = '/work/project';
/** Dropped messages the transcript itself may still reference; the viewer must hold none beyond them. */
const TRANSCRIPT_KEPT_MESSAGES = 2;
const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'subagents-viewer-retention-'));
  tempDirs.push(dir);
  return dir;
}

const endOf = (message: unknown) => ({ type: 'message_end', message });
const userMessage = (text: string) => ({ role: 'user', content: text });
const assistantMessage = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const toolCallMessage = (id: string) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name: 'probe', arguments: { id } }],
  stopReason: 'toolUse',
});
const toolResultMessage = (id: string) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'probe',
  content: [{ type: 'text', text: `result ${id}` }],
  isError: false,
});

interface Session {
  parsed: string[];
  parseSessionEntries(content: string): unknown[];
  buildSessionContext(): { messages: unknown[]; thinkingLevel: string; model: null };
}

/** A session whose projection is `messages()` cloned, so the viewer holds the only references to what it read. */
function fakeSession(messages: () => unknown[]): Session {
  const parsed: string[] = [];
  return {
    parsed,
    parseSessionEntries(content: string) {
      parsed.push(content.slice(0, 16));
      return [{ type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' }];
    },
    buildSessionContext() {
      return { messages: structuredClone(messages()), thinkingLevel: 'off', model: null };
    },
  };
}

function viewerOf(runs: RunView[], session: ViewerOptions['session'], rows = 40) {
  const registry = fakeRegistry(runs);
  return createTranscriptViewer({
    registry,
    agentId: runs[0]!.agentId,
    tui: { requestRender: () => {}, terminal: { rows } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: () => {},
  } as ViewerOptions);
}

/** Collects garbage once the current job's WeakRef targets are no longer kept alive. */
async function collect(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

/** Weak references to every component the stubs logged since the last call, which forgets them. */
function takeLoggedComponents(): WeakRef<object>[] {
  const refs = [...viewerStubLog.users, ...viewerStubLog.assistants, ...viewerStubLog.tools].map((component) => new WeakRef(component));
  viewerStubLog.users.length = 0;
  viewerStubLog.assistants.length = 0;
  viewerStubLog.tools.length = 0;
  return refs;
}

const alive = (refs: readonly WeakRef<object>[]) => refs.filter((ref) => ref.deref() !== undefined).length;

describe('viewer caches follow the live transcript', () => {
  it('drops the components and applied results of messages the live transcript dropped', async () => {
    takeLoggedComponents();
    const transcript = createTranscript();
    const run: RunView = { ...runView({ state: 'running' }), transcript };
    const viewer = viewerOf(
      [run],
      fakeSession(() => []),
    );
    const dropped: WeakRef<Message>[] = [];
    let i = 0;
    const add = (message: unknown) => {
      transcript.apply(endOf(message));
      viewer.render(120);
    };
    // The first batch, with tool calls and their results, is dropped once the second batch arrives.
    for (; i < MAX_LIVE_MESSAGES / 4; i++) {
      add(userMessage(`question ${i}`));
      add(toolCallMessage(`call-${i}`));
      add(toolResultMessage(`call-${i}`));
      add(assistantMessage(`answer ${i}`));
    }
    for (const message of transcript.messages) dropped.push(new WeakRef(message));
    const droppedComponents = takeLoggedComponents();
    assert.ok(droppedComponents.length >= MAX_LIVE_MESSAGES, `components built: ${droppedComponents.length}`);

    for (let j = 0; j < MAX_LIVE_MESSAGES; j++) add(userMessage(`later ${j}`));
    assert.equal(transcript.messages.length, MAX_LIVE_MESSAGES);
    assert.ok(transcript.omittedMessages >= MAX_LIVE_MESSAGES, 'every message of the first batch was dropped');
    const lines = viewer.render(120);
    assert.ok(
      lines.some((line) => line.includes(`later ${MAX_LIVE_MESSAGES - 1}`)),
      'the viewer still draws the live transcript',
    );

    await collect();
    assert.equal(alive(droppedComponents), 0, `components of dropped messages still held: ${alive(droppedComponents)}`);
    // The transcript may itself keep one or two of the newest it dropped (such as its last assistant message), never more.
    assert.ok(alive(dropped) <= TRANSCRIPT_KEPT_MESSAGES, `dropped messages still held: ${alive(dropped)} of ${dropped.length}`);
    viewer.dispose();
  });
});

describe('viewer caches follow the live transcript while an assistant message streams', () => {
  it('drops the one cached message the transcript evicted while the streaming component is placed', async () => {
    takeLoggedComponents();
    const transcript = createTranscript();
    const run: RunView = { ...runView({ state: 'running' }), transcript };
    const viewer = viewerOf(
      [run],
      fakeSession(() => []),
    );
    for (let i = 0; i < MAX_LIVE_MESSAGES; i++) {
      transcript.apply(endOf(userMessage(`message ${i}`)));
      viewer.render(120);
    }
    assert.equal(transcript.messages.length, MAX_LIVE_MESSAGES);
    assert.equal(transcript.omittedMessages, 0);
    const oldest = new WeakRef(transcript.messages[0]!);
    const userComponents = viewerStubLog.users.map((component) => new WeakRef(component));
    assert.equal(userComponents.length, MAX_LIVE_MESSAGES, 'one component per message');
    const oldestComponent = userComponents[0]!;
    takeLoggedComponents();

    transcript.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    viewer.render(120);
    assert.ok(transcript.streaming, 'an assistant message streams');

    // Exactly one cached message ages out while the streaming component stays placed.
    transcript.apply(endOf(userMessage('newest')));
    assert.equal(transcript.omittedMessages, 1);
    assert.ok(transcript.streaming, 'the assistant message still streams');
    const lines = viewer.render(120);
    assert.ok(
      lines.some((line) => line.includes('newest')),
      'the newest message is drawn',
    );
    takeLoggedComponents();

    await collect();
    assert.equal(oldest.deref(), undefined, 'the evicted message is collectable');
    assert.equal(oldestComponent.deref(), undefined, 'the component of the evicted message is collectable');
    assert.equal(alive(userComponents), MAX_LIVE_MESSAGES - 1, 'the cache holds the components of the live messages only');
    viewer.dispose();
  });
});

describe('a live history read from the session file stays within the file read cap', () => {
  it('releases the oldest history once the history and the messages appended to it exceed MAX_TRANSCRIPT_FILE_BYTES', async () => {
    takeLoggedComponents();
    const dir = tempDir();
    const file = join(dir, 'child.jsonl');
    writeFileSync(file, 'RAW SESSION\n');
    const transcript = createTranscript();
    const persisted: unknown[] = [];
    const session = fakeSession(() => persisted);
    const run: RunView = { ...runView({ state: 'running', sessionFile: file }), transcript };
    // Tall enough that the oldest message shows while the view follows the newest.
    const viewer = viewerOf([run], session, 10_000);
    const add = (message: unknown) => {
      persisted.push(message);
      transcript.apply(endOf(message));
      viewer.render(120);
    };

    // Small messages until the transcript drops some, so the viewer reads its history from the session file.
    for (let i = 0; i <= MAX_LIVE_MESSAGES; i++) add(userMessage(`small ${i}`));
    assert.ok(transcript.omittedMessages > 0);
    await waitFor(() => viewer.render(120).some((line) => line.includes('small 0')), 'the history read from the session file is shown');
    persisted.length = 0;

    // Large messages, each seen live before the transcript drops it, until their total is past the cap.
    const text = 'y'.repeat(Math.floor(MAX_PAYLOAD_BYTES / 2));
    const count = Math.ceil(MAX_TRANSCRIPT_FILE_BYTES / text.length) + 32;
    const firstLarge: WeakRef<Message>[] = [];
    for (let i = 0; i < count; i++) {
      add(assistantMessage(`large ${i} ${text}`));
      persisted.length = 0;
      if (i < 4) firstLarge.push(new WeakRef(transcript.messages.at(-1)!));
    }
    assert.ok(transcript.omittedMessages > count - MAX_LIVE_MESSAGES, 'the large messages were dropped from the live transcript');
    const lines = viewer.render(120);
    assert.ok(
      lines.some((line) => line.includes(`large ${count - 1} `)),
      'the newest message is still drawn',
    );
    takeLoggedComponents();

    await collect();
    assert.equal(alive(firstLarge), 0, `the oldest appended messages still held: ${alive(firstLarge)} of ${firstLarge.length}`);
    viewer.dispose();
  });
});

describe('cached session loads share a byte budget', () => {
  it('evicts the least recently shown parsed transcript once the cached files exceed the budget', async () => {
    const dir = tempDir();
    const fileBytes = Math.floor((MAX_CACHED_SESSION_LOAD_BYTES * 2) / 5);
    const lineOf = (name: string) => `${`{"name":"${name}"}`.padEnd(1024 * 1024 - 1, ' ')}\n`;
    const runs = ['r1', 'r2', 'r3'].map((agentId) => {
      const file = join(dir, `${agentId}.jsonl`);
      writeFileSync(file, lineOf(agentId).repeat(Math.floor(fileBytes / (1024 * 1024))));
      const transcript = createTranscript();
      transcript.release();
      return { ...runView({ agentId, state: 'completed', sessionFile: file }), transcript };
    });
    const session = fakeSession(() => [userMessage('loaded')]);
    const viewer = viewerOf(runs, session);
    const reads = (agentId: string) => session.parsed.filter((head) => head.includes(`"${agentId}"`)).length;
    const show = async (agentId: string) => {
      const index = (id: string) => runs.findIndex((run) => run.agentId === id);
      while (viewer.agentId !== agentId) {
        const before = viewer.agentId;
        viewer.handleInput(index(agentId) > index(before) ? VIEWER_KEYS.right : VIEWER_KEYS.left);
        assert.notEqual(viewer.agentId, before, 'the viewer moved to the adjacent run');
      }
      await waitFor(() => viewer.render(120).some((line) => line.includes('loaded')), `${agentId} shown`, { timeoutMs: 10_000 });
    };

    await show('r1');
    await show('r2');
    await show('r3');
    const counts = () => ({ r1: reads('r1'), r2: reads('r2'), r3: reads('r3') });
    const afterFirst = counts();
    assert.ok(afterFirst.r1 > 0 && afterFirst.r2 > 0 && afterFirst.r3 > 0, 'each file was read once shown');

    await show('r2');
    assert.deepEqual(counts(), afterFirst, 'r2 is still cached: the two most recent fit the budget');
    await show('r1');
    assert.ok(reads('r1') > afterFirst.r1, 'r1, least recently shown when r3 was cached, was evicted and is read again');
    const afterReload = counts();
    await show('r2');
    assert.deepEqual(counts(), afterReload, 'r2 stays cached while r3, now least recently shown, is evicted');
    await show('r3');
    assert.ok(reads('r3') > afterReload.r3, 'r3 was evicted when r1 was read again');
    viewer.dispose();
  });
});

describe('live histories of ended runs', () => {
  it('drops the live history of every viewed run once it ends, whether or not it is shown', async () => {
    takeLoggedComponents();
    const dir = tempDir();
    const ids = ['live1', 'live2', 'live3'];
    const persisted = new Map<string, unknown[]>();
    const heads: WeakRef<object>[] = [];
    const liveMessages: WeakRef<object>[] = [];
    /** The run whose session file the viewer reads next. */
    let reading = '';
    const session = {
      parseSessionEntries(content: string) {
        return [{ type: 'session', id: content.trim(), version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' }];
      },
      buildSessionContext() {
        const messages = structuredClone(persisted.get(reading) ?? []) as object[];
        for (const message of messages) heads.push(new WeakRef(message));
        return { messages, thinkingLevel: 'off', model: null };
      },
    };
    const runs = ids.map((agentId) => {
      const file = join(dir, `${agentId}.jsonl`);
      writeFileSync(file, `${agentId}\n`);
      const transcript = createTranscript();
      const messages = Array.from({ length: MAX_LIVE_MESSAGES + 4 }, (_, i) => userMessage(`${agentId} message ${i}`));
      persisted.set(agentId, messages);
      for (const message of messages) transcript.apply(endOf(message));
      return { ...runView({ agentId, state: 'running', sessionFile: file }), transcript };
    });
    const other: RunView = { ...runView({ agentId: 'other', state: 'running' }), transcript: createTranscript() };
    const registry = fakeRegistry([...runs, other]);
    const viewer = createTranscriptViewer({
      registry,
      agentId: ids[0]!,
      tui: { requestRender: () => {}, terminal: { rows: 10_000 } },
      theme: plainTheme,
      keybindings: viewerKeybindings,
      cwd: CWD,
      openedFromPanel: false,
      now: () => NOW,
      session,
      done: () => {},
    } as ViewerOptions);

    for (const agentId of ids) {
      while (viewer.agentId !== agentId) viewer.handleInput(VIEWER_KEYS.right);
      reading = agentId;
      await waitFor(() => viewer.render(120).some((line) => line.includes(`${agentId} message 0`)), `${agentId} shows its history`);
    }
    viewer.handleInput(VIEWER_KEYS.right);
    assert.equal(viewer.agentId, 'other');
    viewer.render(120);
    assert.ok(heads.length >= 3 * 4, 'each viewed run read its history');
    persisted.clear();

    for (const run of runs) for (const message of run.transcript.messages) liveMessages.push(new WeakRef(message));
    for (const run of runs) run.transcript.release();
    registry.update([...runs.map((run) => ({ ...run, state: 'completed' as const, endedAt: NOW })), other]);
    viewer.render(120);
    assert.deepEqual(
      registry.list().map((run) => run.agentId),
      [...ids, 'other'],
      'the ended runs stay listed',
    );
    takeLoggedComponents();

    await collect();
    assert.equal(alive(heads), 0, `history messages of ended runs still held: ${alive(heads)} of ${heads.length}`);
    assert.ok(
      alive(liveMessages) <= TRANSCRIPT_KEPT_MESSAGES * ids.length,
      `live snapshots of ended runs still held: ${alive(liveMessages)} of ${liveMessages.length}`,
    );
    viewer.dispose();
  });
});

describe('a placed tool follows its tool state', () => {
  const KiB = 1024;
  const toolStart = (id: string, args: unknown) => ({ type: 'tool_execution_start', toolCallId: id, toolName: 'probe', args });
  const toolUpdate = (id: string, partialResult: unknown) => ({ type: 'tool_execution_update', toolCallId: id, partialResult });
  const textResult = (text: string) => ({ content: [{ type: 'text', text }] });

  interface StubTool {
    toolCallId: string;
    args: unknown;
    result: unknown;
    piView(): string[];
  }

  /** Weak references to the logged tool components of `id`, which forgets every logged component. */
  function takeToolComponents(id: string): WeakRef<StubTool>[] {
    const tools = (viewerStubLog.tools as StubTool[]).filter((tool) => tool.toolCallId === id).map((tool) => new WeakRef(tool));
    takeLoggedComponents();
    return tools;
  }

  /** What every component of the tool still alive keeps and would draw. */
  function heldByTool(refs: readonly WeakRef<StubTool>[]): string {
    return refs
      .map((ref) => ref.deref())
      .filter((tool) => tool !== undefined)
      .map((tool) => [JSON.stringify(tool.args) ?? '', JSON.stringify(tool.result) ?? '', ...tool.piView()].join('\n'))
      .join('\n');
  }

  function runningViewer() {
    takeLoggedComponents();
    const transcript = createTranscript();
    const run: RunView = { ...runView({ state: 'running' }), transcript };
    const viewer = viewerOf(
      [run],
      fakeSession(() => []),
    );
    return { transcript, viewer };
  }

  it('releases the partial result the transcript dropped from a running tool that stays placed', async () => {
    const marker = 'DROPPED-PARTIAL-';
    const { transcript, viewer } = runningViewer();
    transcript.apply(toolStart('kept', { step: 1 }));
    transcript.apply(toolUpdate('kept', textResult(marker.padEnd(400 * KiB, 'p'))));
    assert.ok(heldByTool(takeToolComponents('kept')) === '', 'no component exists before the first render');
    const before = viewer.render(120);
    assert.ok(
      before.some((line) => line.includes('tool probe partial')),
      'the partial result is shown',
    );
    const partial = new WeakRef(transcript.tools.get('kept')!.partialResult as object);
    const components = takeToolComponents('kept');
    assert.ok(heldByTool(components).includes(marker), 'the placed tool draws its partial result');

    // Newer running tools' partial results push the live transcript over its byte budget; the oldest partial goes first.
    for (let i = 0; transcript.tools.get('kept')?.partialResult !== undefined; i++) {
      assert.ok(i < 32, 'the oldest partial result was dropped');
      transcript.apply(toolStart(`newer-${i}`, { step: i }));
      transcript.apply(toolUpdate(`newer-${i}`, textResult(`newer ${i} `.padEnd(480 * KiB, 'n'))));
    }
    assert.equal(transcript.tools.get('kept')?.status, 'running', 'the tool state stays');
    const lines = viewer.render(120);
    const all = [...components, ...takeToolComponents('kept')];
    assert.equal(lines.filter((line) => line.startsWith('tool probe')).length, transcript.tools.size, 'every tool stays placed');
    assert.ok(!lines.join('\n').includes(marker), 'the viewer draws no dropped partial result');

    await collect();
    assert.ok(
      all.some((ref) => ref.deref() !== undefined),
      'the tool keeps a component',
    );
    assert.ok(!heldByTool(all).includes(marker), 'the placed tool no longer keeps or draws the dropped partial result');
    assert.equal(partial.deref(), undefined, 'the dropped partial result is collectable');
    viewer.dispose();
  });

  it('releases the arguments the transcript discarded from a running tool no assistant message supplies', async () => {
    const marker = 'DISCARDED-ARGS-';
    const { transcript, viewer } = runningViewer();
    transcript.apply(toolStart('kept', { payload: marker.padEnd(400 * KiB, 'a') }));
    viewer.render(120);
    const args = new WeakRef(transcript.tools.get('kept')!.args as object);
    const components = takeToolComponents('kept');
    assert.ok(heldByTool(components).includes(marker), 'the placed tool draws its arguments');

    for (let i = 0; transcript.tools.get('kept')?.args !== undefined; i++) {
      assert.ok(i < 32, 'the oldest running arguments were discarded');
      transcript.apply(toolStart(`newer-${i}`, { payload: `newer ${i} `.padEnd(480 * KiB, 'n') }));
    }
    assert.equal(transcript.tools.get('kept')?.status, 'running', 'the tool state stays');
    assert.equal(transcript.messages.length, 0, 'no assistant message supplies the arguments');
    const lines = viewer.render(120);
    const all = [...components, ...takeToolComponents('kept')];
    assert.equal(lines.filter((line) => line.startsWith('tool probe')).length, transcript.tools.size, 'every tool stays placed');
    assert.ok(!lines.join('\n').includes(marker), 'the viewer draws no discarded arguments');

    await collect();
    assert.ok(
      all.some((ref) => ref.deref() !== undefined),
      'the tool keeps a component',
    );
    assert.ok(!heldByTool(all).includes(marker), 'the placed tool no longer keeps or draws the discarded arguments');
    assert.equal(args.deref(), undefined, 'the discarded arguments are collectable');
    viewer.dispose();
  });

  const callMessage = (id: string, args: unknown) => ({
    role: 'assistant',
    content: [{ type: 'toolCall', id, name: 'probe', arguments: args }],
    stopReason: 'toolUse',
  });

  /** Newer running tools whose arguments push the live transcript over its byte budget until `id` lost its arguments. */
  function discardArgsOf(transcript: Transcript, id: string): void {
    for (let i = 0; transcript.tools.get(id)?.args !== undefined; i++) {
      assert.ok(i < 32, 'the oldest running arguments were discarded');
      transcript.apply(toolStart(`newer-${i}`, { payload: `newer ${i} `.padEnd(480 * KiB, 'n') }));
    }
    assert.equal(transcript.tools.get(id)?.status, 'running', 'the tool state stays');
  }

  it('releases the arguments an evicted assistant message supplied first, in a live view without recovered history', async () => {
    const marker = 'EVICTED-CALL-ARGS-';
    const { transcript, viewer } = runningViewer();
    const args = { payload: marker.padEnd(400 * KiB, 'a') };
    transcript.apply(endOf(callMessage('kept', structuredClone(args))));
    transcript.apply(toolStart('kept', structuredClone(args)));
    viewer.render(120);
    const message = new WeakRef(transcript.messages[0]!);
    const stateArgs = new WeakRef(transcript.tools.get('kept')!.args as object);
    const components = takeToolComponents('kept');
    assert.ok(heldByTool(components).includes(marker), 'the placed tool draws the arguments of the assistant message');

    discardArgsOf(transcript, 'kept');
    assert.equal(transcript.messages.length, 0, 'the assistant message was evicted');
    assert.ok(transcript.omittedMessages > 0);
    const lines = viewer.render(120);
    viewer.render(120);
    const all = [...components, ...takeToolComponents('kept')];
    assert.equal(lines.filter((line) => line.startsWith('tool probe')).length, transcript.tools.size, 'every tool stays placed');
    assert.ok(!lines.join('\n').includes(marker), 'the viewer draws no evicted arguments');

    await collect();
    assert.ok(
      all.some((ref) => ref.deref() !== undefined),
      'the tool keeps a component',
    );
    assert.ok(!heldByTool(all).includes(marker), 'the placed tool no longer keeps or draws the arguments no source supplies');
    assert.equal(message.deref(), undefined, 'the evicted assistant message is collectable');
    assert.equal(stateArgs.deref(), undefined, 'the discarded tool state arguments are collectable');
    viewer.dispose();
  });

  it('keeps the arguments a live assistant message still supplies when the tool state has none', async () => {
    const marker = 'LIVE-CALL-ARGS-';
    const { transcript, viewer } = runningViewer();
    // Over MAX_PAYLOAD_BYTES, so the tool state never keeps them; the assistant message does.
    const args = { payload: marker.padEnd(MAX_PAYLOAD_BYTES + 16 * KiB, 'a') };
    transcript.apply(endOf(callMessage('kept', structuredClone(args))));
    transcript.apply(toolStart('kept', structuredClone(args)));
    assert.equal(transcript.tools.get('kept')?.args, undefined, 'the tool state has no arguments');
    assert.equal(transcript.messages.length, 1, 'the assistant message is live');
    viewer.render(120);
    viewer.render(120);
    const components = takeToolComponents('kept');
    const lines = viewer.render(120);
    assert.equal(lines.filter((line) => line.startsWith('tool probe')).length, 1, 'the tool stays placed');
    const all = [...components, ...takeToolComponents('kept')];

    await collect();
    assert.ok(heldByTool(all).includes(marker), 'the placed tool keeps the arguments the live message supplies');
    viewer.dispose();
  });

  it('keeps the arguments the history head still supplies once the live message and the tool state dropped them', async () => {
    const marker = 'HEAD-CALL-ARGS-';
    takeLoggedComponents();
    const dir = tempDir();
    const file = join(dir, 'child.jsonl');
    writeFileSync(file, 'RAW SESSION\n');
    const transcript = createTranscript();
    const persisted: unknown[] = [];
    const session = fakeSession(() => persisted);
    const run: RunView = { ...runView({ state: 'running', sessionFile: file }), transcript };
    const viewer = viewerOf([run], session, 10_000);
    const args = { payload: marker.padEnd(400 * KiB, 'a') };
    const call = callMessage('kept', structuredClone(args));
    persisted.push(call);
    transcript.apply(endOf(structuredClone(call)));
    transcript.apply(toolStart('kept', structuredClone(args)));
    viewer.render(120);
    const first = takeToolComponents('kept');
    assert.ok(heldByTool(first).includes(marker), 'the placed tool draws the arguments of the assistant message');

    discardArgsOf(transcript, 'kept');
    assert.equal(transcript.messages.length, 0, 'the live assistant message was evicted');
    viewer.render(120);
    await waitFor(() => session.parsed.length > 0, 'the history is read from the session file');
    const lines = viewer.render(120);
    viewer.render(120);
    assert.equal(lines.filter((line) => line.startsWith('tool probe')).length, transcript.tools.size, 'every tool stays placed');
    const all = [...first, ...takeToolComponents('kept')];

    await collect();
    assert.ok(heldByTool(all).includes(marker), 'the placed tool keeps the arguments the history head supplies');
    viewer.dispose();
  });

  const toolEnd = (id: string, result?: unknown) => ({
    type: 'tool_execution_end',
    toolCallId: id,
    toolName: 'probe',
    ...(result === undefined ? {} : { result }),
    isError: false,
  });

  it('releases the arguments of a done tool once the evicted assistant message was their only source', async () => {
    const marker = 'DONE-EVICTED-ARGS-';
    const { transcript, viewer } = runningViewer();
    // Over MAX_PAYLOAD_BYTES, so the tool state never keeps them; only the assistant message does.
    const args = { payload: marker.padEnd(MAX_PAYLOAD_BYTES + 16 * KiB, 'a') };
    transcript.apply(endOf(callMessage('kept', structuredClone(args))));
    transcript.apply(toolStart('kept', structuredClone(args)));
    transcript.apply(toolEnd('kept', textResult('done')));
    assert.equal(transcript.tools.get('kept')?.args, undefined, 'the tool state has no arguments');
    assert.equal(transcript.tools.get('kept')?.status, 'done');
    viewer.render(120);
    const message = new WeakRef(transcript.messages[0]!);
    const components = takeToolComponents('kept');
    assert.ok(heldByTool(components).includes(marker), 'the placed tool draws the arguments of the assistant message');

    // Evicted by the message count, while the done tool stays in the transcript.
    for (let i = 0; i < MAX_LIVE_MESSAGES; i++) transcript.apply(endOf(userMessage(`later ${i}`)));
    assert.ok(!transcript.messages.some((m) => m.role === 'assistant'), 'the assistant message was evicted');
    assert.equal(transcript.tools.get('kept')?.status, 'done', 'the done tool stays');
    const lines = viewer.render(120);
    viewer.render(120);
    const all = [...components, ...takeToolComponents('kept')];
    assert.equal(lines.filter((line) => line.startsWith('tool probe')).length, transcript.tools.size, 'every tool stays placed');
    assert.ok(!lines.join('\n').includes(marker), 'the viewer draws no evicted arguments');

    await collect();
    assert.ok(
      all.some((ref) => ref.deref() !== undefined),
      'the tool keeps a component',
    );
    assert.ok(!heldByTool(all).includes(marker), 'the done tool no longer keeps or draws the arguments no source supplies');
    assert.equal(message.deref(), undefined, 'the evicted assistant message is collectable');
    viewer.dispose();
  });

  it('releases state arguments a streaming tool call without arguments does not supply', async () => {
    const marker = 'STATE-FIRST-ARGS-';
    const { transcript, viewer } = runningViewer();
    transcript.apply(toolStart('kept', { payload: marker.padEnd(400 * KiB, 'a') }));
    viewer.render(120);
    const stateArgs = new WeakRef(transcript.tools.get('kept')!.args as object);
    const components = takeToolComponents('kept');
    assert.ok(heldByTool(components).includes(marker), 'the placed tool draws the arguments of its state');

    // A tool call block for the same id that carries no arguments.
    transcript.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    transcript.apply({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'kept', name: 'probe' } },
    });
    assert.equal(
      transcript.streaming?.content.some((block) => block.type === 'toolCall' && 'id' in block && block.id === 'kept'),
      true,
      'the streaming message has the argument-less call',
    );
    viewer.render(120);

    discardArgsOf(transcript, 'kept');
    assert.ok(transcript.streaming, 'the streaming message stays');
    const lines = viewer.render(120);
    viewer.render(120);
    const all = [...components, ...takeToolComponents('kept')];
    assert.ok(!lines.join('\n').includes(marker), 'the viewer draws no discarded arguments');

    await collect();
    assert.ok(
      all.some((ref) => ref.deref() !== undefined),
      'the tool keeps a component',
    );
    assert.ok(!heldByTool(all).includes(marker), 'an argument-less call does not keep the discarded arguments');
    assert.equal(stateArgs.deref(), undefined, 'the discarded state arguments are collectable');
    viewer.dispose();
  });

  it('keeps the component of a done tool without a result across renders', () => {
    const { transcript, viewer } = runningViewer();
    transcript.apply(toolStart('kept', { step: 1 }));
    transcript.apply(toolEnd('kept'));
    assert.equal(transcript.tools.get('kept')?.status, 'done');
    assert.equal(transcript.tools.get('kept')?.result, undefined, 'the result is withheld');
    for (let i = 0; i < 4; i++) viewer.render(120);
    assert.equal(takeToolComponents('kept').length, 1, 'the tool is built once, not again on every layout');
    viewer.dispose();
  });
});
