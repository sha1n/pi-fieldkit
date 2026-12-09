import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MAX_OUTPUT_BYTES } from '../../extensions/subagents/output.ts';
import { createRegistry, type Registry, type RunView } from '../../extensions/subagents/registry.ts';
import { COALESCE_MS } from '../../extensions/subagents/ui/coalesce.ts';
import { createLiveRuns } from '../../extensions/subagents/ui/live-runs.ts';
import { fakeSpawner, waitFor, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { fakeKeybindings } from './fixtures/run-views.ts';
import { sleep } from '../helpers/wait.ts';

registerPiStubs();
const { createAgentsPanel } = await import('../../extensions/subagents/ui/panel.ts');

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** The final text of a terminal run whose output was released to stay within the budget. */
const RELEASED_OUTPUT_TEXT = '[output released from memory]';

const tempDirs: string[] = [];
const registries: Registry[] = [];
after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** `exitOnEof: false` keeps each child until the test exits it, so a run publishes, and releases older runs, only then. */
function harness({ exitOnEof = true } = {}): { registry: Registry; spawner: FakeSpawner } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-snapshot-release-')));
  tempDirs.push(dir);
  const spawner = fakeSpawner({ exitOnEof, sessionDir: dir });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({ systemPrompt: 'You are a test subagent.\n', buildLaunch: () => ({ command: 'fake-pi', args: [] }) }),
    runDefaults: {
      spawn: spawner.spawn,
      systemPromptDir: dir,
      sessionDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      stdinCloseGraceMs: exitOnEof ? 200 : 60_000,
      sigtermGraceMs: exitOnEof ? 200 : 60_000,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, spawner };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };

/** The child-supplied error of the `i`th run, at the run's reason cap. */
const diagnosticOf = (i: number) => `DIAGNOSTIC-${i}-`.padEnd(MAX_OUTPUT_BYTES, 'd');
/** The answer of the `i`th run; its first line becomes the run's activity. */
const answerOf = (i: number) => `ACTIVITY-${i}-`.padEnd(MAX_OUTPUT_BYTES, 'a');

/** Starts a background run whose child answers and ends its turn with an error; resolves once it is published. */
async function failedRun(h: ReturnType<typeof harness>, i: number): Promise<string> {
  const index = h.spawner.children.length;
  const { agentId } = h.registry.start({ type: 'general-purpose', description: `failing ${i}`, prompt: 'p', background: true });
  await waitFor(() => h.spawner.children[index]?.commands.some((command) => command.type === 'prompt') === true, `spawn ${index} prompted`);
  const child: FakeChild = h.spawner.children[index]!;
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: answerOf(i) }],
    usage,
    stopReason: 'error',
    errorMessage: diagnosticOf(i),
    timestamp: 1,
  };
  child.writeStdout(line({ type: 'agent_start' }));
  child.writeStdout(line({ type: 'turn_start' }));
  child.writeStdout(line({ type: 'message_start', message: { ...message, content: [], stopReason: 'pending' } }));
  child.writeStdout(line({ type: 'message_end', message }));
  child.writeStdout(line({ type: 'turn_end', message, toolResults: [] }));
  child.writeStdout(line({ type: 'agent_end', messages: [], willRetry: false }));
  child.settle();
  await waitFor(() => h.registry.get(agentId)?.state === 'failed', `${agentId} failed`);
  return agentId;
}

async function released(h: ReturnType<typeof harness>, agentId: string): Promise<boolean> {
  const outcome = await h.registry.wait(agentId);
  return outcome.kind === 'terminal' && outcome.summary.finalText === RELEASED_OUTPUT_TEXT;
}

async function collect(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

describe('the agents panel and widget keep no snapshot of a released run', () => {
  it('drops the reason and activity of runs the budget released, and still lists them with their status', async () => {
    const h = harness();
    const panel = createAgentsPanel({
      registry: h.registry,
      tui: { requestRender: () => {} },
      theme: plainTheme,
      keybindings: fakeKeybindings,
      now: () => Date.now(),
      done: () => {},
    });
    const widget = createLiveRuns({ registry: h.registry, now: () => Date.now(), onChange: () => {} });

    /** Every view the registry emitted for a run, held weakly; those taken before its release carry its output. */
    const emitted = new Map<string, WeakRef<RunView>[]>();
    /** The activity arrays of those views, which hold the answer's first line. */
    const activities = new Map<string, WeakRef<string[]>[]>();
    const unsubscribe = h.registry.subscribe((view) => {
      if (!emitted.has(view.agentId)) {
        emitted.set(view.agentId, []);
        activities.set(view.agentId, []);
      }
      emitted.get(view.agentId)!.push(new WeakRef(view));
      activities.get(view.agentId)!.push(new WeakRef(view.activity));
    });

    const ids: string[] = [];
    let withOutput: { views: WeakRef<RunView>[]; activities: WeakRef<string[]>[] } | undefined;
    for (let i = 0; i < 600 && !(ids.length > 0 && (await released(h, ids[0]!))); i++) {
      ids.push(await failedRun(h, i));
      if (i === 0) {
        assert.equal((await h.registry.wait(ids[0]!)).kind, 'terminal');
        const view = h.registry.get(ids[0]!)!;
        assert.equal(view.reason, diagnosticOf(0), 'the failed run reports the child diagnostic until it is released');
        assert.ok(
          view.activity.some((entry) => entry.startsWith('ACTIVITY-0-')),
          'the run shows its activity until it is released',
        );
        withOutput = { views: [...emitted.get(ids[0]!)!], activities: [...activities.get(ids[0]!)!] };
      }
    }
    assert.ok(await released(h, ids[0]!), 'the oldest failed run was released by the budget');
    const evicted: string[] = [];
    for (const agentId of ids) if (await released(h, agentId)) evicted.push(agentId);
    assert.ok(evicted.length > 0);
    unsubscribe();

    const lines = panel.render(200).map((text) => stripVTControlCharacters(text));
    for (const agentId of evicted) {
      const description = h.registry.get(agentId)!.description;
      assert.ok(
        lines.some((text) => text.includes(description) && text.includes('failed')),
        `the panel still lists ${description} as failed`,
      );
    }
    const shown = widget.runs();
    for (const agentId of evicted) {
      const row = shown.find((run) => run.agentId === agentId);
      assert.equal(row?.state, 'failed', `the widget still lists ${agentId} as failed`);
      assert.equal(row?.reason, undefined, `the widget's view of ${agentId} carries no reason`);
      assert.equal((row?.activity ?? []).length, 0, `the widget's view of ${agentId} carries no activity`);
    }
    const before = emitted.get(ids[0]!)!;
    emitted.clear();
    activities.clear();

    await collect();
    assert.ok(withOutput, 'the views of the first run were taken');
    const heldViews = withOutput.views.filter((ref) => {
      const view = ref.deref();
      return view !== undefined && (view.reason !== undefined || view.activity.length > 0);
    }).length;
    assert.equal(heldViews, 0, `views carrying the released run's reason or activity still held: ${heldViews}`);
    const heldActivities = withOutput.activities.filter((ref) => (ref.deref()?.length ?? 0) > 0).length;
    assert.equal(heldActivities, 0, `activity snapshots of the released run still held: ${heldActivities}`);
    assert.ok(before.length > 0);
    panel.dispose();
    widget.dispose();
  });

  it('refreshes the snapshots the widget and the panel last read when a run is released, without a redraw', async () => {
    // The first pass finds which run's publication releases the oldest run; the sizes are the same in the second pass.
    const probe = harness();
    const probeIds: string[] = [];
    for (let i = 0; i < 600 && !(probeIds.length > 0 && (await released(probe, probeIds[0]!))); i++) {
      probeIds.push(await failedRun(probe, i));
      assert.equal((await probe.registry.wait(probeIds.at(-1)!)).kind, 'terminal');
    }
    const releasing = probeIds.length - 1;
    assert.ok(releasing > 0 && (await released(probe, probeIds[0]!)), 'the probe found the releasing run');

    const h = harness({ exitOnEof: false });
    let panelRenders = 0;
    let widgetChanges = 0;
    const panel = createAgentsPanel({
      registry: h.registry,
      tui: { requestRender: () => void panelRenders++ },
      theme: plainTheme,
      keybindings: fakeKeybindings,
      now: () => Date.now(),
      done: () => {},
    });
    const widget = createLiveRuns({ registry: h.registry, now: () => Date.now(), onChange: () => void widgetChanges++ });
    const firstViews: WeakRef<RunView>[] = [];
    const firstActivities: WeakRef<string[]>[] = [];
    let first: string | undefined;
    const unsubscribe = h.registry.subscribe((view) => {
      if (view.agentId !== first) return;
      firstViews.push(new WeakRef(view));
      firstActivities.push(new WeakRef(view.activity));
    });

    const ids: string[] = [];
    for (let i = 0; i <= releasing; i++) {
      const { agentId, child } = await lingeringFailedRun(h, i, (id) => {
        if (i === 0) first = id;
      });
      ids.push(agentId);
      if (i === releasing) break;
      child.exit(0);
      assert.equal((await h.registry.wait(agentId)).kind, 'terminal');
    }
    assert.ok(!(await released(h, ids[0]!)), 'no run was released before the releasing run publishes');
    unsubscribe();

    // Both readers read their rows right before the release; the coalesced updates of the runs so far have run.
    await sleep(2.5 * COALESCE_MS);
    // The test keeps no reference to what the readers return.
    assert.ok(
      widget.runs().some((run) => run.agentId === ids[0] && run.reason === diagnosticOf(0)),
      'the widget shows the oldest run with its reason',
    );
    assert.ok(widget.selection().runs.length > 0);
    panel.render(200);
    const renders = panelRenders;
    const changes = widgetChanges;

    h.spawner.children[releasing]!.exit(0);
    assert.equal((await h.registry.wait(ids[releasing]!)).kind, 'terminal');
    assert.ok(await released(h, ids[0]!), 'publishing the releasing run released the oldest run');
    await sleep(3 * COALESCE_MS);
    assert.equal(widgetChanges, changes, 'the release changes no row the widget shows, so it requests no redraw');
    assert.equal(panelRenders, renders, 'the release changes no row the panel shows, so it requests no redraw');

    // Neither reader is read again before the check: what they hold is the snapshot they last read.
    await collect();
    const heldViews = firstViews.filter((ref) => {
      const view = ref.deref();
      return view !== undefined && (view.reason !== undefined || view.activity.length > 0);
    }).length;
    assert.equal(heldViews, 0, `views carrying the released run's reason or activity still held: ${heldViews}`);
    const heldActivities = firstActivities.filter((ref) => (ref.deref()?.length ?? 0) > 0).length;
    assert.equal(heldActivities, 0, `activity snapshots of the released run still held: ${heldActivities}`);

    const row = widget.runs().find((run) => run.agentId === ids[0]);
    assert.equal(row?.state, 'failed', 'the widget still lists the released run as failed');
    assert.equal(row?.reason, undefined);
    assert.equal((row?.activity ?? []).length, 0);
    for (const run of widget.selection().runs)
      assert.ok(run.agentId !== ids[0] || run.reason === undefined, 'the selection carries no released reason');
    panel.dispose();
    widget.dispose();
  });
});

/** `failedRun` on a harness whose children linger: resolves once the run failed, before it is published. */
async function lingeringFailedRun(
  h: ReturnType<typeof harness>,
  i: number,
  started: (agentId: string) => void,
): Promise<{ agentId: string; child: FakeChild }> {
  const index = h.spawner.children.length;
  const { agentId } = h.registry.start({ type: 'general-purpose', description: `failing ${i}`, prompt: 'p', background: true });
  started(agentId);
  await waitFor(() => h.spawner.children[index]?.commands.some((command) => command.type === 'prompt') === true, `spawn ${index} prompted`);
  const child = h.spawner.children[index]!;
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: answerOf(i) }],
    usage,
    stopReason: 'error',
    errorMessage: diagnosticOf(i),
    timestamp: 1,
  };
  child.writeStdout(line({ type: 'agent_start' }));
  child.writeStdout(line({ type: 'turn_start' }));
  child.writeStdout(line({ type: 'message_start', message: { ...message, content: [], stopReason: 'pending' } }));
  child.writeStdout(line({ type: 'message_end', message }));
  child.writeStdout(line({ type: 'turn_end', message, toolResults: [] }));
  child.writeStdout(line({ type: 'agent_end', messages: [], willRetry: false }));
  child.settle();
  await waitFor(() => h.registry.get(agentId)?.state === 'failed', `${agentId} failed`);
  return { agentId, child };
}
