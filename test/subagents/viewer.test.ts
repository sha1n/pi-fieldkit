import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, VIEWER_KEYS, viewerKeybindings, type ViewerStubLog } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const {
  VIEWER_FOOTER,
  VIEWER_OVERLAY_OPTIONS,
  adjacentRunId,
  createTranscriptViewer,
  initialScroll,
  loadSessionMessages,
  scrollViewer,
  settleScroll,
  toolDefinitionFor,
  viewerFooter,
  viewerHeader,
  viewerKeyAction,
} = await import('../../extensions/subagents/ui/viewer.ts');
const { viewerStubLog } = await importStub<{
  viewerStubLog: ViewerStubLog;
}>('@earendil-works/pi-coding-agent');

type Event = Record<string, any>;
type ViewerOptions = Parameters<typeof createTranscriptViewer>[0];
type ViewerResult = Parameters<ViewerOptions['done']>[0];

const CWD = '/work/project';

function fixture(name: string): Event[] {
  const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Event);
}

function transcriptOf(events: Event[]): Transcript {
  const transcript = createTranscript();
  for (const event of events) transcript.apply(event);
  return transcript;
}

const userEnd = (text: string): Event => ({ type: 'message_end', message: { role: 'user', content: text } });
const assistantEnd = (text: string): Event => ({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' },
});

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');

/** A run whose transcript is a real reduced transcript. */
function liveRun(transcript: Transcript, overrides: Parameters<typeof runView>[0] = {}): RunView {
  return { ...runView(overrides), transcript };
}

const releasedTranscript = () => {
  const transcript = transcriptOf([userEnd('in memory question')]);
  transcript.release();
  return transcript;
};

const fakeSession = (messages: unknown[] = []) => {
  const parsed: string[] = [];
  const built: unknown[][] = [];
  return {
    parsed,
    built,
    parseSessionEntries(content: string) {
      parsed.push(content);
      return [
        { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' },
        { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:01Z', message: messages[0] },
      ];
    },
    buildSessionContext(entries: unknown[]) {
      built.push(entries);
      return { messages, thinkingLevel: 'off', model: null };
    },
  };
};

function registryWithGet(runs: RunView[]) {
  const registry = fakeRegistry(runs);
  return { ...registry, get: (agentId: string) => registry.list().find((run) => run.agentId === agentId) };
}

function viewer(runs: RunView[], options: Partial<Omit<ViewerOptions, 'registry' | 'tui' | 'done'>> & { rows?: number } = {}) {
  const { rows = 12, ...rest } = options;
  const registry = registryWithGet(runs);
  const results: ViewerResult[] = [];
  let renders = 0;
  const tui = { requestRender: () => void renders++, terminal: { rows } };
  const session = fakeSession();
  const component = createTranscriptViewer({
    registry,
    agentId: runs[0]?.agentId ?? 'a1',
    tui,
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: (result) => void results.push(result),
    ...rest,
  });
  return { component, registry, results, tui, session, renders: () => renders };
}

const visible = (lines: readonly string[], text: string) => lines.some((line) => line.includes(text));
const endsLine = (lines: readonly string[], text: string) => lines.some((line) => line.trimEnd().endsWith(text));

async function until(condition: () => boolean, message: string) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(message);
}

describe('VIEWER_OVERLAY_OPTIONS', () => {
  it('is a full-screen overlay anchored top-left', () => {
    assert.deepEqual(VIEWER_OVERLAY_OPTIONS, {
      overlay: true,
      overlayOptions: { width: '100%', maxHeight: '100%', anchor: 'top-left' },
    });
  });
});

describe('scroll state', () => {
  const metrics = { contentLines: 50, viewportLines: 10 };

  it('starts following', () => {
    assert.deepEqual(initialScroll(), { top: 0, follow: true });
  });

  it('settles a following view at the bottom', () => {
    assert.deepEqual(settleScroll(initialScroll(), metrics), { top: 40, follow: true });
  });

  it('stays at the bottom as content grows while following', () => {
    const settled = settleScroll(initialScroll(), metrics);
    assert.deepEqual(settleScroll(settled, { contentLines: 65, viewportLines: 10 }), { top: 55, follow: true });
  });

  it('keeps the top line while not following and content grows', () => {
    const state = { top: 5, follow: false };
    assert.deepEqual(settleScroll(state, { contentLines: 80, viewportLines: 10 }), state);
  });

  it('clamps at the top and the bottom', () => {
    assert.deepEqual(settleScroll({ top: 45, follow: false }, metrics), { top: 40, follow: false });
    assert.deepEqual(settleScroll({ top: -3, follow: false }, metrics), { top: 0, follow: false });
  });

  it('keeps top 0 when the content fits the viewport', () => {
    assert.deepEqual(settleScroll(initialScroll(), { contentLines: 4, viewportLines: 10 }), { top: 0, follow: true });
    assert.deepEqual(settleScroll(initialScroll(), { contentLines: 0, viewportLines: 0 }), { top: 0, follow: true });
  });

  it('follows the bottom across a resize', () => {
    const settled = settleScroll(initialScroll(), metrics);
    assert.deepEqual(settleScroll(settled, { contentLines: 50, viewportLines: 20 }), { top: 30, follow: true });
    assert.deepEqual(settleScroll(settled, { contentLines: 50, viewportLines: 5 }), { top: 45, follow: true });
  });

  it('re-clamps a scrolled view on a resize', () => {
    assert.deepEqual(settleScroll({ top: 40, follow: false }, { contentLines: 50, viewportLines: 20 }), {
      top: 30,
      follow: false,
    });
  });

  it('scrolling up stops following, from the bottom of the content', () => {
    assert.deepEqual(scrollViewer(initialScroll(), 'up', metrics), { top: 39, follow: false });
  });

  it('scrolls down by one line and does not resume following at the bottom', () => {
    assert.deepEqual(scrollViewer({ top: 38, follow: false }, 'down', metrics), { top: 39, follow: false });
    assert.deepEqual(scrollViewer({ top: 39, follow: false }, 'down', metrics), { top: 40, follow: false });
    assert.deepEqual(scrollViewer({ top: 40, follow: false }, 'down', metrics), { top: 40, follow: false });
  });

  it('does not scroll above the top', () => {
    assert.deepEqual(scrollViewer({ top: 0, follow: false }, 'up', metrics), { top: 0, follow: false });
  });

  it('pages by the viewport height and clamps', () => {
    assert.deepEqual(scrollViewer(initialScroll(), 'pageUp', metrics), { top: 30, follow: false });
    assert.deepEqual(scrollViewer({ top: 5, follow: false }, 'pageUp', metrics), { top: 0, follow: false });
    assert.deepEqual(scrollViewer({ top: 0, follow: false }, 'pageDown', metrics), { top: 10, follow: false });
    assert.deepEqual(scrollViewer({ top: 35, follow: false }, 'pageDown', metrics), { top: 40, follow: false });
  });

  it('pages by at least one line', () => {
    assert.deepEqual(scrollViewer({ top: 5, follow: false }, 'pageUp', { contentLines: 50, viewportLines: 1 }), {
      top: 4,
      follow: false,
    });
  });

  it('End resumes following at the bottom', () => {
    assert.deepEqual(scrollViewer({ top: 3, follow: false }, 'end', metrics), { top: 40, follow: true });
  });

  it('does not modify its input', () => {
    const state = { top: 3, follow: false };
    scrollViewer(state, 'down', metrics);
    settleScroll(state, { contentLines: 2, viewportLines: 10 });
    assert.deepEqual(state, { top: 3, follow: false });
  });
});

describe('viewerHeader', () => {
  const header = (run: RunView, width = 200) => viewerHeader(run, { now: NOW, width, theme: plainTheme });

  it('shows type, description, status, model, tools, usage, and elapsed time', () => {
    const run = runView({ model: 'claude-haiku-5-5', toolCalls: 12 });
    assert.equal(header(run).trim(), 'explore · Find auth code · running · claude-haiku-5-5 · 12 tools · ↑31k ↓2.0k · 48s');
  });

  it('shortens a long description to keep the metadata at a tight width', () => {
    const run = runView({ description: `Find auth code ${'x'.repeat(200)}`, model: 'claude-haiku-5-5', toolCalls: 12 });
    const text = header(run, 90);
    assert.match(text, /^ explore · Find auth code/);
    assert.match(text, / · running · claude-haiku-5-5 · 12 tools · ↑31k ↓2\.0k · 48s$/);
  });

  it('shows the elapsed time of a finished run up to its end', () => {
    const run = runView({ state: 'completed', startedAt: NOW - 48_000, endedAt: NOW - 8_000 });
    const text = header(run);
    assert.match(text, /completed/);
    assert.match(text, /40s/);
    assert.doesNotMatch(text, /48s/);
  });

  it('omits the model when unknown and the elapsed time before the start', () => {
    const run = runView({ state: 'queued', model: undefined, startedAt: undefined });
    const text = header(run);
    assert.match(text, /queued/);
    assert.doesNotMatch(text, /undefined|NaN/);
  });

  for (const width of [10, 30, 60]) {
    it(`is truncated to the width (${width})`, () => {
      const run = runView({ description: 'a very long description that does not fit anywhere at all', toolCalls: 3 });
      const text = header(run, width);
      assert.ok(text.length <= width, `${JSON.stringify(text)} exceeds ${width}`);
    });
  }
});

describe('viewerFooter', () => {
  it('lists the viewer keys', () => {
    assert.equal(VIEWER_FOOTER, '↑↓ PgUp PgDn scroll · End follow · ←/→ other agents · o expand tools · x stop · esc back');
    assert.equal(viewerFooter({ width: 200, theme: plainTheme }).trim(), VIEWER_FOOTER);
  });

  it('is truncated to the width', () => {
    for (const width of [5, 40]) assert.ok(viewerFooter({ width, theme: plainTheme }).length <= width);
  });
});

describe('viewerKeyAction', () => {
  const action = (data: string) => viewerKeyAction(data, viewerKeybindings);

  it('maps the select bindings to scrolling and Esc to close', () => {
    assert.equal(action(VIEWER_KEYS.up), 'up');
    assert.equal(action(VIEWER_KEYS.down), 'down');
    assert.equal(action(VIEWER_KEYS.pageUp), 'pageUp');
    assert.equal(action(VIEWER_KEYS.pageDown), 'pageDown');
    assert.equal(action(VIEWER_KEYS.escape), 'close');
  });

  it('maps End, Left, Right, o, and x', () => {
    assert.equal(action(VIEWER_KEYS.end), 'end');
    assert.equal(action('\x1b[4~'), 'end');
    assert.equal(action(VIEWER_KEYS.left), 'previous');
    assert.equal(action(VIEWER_KEYS.right), 'next');
    assert.equal(action('o'), 'toggleTools');
    assert.equal(action('x'), 'stop');
  });

  it('maps no other key', () => {
    for (const data of ['q', 'a', 'b', '\t', '\r', VIEWER_KEYS.home, '\x03']) assert.equal(action(data), undefined);
  });
});

describe('adjacentRunId', () => {
  const runs = [runView({ agentId: 'a1' }), runView({ agentId: 'a2' }), runView({ agentId: 'a3' })];

  it('moves to the previous or next run in registry order', () => {
    assert.equal(adjacentRunId(runs, 'a2', -1), 'a1');
    assert.equal(adjacentRunId(runs, 'a2', 1), 'a3');
  });

  it('stays on the first and the last run', () => {
    assert.equal(adjacentRunId(runs, 'a1', -1), 'a1');
    assert.equal(adjacentRunId(runs, 'a3', 1), 'a3');
  });

  it('keeps an unknown id', () => {
    assert.equal(adjacentRunId(runs, 'gone', 1), 'gone');
    assert.equal(adjacentRunId([], 'a1', -1), 'a1');
  });
});

describe('toolDefinitionFor', () => {
  for (const name of ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']) {
    it(`uses pi's ${name} definition for the working directory`, () => {
      assert.deepEqual(toolDefinitionFor(name, CWD), { name, cwd: CWD, builtin: true });
    });
  }

  it('has no definition for other tools, so the generic fallback renders them', () => {
    assert.equal(toolDefinitionFor('WebSearch', CWD), undefined);
    assert.equal(toolDefinitionFor('Agent', CWD), undefined);
  });
});

describe('loadSessionMessages', () => {
  it('reads the file, drops the header entry, and returns the context messages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'subagents-viewer-'));
    const file = join(dir, 'child.jsonl');
    writeFileSync(file, 'RAW SESSION');
    const messages = [{ role: 'user', content: 'loaded question' }];
    const session = fakeSession(messages);
    assert.deepEqual(await loadSessionMessages(file, session), messages);
    assert.deepEqual(session.parsed, ['RAW SESSION']);
    assert.equal(session.built.length, 1);
    assert.deepEqual(
      session.built[0]!.map((entry) => (entry as { type: string }).type),
      ['message'],
    );
  });

  it('rejects when the file cannot be read', async () => {
    const missing = join(tmpdir(), 'subagents-viewer-missing', 'none.jsonl');
    await assert.rejects(loadSessionMessages(missing, fakeSession()));
  });
});

describe('transcript viewer layout', () => {
  const run = () => liveRun(transcriptOf([userEnd('Where is login?'), assistantEnd('It is in src/login.ts.')]));

  it('fills the terminal height with the header first and the key help last', () => {
    const { component } = viewer([run()], { rows: 12 });
    const lines = component.render(120);
    assert.equal(lines.length, 12);
    assert.match(lines[0]!, /explore · Find auth code · running/);
    assert.equal(lines.at(-1)!.trim(), VIEWER_FOOTER);
  });

  it('draws user and assistant messages with pi message components', () => {
    const { component } = viewer([run()]);
    const lines = component.render(120);
    assert.ok(visible(lines, 'user: Where is login?'));
    assert.ok(visible(lines, 'assistant: It is in src/login.ts.'));
  });

  for (const width of [12, 40, 80]) {
    it(`never exceeds the width (${width})`, () => {
      const long = liveRun(transcriptOf([userEnd(`${'word '.repeat(60)}\n${numbered(30)}`)]), {
        description: 'a very long description that does not fit',
      });
      const { component } = viewer([long]);
      for (const line of component.render(width)) {
        assert.ok(line.length <= width, `${JSON.stringify(line)} exceeds ${width}`);
      }
    });
  }

  it('fills a resized terminal', () => {
    const { component, tui } = viewer([run()], { rows: 12 });
    component.render(80);
    tui.terminal.rows = 20;
    component.invalidate();
    assert.equal(component.render(80).length, 20);
  });
});

describe('transcript viewer live transcript', () => {
  it('shows a streaming assistant message', () => {
    const events = fixture('transcript-parallel-tools.jsonl');
    const streamingEnd = events.findIndex((event) => event.assistantMessageEvent?.type === 'text_delta');
    const { component } = viewer([liveRun(transcriptOf(events.slice(0, streamingEnd + 1)))], { rows: 30 });
    assert.ok(visible(component.render(120), 'assistant: Let me look at the code.'));
  });

  it('shows live tool output while a tool runs', () => {
    const events = fixture('transcript-parallel-tools.jsonl');
    const update = events.findIndex((event) => event.type === 'tool_execution_update');
    const { component } = viewer([liveRun(transcriptOf(events.slice(0, update + 1)))], { rows: 30 });
    assert.ok(visible(component.render(120), 'tool bash partial'));
  });

  it('draws each tool call once, with its final state', () => {
    const { component } = viewer([liveRun(transcriptOf(fixture('transcript-parallel-tools.jsonl')))], { rows: 30 });
    const lines = component.render(120);
    assert.equal(lines.filter((line) => line.includes('tool read error')).length, 1);
    assert.equal(lines.filter((line) => line.includes('tool bash done')).length, 1);
    assert.ok(visible(lines, 'assistant: Login lives in src/login.ts.'));
  });

  it("passes pi's built-in definitions for built-in tools and none for other tools", () => {
    const transcript = transcriptOf([
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 't-read', name: 'read', arguments: { path: 'a.ts' } },
            { type: 'toolCall', id: 't-web', name: 'WebSearch', arguments: { query: 'q' } },
          ],
        },
      },
    ]);
    const before = viewerStubLog.tools.length;
    const { component } = viewer([liveRun(transcript)], { rows: 30 });
    component.render(120);
    const created = viewerStubLog.tools.slice(before);
    const read = created.find((tool) => tool.toolCallId === 't-read');
    const web = created.find((tool) => tool.toolCallId === 't-web');
    assert.deepEqual(read?.toolDefinition, { name: 'read', cwd: CWD, builtin: true });
    assert.equal(read?.cwd, CWD);
    assert.ok(web, 'a component for the extension tool');
    assert.equal(web.toolDefinition, undefined);
  });

  it('re-renders and shows new messages when the viewed run changes', () => {
    const transcript = transcriptOf([userEnd('Where is login?')]);
    const runs = [liveRun(transcript)];
    const { component, registry, renders } = viewer(runs);
    component.render(80);
    const before = renders();
    transcript.apply(assistantEnd('A new answer'));
    registry.update(runs);
    assert.ok(renders() > before);
    assert.ok(visible(component.render(80), 'assistant: A new answer'));
  });

  it('unsubscribes on dispose', () => {
    const runs = [liveRun(transcriptOf([userEnd('q')]))];
    const { component, registry, renders } = viewer(runs);
    assert.equal(registry.listenerCount(), 1);
    component.dispose();
    assert.equal(registry.listenerCount(), 0);
    const before = renders();
    registry.update(runs);
    assert.equal(renders(), before);
  });
});

describe('transcript viewer scrolling', () => {
  const longRun = () => {
    const transcript = transcriptOf([userEnd(numbered(50)), assistantEnd('final answer')]);
    return { transcript, runs: [liveRun(transcript)] };
  };

  it('follows the end of the transcript', () => {
    const { component } = viewer(longRun().runs);
    const lines = component.render(80);
    assert.equal(component.following, true);
    assert.ok(visible(lines, 'final answer'));
    assert.ok(!endsLine(lines, 'user: line 1'));
  });

  it('stops following when scrolled up and resumes on End', () => {
    const { component } = viewer(longRun().runs);
    component.render(80);
    for (let i = 0; i < 3; i++) component.handleInput!(VIEWER_KEYS.up);
    assert.equal(component.following, false);
    assert.ok(!visible(component.render(80), 'final answer'));
    component.handleInput!(VIEWER_KEYS.end);
    assert.equal(component.following, true);
    assert.ok(visible(component.render(80), 'final answer'));
  });

  it('reaches the first line with PgUp and the last with PgDn', () => {
    const { component } = viewer(longRun().runs);
    component.render(80);
    for (let i = 0; i < 20; i++) component.handleInput!(VIEWER_KEYS.pageUp);
    const top = component.render(80);
    assert.ok(endsLine(top, 'user: line 1') && !visible(top, 'final answer'));
    for (let i = 0; i < 20; i++) component.handleInput!(VIEWER_KEYS.pageDown);
    assert.ok(visible(component.render(80), 'final answer'));
  });

  it('keeps the view in place when content arrives while scrolled up', () => {
    const { transcript, runs } = longRun();
    const { component, registry } = viewer(runs);
    component.render(80);
    for (let i = 0; i < 20; i++) component.handleInput!(VIEWER_KEYS.pageUp);
    const before = component.render(80);
    transcript.apply(assistantEnd('late answer'));
    registry.update(runs);
    const after = component.render(80);
    assert.deepEqual(after.slice(2, -2), before.slice(2, -2));
    assert.ok(!visible(after, 'late answer'));
  });

  it('shows content arriving while following', () => {
    const { transcript, runs } = longRun();
    const { component, registry } = viewer(runs);
    component.render(80);
    transcript.apply(assistantEnd('late answer'));
    registry.update(runs);
    assert.ok(visible(component.render(80), 'late answer'));
  });

  it('requests a render after a scroll key', () => {
    const { component, renders } = viewer(longRun().runs);
    component.render(80);
    const before = renders();
    component.handleInput!(VIEWER_KEYS.up);
    assert.ok(renders() > before);
  });
});

describe('transcript viewer keys', () => {
  const three = () => [
    liveRun(transcriptOf([userEnd('first prompt')]), { agentId: 'a1', description: 'first task' }),
    liveRun(transcriptOf([userEnd('second prompt')]), { agentId: 'a2', description: 'second task' }),
    liveRun(transcriptOf([userEnd('third prompt')]), { agentId: 'a3', description: 'third task' }),
  ];

  it('opens on the given run', () => {
    const { component } = viewer(three(), { agentId: 'a2' });
    assert.equal(component.agentId, 'a2');
    const lines = component.render(120);
    assert.match(lines[0]!, /second task/);
    assert.ok(visible(lines, 'user: second prompt'));
  });

  it('Left and Right move to the previous and next run without closing', () => {
    const { component, results, renders } = viewer(three(), { agentId: 'a2' });
    const before = renders();
    component.handleInput!(VIEWER_KEYS.right);
    assert.equal(component.agentId, 'a3');
    assert.ok(visible(component.render(120), 'user: third prompt'));
    assert.ok(!visible(component.render(120), 'user: second prompt'));
    component.handleInput!(VIEWER_KEYS.right);
    assert.equal(component.agentId, 'a3');
    component.handleInput!(VIEWER_KEYS.left);
    component.handleInput!(VIEWER_KEYS.left);
    component.handleInput!(VIEWER_KEYS.left);
    assert.equal(component.agentId, 'a1');
    assert.match(component.render(120)[0]!, /first task/);
    assert.ok(renders() > before);
    assert.deepEqual(results, []);
  });

  it('follows the new run after switching', () => {
    const runs = three();
    runs[2] = liveRun(transcriptOf([userEnd(numbered(50)), assistantEnd('third answer')]), { agentId: 'a3' });
    const { component } = viewer(runs, { agentId: 'a2' });
    component.render(80);
    component.handleInput!(VIEWER_KEYS.up);
    component.handleInput!(VIEWER_KEYS.right);
    assert.equal(component.following, true);
    assert.ok(visible(component.render(80), 'third answer'));
  });

  it('o toggles tool expansion', () => {
    const { component } = viewer([liveRun(transcriptOf(fixture('transcript-parallel-tools.jsonl')))], { rows: 30 });
    assert.ok(visible(component.render(120), 'tool bash done expanded=false'));
    component.handleInput!('o');
    assert.equal(component.toolsExpanded, true);
    assert.ok(visible(component.render(120), 'tool bash done expanded=true'));
    assert.ok(visible(component.render(120), 'tool read error expanded=true'));
    component.handleInput!('o');
    assert.equal(component.toolsExpanded, false);
    assert.ok(visible(component.render(120), 'tool bash done expanded=false'));
  });

  for (const state of ['queued', 'starting', 'running'] as const) {
    it(`x stops a ${state} run and keeps the viewer open`, () => {
      const { component, registry, results } = viewer([runView({ agentId: 'a1', state })]);
      component.handleInput!('x');
      assert.deepEqual(registry.stopped, ['a1']);
      assert.deepEqual(results, []);
    });
  }

  for (const state of ['completed', 'failed', 'stopped', 'interrupted'] as const) {
    it(`x does nothing on a ${state} run`, () => {
      const { component, registry } = viewer([runView({ agentId: 'a1', state, endedAt: NOW - 1_000 })]);
      component.handleInput!('x');
      assert.deepEqual(registry.stopped, []);
    });
  }

  it('x survives a rejected stop', async () => {
    const { component, registry } = viewer([runView({ agentId: 'a1', state: 'running' })]);
    registry.stop = () => Promise.reject(new Error('boom'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      component.handleInput!('x');
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it('Esc returns to the agents panel when opened from it, with the viewed run', () => {
    const { component, results } = viewer(three(), { agentId: 'a1', openedFromPanel: true });
    component.handleInput!(VIEWER_KEYS.right);
    component.handleInput!(VIEWER_KEYS.escape);
    assert.deepEqual(results, [{ backToPanel: true, agentId: 'a2' }]);
  });

  it('Esc returns to the editor otherwise', () => {
    const { component, results } = viewer(three(), { agentId: 'a3', openedFromPanel: false });
    component.handleInput!(VIEWER_KEYS.escape);
    assert.deepEqual(results, [{ backToPanel: false, agentId: 'a3' }]);
  });

  it('consumes every other key without acting on it', () => {
    const { component, registry, results } = viewer(three());
    for (const data of ['q', 'a', 'b', '\t', '\r', VIEWER_KEYS.home, '\x03', '\x1b[1;5A', 'é']) {
      assert.doesNotThrow(() => component.handleInput!(data));
    }
    assert.equal(component.agentId, 'a1');
    assert.deepEqual(registry.stopped, []);
    assert.deepEqual(results, []);
  });

  it('keeps working when the viewed run disappears from the registry', () => {
    const runs = three();
    const { component, registry } = viewer(runs, { agentId: 'a2' });
    registry.update([runs[0]!, runs[2]!]);
    assert.doesNotThrow(() => component.render(80));
    assert.doesNotThrow(() => component.handleInput!('x'));
    assert.doesNotThrow(() => component.handleInput!(VIEWER_KEYS.right));
    assert.deepEqual(registry.stopped, []);
  });
});

describe('transcript viewer session file', () => {
  const sessionFile = (content = 'RAW SESSION') => {
    const file = join(mkdtempSync(join(tmpdir(), 'subagents-viewer-')), 'child.jsonl');
    writeFileSync(file, content);
    return file;
  };

  const loaded = [
    { role: 'user', content: 'loaded question' },
    { role: 'assistant', content: [{ type: 'text', text: 'loaded answer' }] },
  ];

  it('loads a finished run whose transcript was released from its session file', async () => {
    const session = fakeSession(loaded);
    const run = liveRun(releasedTranscript(), { state: 'completed', endedAt: NOW, sessionFile: sessionFile() });
    const { component, renders } = viewer([run], { session });
    component.render(80);
    await until(() => visible(component.render(80), 'assistant: loaded answer'), 'session messages shown');
    assert.ok(visible(component.render(80), 'user: loaded question'));
    assert.deepEqual(session.parsed, ['RAW SESSION']);
    assert.ok(renders() > 0);
    component.render(80);
    component.render(80);
    assert.equal(session.parsed.length, 1);
  });

  it('does not read the session file of a transcript still in memory', async () => {
    const session = fakeSession(loaded);
    const run = liveRun(transcriptOf([userEnd('in memory question')]), {
      state: 'completed',
      endedAt: NOW,
      sessionFile: sessionFile(),
    });
    const { component } = viewer([run], { session });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(visible(component.render(80), 'user: in memory question'));
    assert.deepEqual(session.parsed, []);
  });

  it('does not read anything for a released run without a session file', async () => {
    const session = fakeSession(loaded);
    const run = liveRun(releasedTranscript(), { state: 'completed', endedAt: NOW, sessionFile: undefined });
    const { component } = viewer([run], { session });
    assert.doesNotThrow(() => component.render(80));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(session.parsed, []);
  });

  it('shows that the transcript could not be loaded, without writing to stdout or stderr', async () => {
    const run = liveRun(releasedTranscript(), {
      state: 'completed',
      endedAt: NOW,
      sessionFile: join(tmpdir(), 'subagents-viewer-missing', 'none.jsonl'),
    });
    // node --test reports through the child's stdout, so writes pass through and only viewer text is rejected.
    const writes: string[] = [];
    const stdout = process.stdout.write;
    const stderr = process.stderr.write;
    const capture = (original: typeof stdout, stream: NodeJS.WriteStream) =>
      ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1'));
        return (original as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
      }) as typeof stdout;
    process.stdout.write = capture(stdout, process.stdout);
    process.stderr.write = capture(stderr, process.stderr);
    try {
      const { component } = viewer([run]);
      component.render(80);
      await until(() => component.render(80).some((line) => /could not load/i.test(line)), 'load failure shown');
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
    const leaked = writes.filter((text) => /ENOENT|none\.jsonl|subagents-viewer-missing|could not load/i.test(text));
    assert.deepEqual(leaked, []);
  });

  it('loads the session file of a released run reached with Left or Right', async () => {
    const session = fakeSession(loaded);
    const runs = [
      liveRun(transcriptOf([userEnd('live question')]), { agentId: 'a1' }),
      liveRun(releasedTranscript(), { agentId: 'a2', state: 'completed', endedAt: NOW, sessionFile: sessionFile() }),
    ];
    const { component } = viewer(runs, { session, agentId: 'a1' });
    component.render(80);
    assert.deepEqual(session.parsed, []);
    component.handleInput!(VIEWER_KEYS.right);
    component.render(80);
    await until(() => visible(component.render(80), 'assistant: loaded answer'), 'session messages shown');
  });
});
