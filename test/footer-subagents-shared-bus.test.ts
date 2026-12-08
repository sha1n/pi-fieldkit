// The footer and the subagents extension loaded together on one `pi.events` bus, as pi loads them.
import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
// The footer loads first, with the footer harness's width-aware pi-tui stub; the subagents extension then loads
// with the index UI stubs, which are registered later and so win for the modules it imports.
import { FakeSession, flush, mountFooter } from './footer-harness.ts';
import { captureRegistrations, fakeEvents, fakePi } from './helpers/fake-pi.ts';
import { registerIndexUiStubs } from './subagents/fixtures/index-ui-stubs.ts';
import { asSpawn } from './subagents/fixtures/fake-child.ts';
import { sleep, waitFor } from './helpers/wait.ts';
import type { SubagentsExtensionDeps } from '../extensions/subagents/index.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const agentDir = mkdtempSync(join(tmpdir(), 'shared-bus-agent-dir-'));
process.env.PI_CODING_AGENT_DIR = agentDir;

registerIndexUiStubs();
const { createSubagentsExtension } = await import('../extensions/subagents/index.ts');
const { AGENTS_WIDGET_KEY } = await import('../extensions/subagents/ui/widget.ts');

const STUB = join(import.meta.dirname, 'subagents', 'fixtures', 'stub-child.mjs');
const WIDTH = 200;

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [agentDir];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.pid !== undefined && isAlive(child.pid)) process.kill(child.pid, 'SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

interface ToolResult {
  details?: { agentId?: string; status?: string };
}

interface AgentTool {
  execute(id: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: undefined, ctx: unknown): Promise<ToolResult>;
}

/** The subagents extension in TUI mode, recording its widget calls, on the given bus. */
function mountSubagents(events: ExtensionAPI['events']) {
  const cwd = mkdtempSync(join(tmpdir(), 'shared-bus-project-'));
  tempDirs.push(cwd);
  mkdirSync(join(cwd, '.pi', 'agents'), { recursive: true });
  const { tools, members } = captureRegistrations<{ tool: AgentTool }>();
  const widgetCalls: Array<{ key: string; content: unknown }> = [];
  const pids: number[] = [];
  let sessionId = 0;
  const { pi, emit } = fakePi({
    ...members,
    events,
    registerEntryRenderer() {},
    registerFlag() {},
    sendMessage() {},
    appendEntry() {},
    getSettings: () => ({}),
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => ['read', 'bash', 'Agent', 'SendMessage', 'TaskStop'],
    setActiveTools() {},
  });
  const ctx = {
    cwd,
    mode: 'tui',
    hasUI: true,
    ui: {
      theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t },
      notify() {},
      setStatus() {},
      setTitle() {},
      setWorkingMessage() {},
      setWidget(key: string, content: unknown) {
        widgetCalls.push({ key, content });
      },
      custom: () => Promise.resolve(undefined),
    },
    model: { provider: 'stub', id: 'parent-model' },
    isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => join(cwd, `main-session-${sessionId}.jsonl`),
      getSessionId: () => `0198c0de-1a2b-7c3d-8e4f-01234567890${sessionId}`,
      getSessionDir: () => cwd,
      getCwd: () => cwd,
      getEntries: () => [],
      getBranch: () => [],
    },
  };
  const deps = {
    env: { ...process.env, PI_SUBAGENT_DEPTH: undefined, STUB_SCENARIO: 'hang', STUB_OPTIONS: '{}' },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn: asSpawn((command: string, args: readonly string[], options: object) => {
      const proc = nodeSpawn(command, args, options);
      spawned.push(proc);
      if (proc.pid !== undefined) pids.push(proc.pid);
      return proc;
    }),
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
  } as SubagentsExtensionDeps;
  let started = false;
  const h = {
    widgetCalls,
    load: () => createSubagentsExtension(deps)(pi),
    start: async (reason: 'startup' | 'new') => {
      if (reason === 'new') sessionId++;
      await emit('session_start', { reason }, ctx);
      started = true;
    },
    shutdown: async () => {
      if (!started) return;
      started = false;
      await emit('session_shutdown', { reason: 'quit' }, ctx);
    },
    async startBackground(description: string) {
      const tool = tools.get('Agent');
      assert.ok(tool, 'Agent is registered');
      const result = await tool.execute(
        `call_${description}`,
        { description, prompt: 'p', subagent_type: 'general-purpose', run_in_background: true },
        new AbortController().signal,
        undefined,
        ctx,
      );
      assert.equal(typeof result.details?.agentId, 'string', JSON.stringify(result));
    },
    noProcess: () => waitFor(() => pids.every((pid) => !isAlive(pid)), 'no child process', { timeoutMs: 15_000 }),
    shownWidget: () => widgetCalls.some((call) => call.key === AGENTS_WIDGET_KEY && call.content !== undefined),
  };
  shutdowns.push(h.shutdown);
  return h;
}

/** Both extensions on one bus, loaded and started in `order`, as pi loads its extensions. */
async function mountBoth(order: 'footer-first' | 'subagents-first') {
  const events = fakeEvents();
  const subagents = mountSubagents(events);
  let footer: ReturnType<typeof mountFooter>;
  if (order === 'footer-first') {
    footer = mountFooter(new FakeSession(), undefined, undefined, events);
    subagents.load();
    await footer.start();
    await subagents.start('startup');
  } else {
    subagents.load();
    footer = mountFooter(new FakeSession(), undefined, undefined, events);
    await subagents.start('startup');
    await footer.start();
  }
  await flush();
  const text = () =>
    footer
      .render(WIDTH)
      .map((line) => stripVTControlCharacters(line))
      .join('\n');
  /** Ends the session in both extensions and starts a new one in load order, as `/new` does. */
  async function restart() {
    await subagents.shutdown();
    await footer.emit('session_shutdown', { reason: 'new' });
    if (order === 'footer-first') {
      await footer.start('new');
      await subagents.start('new');
    } else {
      await subagents.start('new');
      await footer.start('new');
    }
    await flush();
  }
  return { footer, subagents, text, restart };
}

for (const order of ['footer-first', 'subagents-first'] as const) {
  describe(`footer and subagents on one event bus, loaded ${order}`, () => {
    it('draws the runs in the footer tree and never sets the agents widget', async () => {
      const { subagents, text } = await mountBoth(order);
      await subagents.startBackground('Find auth code');
      await waitFor(() => text().includes('Find auth code'), 'the run in the footer');
      await sleep(1_200);
      assert.equal(subagents.shownWidget(), false, 'the widget was set while the footer hosts the runs');
      await subagents.shutdown();
      await subagents.noProcess();
    });

    it('draws the new session runs after a session restart, not the old session ones', async () => {
      const { subagents, text, restart } = await mountBoth(order);
      await subagents.startBackground('Old session task');
      await waitFor(() => text().includes('Old session task'), 'the old run in the footer');
      await restart();
      await subagents.startBackground('New session task');
      await waitFor(() => text().includes('New session task'), 'the new run in the footer', { timeoutMs: 5_000 });
      assert.doesNotMatch(text(), /Old session task/);
      await sleep(1_200);
      assert.equal(subagents.shownWidget(), false, 'the widget was set while the footer hosts the runs');
      await subagents.shutdown();
      await subagents.noProcess();
    });
  });
}
