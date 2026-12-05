import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { createRegistry, type Notification, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput, RunState } from '../../extensions/subagents/run.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { stub } from '../helpers/stub.ts';
import { waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TURNS_CHILD = join(import.meta.dirname, 'fixtures', 'turns-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];
const DEFINITIONS: AgentDefinition[] = [
  { name: 'general-purpose', description: 'General.', systemPrompt: 'You are general.', source: 'built-in' },
];

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(
    registries.map((registry) =>
      within(
        Promise.resolve().then(() => registry.shutdown()),
        'shutdown',
        2_000,
      ),
    ),
  );
  for (const child of spawned) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function within<T>(promise: Promise<T>, what: string, timeoutMs = 3_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface HarnessOptions {
  maxConcurrent: number;
  /** Throws from buildLaunch on a resume, so the resume fails before its child starts. */
  failResumeLaunch?: boolean;
}

/** A real registry whose run `type` selects the child: `session` (settles) or `turns` (never settles). */
function harness(options: HarnessOptions) {
  const dir = mkdtempSync(join(tmpdir(), 'tools-resume-'));
  tempDirs.push(dir);
  const notifications: Notification[] = [];
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const spawn: SpawnFunction = (cmd, args, spawnOptions) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    return proc;
  };
  const registry = createRegistry({
    maxConcurrent: options.maxConcurrent,
    resolveChild: ({ agentId, type }) => ({
      systemPrompt: `You are a ${type} test subagent.\n`,
      buildLaunch: (input: LaunchInput): ChildLaunch => {
        launches.push({ agentId, input });
        if (options.failResumeLaunch && input.resumeSessionFile !== undefined) throw new Error('resume launch failed');
        return {
          command: process.execPath,
          args: [type === 'turns' ? TURNS_CHILD : SESSION_CHILD],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile: join(dir, `${agentId}.jsonl`) }) },
        };
      },
    }),
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      sessionDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: () => {},
    notify: (notification) => notifications.push(notification),
    isCurrent: () => true,
  });
  registries.push(registry);
  const tools = createSubagentTools({
    registry,
    definitions: () => DEFINITIONS,
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  return { registry, tools, notifications, launches };
}

type Harness = ReturnType<typeof harness>;

const toolContext = stub<ExtensionToolContext>('ctx');

const state = (h: Harness, agentId: string) => h.registry.get(agentId)?.state;
const isTerminal = (value: RunState | undefined) => TERMINAL.includes(value as RunState);

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

/** A finished agent with a session file, ready to resume. */
async function finishedAgent(h: Harness): Promise<string> {
  const agentId = h.registry.start({ type: 'session', description: 'finished', prompt: 'p' }).agentId;
  await within(h.registry.wait(agentId), 'first run');
  assert.equal(state(h, agentId), 'completed');
  return agentId;
}

/** A run that never settles, holding a slot until stopped. */
async function slotHolder(h: Harness): Promise<string> {
  const agentId = h.registry.start({ type: 'turns', description: 'holds the slot', prompt: 'p' }).agentId;
  await waitFor(() => state(h, agentId) === 'running', 'slot holder running');
  return agentId;
}

function assertBackgroundStarted(result: Awaited<ReturnType<Harness['tools']['sendMessage']['execute']>>, agentId: string): void {
  assert.notEqual(result.isError, true, textOf(result));
  assert.match(textOf(result), new RegExp(`Started agent ${agentId} .* in the background`));
}

/** The background resume's outcome reaches the main agent as exactly one notification, and nothing else does. */
async function assertSoleNotification(h: Harness, agentId: string, status: RunState): Promise<void> {
  await waitFor(() => h.notifications.length > 0, 'notification');
  assert.equal(h.notifications.length, 1, h.notifications.map((n) => n.content).join('\n---\n'));
  const [notification] = h.notifications;
  assert.equal(notification.summary.agentId, agentId);
  assert.equal(notification.summary.status, status);
  assert.match(notification.content, /^<task-notification>/);
  assert.match(notification.content, new RegExp(`<agent_id>${agentId}</agent_id>`));
  assert.match(notification.content, new RegExp(`<status>${status}</status>`));
}

describe('SendMessage resume of a finished agent', () => {
  it('a background resume returns the background-started result at once while every slot is taken', async () => {
    const h = harness({ maxConcurrent: 1 });
    const resumed = await finishedAgent(h);
    const blocker = await slotHolder(h);

    const call = h.tools.sendMessage.execute(
      'call',
      { to: resumed, message: 'more', run_in_background: true },
      undefined,
      undefined,
      toolContext,
    );
    call.catch(() => {});
    try {
      const result = await within(call, 'background resume tool result', 1_000);
      assert.notEqual(result.isError, true, textOf(result));
      assert.match(textOf(result), new RegExp(resumed));
      assert.equal(state(h, resumed), 'queued');
    } finally {
      await h.registry.stop(blocker);
      await within(call, 'background resume settles after the slot frees').catch(() => {});
      await waitFor(() => isTerminal(state(h, resumed)), 'resume terminal');
    }
  });

  it('aborting the caller signal while a foreground resume is queued settles the call and never launches the resume', async () => {
    const h = harness({ maxConcurrent: 1 });
    const resumed = await finishedAgent(h);
    const blocker = await slotHolder(h);
    const controller = new AbortController();

    const call = h.tools.sendMessage.execute('call', { to: resumed, message: 'more' }, controller.signal, undefined, toolContext);
    call.catch(() => {});
    try {
      await waitFor(() => state(h, resumed) === 'queued', 'resume queued');
      controller.abort();
      await within(call, 'foreground resume settles after the abort', 1_000);
      assert.ok(isTerminal(state(h, resumed)), `resume state after the abort: ${state(h, resumed)}`);
      assert.equal(h.launches.filter((launch) => launch.agentId === resumed).length, 1, 'the resume was launched');
    } finally {
      await h.registry.stop(blocker);
      await within(call, 'foreground resume settles after the slot frees').catch(() => {});
      await waitFor(() => isTerminal(state(h, resumed)), 'resume terminal');
    }
  });

  it('a background resume that fails to launch reports through exactly one channel', async () => {
    const h = harness({ maxConcurrent: 1, failResumeLaunch: true });
    const resumed = await finishedAgent(h);

    const result = await within(
      h.tools.sendMessage.execute('call', { to: resumed, message: 'more', run_in_background: true }, undefined, undefined, toolContext),
      'background resume tool result',
    );
    await waitFor(() => state(h, resumed) === 'failed', 'resume failed');
    assertBackgroundStarted(result, resumed);
    await assertSoleNotification(h, resumed, 'failed');
  });

  it('a background resume stopped while queued reports through exactly one channel', async () => {
    const h = harness({ maxConcurrent: 1 });
    const resumed = await finishedAgent(h);
    const blocker = await slotHolder(h);

    const call = h.tools.sendMessage.execute(
      'call',
      { to: resumed, message: 'more', run_in_background: true },
      undefined,
      undefined,
      toolContext,
    );
    try {
      await waitFor(() => state(h, resumed) === 'queued', 'resume queued');
      await h.registry.stop(resumed);
      const result = await within(call, 'background resume tool result');
      assertBackgroundStarted(result, resumed);
      await assertSoleNotification(h, resumed, 'stopped');
    } finally {
      await h.registry.stop(blocker);
    }
  });
});
