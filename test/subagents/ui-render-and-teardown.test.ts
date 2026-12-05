import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript } from '../../extensions/subagents/transcript.ts';
import type { AgentToolDetails } from '../../extensions/subagents/tools.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeKeybindings, fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');
const { createAgentsPanel } = await import('../../extensions/subagents/ui/panel.ts');
const render = (await import('../../extensions/subagents/ui/render.ts')) as Record<string, any>;
const { ToolExecutionComponent } = await importStub<{
  ToolExecutionComponent: { prototype: Record<string, (...args: unknown[]) => unknown> };
}>('@earendil-works/pi-coding-agent');
const { Markdown } = await importStub<{ Markdown: new (...args: unknown[]) => unknown }>('@earendil-works/pi-tui');

type Listener = (view: RunView) => void;

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** A registry that keeps every listener, as one delivering an event queued before unsubscribe would. */
function leakyRegistry(runs: RunView[]) {
  const base = fakeRegistry(runs);
  const listeners: Listener[] = [];
  return {
    ...base,
    get: (agentId: string) => base.list().find((run) => run.agentId === agentId),
    subscribe(listener: Listener) {
      listeners.push(listener);
      return base.subscribe(listener);
    },
    emitToAll: () => {
      for (const listener of listeners) listener(base.list()[0]!);
    },
  };
}

function counterTui(rows = 20) {
  let renders = 0;
  return { tui: { requestRender: () => void renders++, terminal: { rows } }, renders: () => renders };
}

function makeViewer(registry: ReturnType<typeof leakyRegistry>, extra: Record<string, unknown> = {}) {
  const { tui, renders } = counterTui();
  const component = createTranscriptViewer({
    registry,
    agentId: registry.list()[0]!.agentId,
    tui,
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: '/work',
    openedFromPanel: false,
    now: () => NOW,
    session: {
      parseSessionEntries: () => [],
      buildSessionContext: () => ({ messages: [{ role: 'user', content: 'loaded' }] }),
    },
    done: () => {},
    ...extra,
  } as Parameters<typeof createTranscriptViewer>[0]);
  return { component, renders };
}

function makePanel(registry: ReturnType<typeof leakyRegistry>, extra: Record<string, unknown> = {}) {
  const { tui, renders } = counterTui();
  const component = createAgentsPanel({
    registry,
    tui,
    theme: plainTheme,
    keybindings: fakeKeybindings,
    now: () => NOW,
    done: () => {},
    ...extra,
  } as Parameters<typeof createAgentsPanel>[0]);
  return { component, renders };
}

function releasedRun(): RunView {
  const transcript = createTranscript();
  transcript.apply({ type: 'message_end', message: { role: 'user', content: 'q' } });
  transcript.release();
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-ui-render-')), 'child.jsonl');
  writeFileSync(file, 'RAW');
  return { ...runView({ state: 'completed', endedAt: NOW, sessionFile: file }), transcript };
}

// Finding 1: pi's ToolExecutionComponent.updateArgs and setArgsComplete each call ui.requestRender.
describe('viewer tool components', () => {
  function countToolUpdates() {
    const counts = { updateArgs: 0, setArgsComplete: 0 };
    const proto = ToolExecutionComponent.prototype;
    const original = { updateArgs: proto.updateArgs!, setArgsComplete: proto.setArgsComplete! };
    proto.updateArgs = function (...args) {
      counts.updateArgs++;
      return original.updateArgs.apply(this, args);
    };
    proto.setArgsComplete = function (...args) {
      counts.setArgsComplete++;
      return original.setArgsComplete.apply(this, args);
    };
    return { counts, restore: () => Object.assign(proto, original) };
  }

  const streamingCall = (args: unknown) => ({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 't1', name: 'read', arguments: args }],
  });

  it('does not update tool components on a render where nothing changed', () => {
    const { counts, restore } = countToolUpdates();
    try {
      const run = runView();
      (run.transcript as { streaming: unknown }).streaming = streamingCall({ path: 'a' });
      const { component } = makeViewer(leakyRegistry([run]));
      component.render(80);
      const after = { ...counts };
      component.render(80);
      component.render(80);
      assert.deepEqual(counts, after, 'unchanged renders must not call updateArgs or setArgsComplete');
    } finally {
      restore();
    }
  });

  it('updates arguments when they change and completes them once', () => {
    const { counts, restore } = countToolUpdates();
    try {
      const run = runView();
      const transcript = run.transcript as { streaming: unknown; messages: unknown[] };
      transcript.streaming = streamingCall({ path: 'a' });
      const { component } = makeViewer(leakyRegistry([run]));
      component.render(80);
      const before = counts.updateArgs;
      transcript.streaming = streamingCall({ path: 'ab' });
      component.render(80);
      assert.equal(counts.updateArgs, before + 1);
      transcript.streaming = undefined;
      transcript.messages = [streamingCall({ path: 'ab' })];
      component.render(80);
      component.render(80);
      assert.equal(counts.setArgsComplete, 1);
    } finally {
      restore();
    }
  });
});

// Finding 2 (Invariant 4): components stop touching the UI once disposed or their generation ends.
describe('panel and viewer after teardown', () => {
  it('panel ignores a registry event delivered after dispose', () => {
    const registry = leakyRegistry([runView()]);
    const { component, renders } = makePanel(registry);
    component.dispose();
    const before = renders();
    registry.emitToAll();
    assert.equal(renders(), before);
  });

  it('panel unsubscribes and ignores events once the generation signal aborts', () => {
    const registry = leakyRegistry([runView()]);
    const controller = new AbortController();
    const { renders } = makePanel(registry, { signal: controller.signal });
    controller.abort();
    assert.equal(registry.listenerCount(), 0);
    const before = renders();
    registry.emitToAll();
    assert.equal(renders(), before);
  });

  it('viewer ignores a registry event delivered after dispose', () => {
    const registry = leakyRegistry([runView()]);
    const { component, renders } = makeViewer(registry);
    component.dispose();
    const before = renders();
    registry.emitToAll();
    assert.equal(renders(), before);
  });

  it('viewer unsubscribes and ignores events once the generation signal aborts', () => {
    const registry = leakyRegistry([runView()]);
    const controller = new AbortController();
    const { renders } = makeViewer(registry, { signal: controller.signal });
    controller.abort();
    assert.equal(registry.listenerCount(), 0);
    const before = renders();
    registry.emitToAll();
    assert.equal(renders(), before);
  });

  it('viewer ignores a session read that completes after dispose', async () => {
    const { component, renders } = makeViewer(leakyRegistry([releasedRun()]));
    component.render(80);
    component.dispose();
    const before = renders();
    await tick();
    assert.equal(renders(), before);
  });

  it('viewer ignores a session read that completes after the generation signal aborts', async () => {
    const controller = new AbortController();
    const { component, renders } = makeViewer(leakyRegistry([releasedRun()]), { signal: controller.signal });
    component.render(80);
    controller.abort();
    const before = renders();
    await tick();
    assert.equal(renders(), before);
  });
});

// Finding 9: the read continuation must not leave a rejected promise behind.
describe('viewer session read errors', () => {
  it('does not produce an unhandled rejection when requestRender throws after a read', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => void rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      const { component } = makeViewer(leakyRegistry([releasedRun()]), {
        tui: {
          requestRender: () => {
            throw new Error('render failed');
          },
          terminal: { rows: 20 },
        },
      });
      component.render(80);
      await tick(50);
      assert.deepEqual(rejections, []);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

// Finding 5: the completion notification renderer lives in ui/render.ts.
describe('renderNotificationMessage', () => {
  const details = (description = 'Find auth code') => ({
    agentId: '7f3a9c',
    type: 'explore',
    description,
    status: 'completed',
    turns: 14,
    tokens: 81_000,
    cost: 0.21,
    sessionFile: '/s/7f3a9c.jsonl',
  });
  const content = (result: string) =>
    `<task-notification>\n<agent_id>7f3a9c</agent_id>\n<result>${result}</result>\n<usage>14 turns, 81k tokens, $0.21</usage>\n</task-notification>`;
  const draw = (message: unknown, expanded: boolean): string[] => {
    assert.equal(typeof render.renderNotificationMessage, 'function', 'ui/render.ts exports renderNotificationMessage');
    const component = render.renderNotificationMessage(message, { expanded }, plainTheme);
    return component.render(200);
  };

  it('draws the collapsed notification as one line', () => {
    assert.deepEqual(draw({ content: content('done'), details: details() }, false), ['✓ explore · Find auth code · 14 turns']);
  });

  it('flattens a multiline description into the one collapsed line', () => {
    assert.deepEqual(draw({ content: content('done'), details: details('Find auth\ncode') }, false), [
      '✓ explore · Find auth code · 14 turns',
    ]);
  });

  it('decodes the XML entities of the result exactly once when expanded', () => {
    const lines = draw({ content: content('a &lt; b &amp;&amp; c &gt; d; literal &amp;lt;'), details: details() }, true);
    assert.ok(lines.includes('a < b && c > d; literal &lt;'), lines.join('\n'));
  });

  it('draws nothing without details', () => {
    assert.equal(typeof render.renderNotificationMessage, 'function', 'ui/render.ts exports renderNotificationMessage');
    assert.equal(
      render.renderNotificationMessage({ content: content('x'), details: undefined }, { expanded: false }, plainTheme),
      undefined,
    );
  });
});

// Finding 8: design "Tool row": expanded finished results show the full result as Markdown.
describe('expanded finished Agent results', () => {
  const finished = (status: AgentToolDetails['status']): AgentToolDetails => ({
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status,
    background: false,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    model: 'stub/model',
    sessionFile: '/s.jsonl',
    startedAt: NOW - 1_000,
    endedAt: NOW,
    activity: [],
    toolCalls: 0,
  });

  for (const status of ['failed', 'stopped', 'interrupted'] as const) {
    it(`draws the ${status} result as Markdown`, () => {
      const container = render.renderAgentResult(
        { details: finished(status), text: '# Partial\n- item', isPartial: false, expanded: true, viewerHint: 'hint', now: NOW },
        plainTheme,
      ) as { children: unknown[] };
      assert.ok(
        container.children.some((child) => child instanceof Markdown),
        `${status} result is not Markdown`,
      );
    });
  }
});

// Finding 11: one compactCount shared by render, panel, and viewer.
describe('compactCount', () => {
  it('is exported from ui/format.ts and abbreviates thousands and millions', async () => {
    const { compactCount } = (await import('../../extensions/subagents/ui/format.ts')) as {
      compactCount: (n: number) => string;
    };
    assert.deepEqual([0, 999, 1_000, 31_400, 1_500_000].map(compactCount), ['0', '999', '1.0k', '31k', '1.5M']);
  });
});
