import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { Notification, Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch } from '../../extensions/subagents/run.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { AgentToolDetails, SubagentTools } from '../../extensions/subagents/tools.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createRegistry } = await import('../../extensions/subagents/registry.ts');
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const spawned: ChildProcess[] = [];
const registries: Registry[] = [];
const tempDirs: string[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** Every definition runs the stub's `normal` scenario. */
const DEFINITIONS: AgentDefinition[] = [
  { name: 'explicit-foreground', description: 'd', systemPrompt: '', source: 'built-in', background: false },
  { name: 'unset', description: 'd', systemPrompt: '', source: 'built-in' } as AgentDefinition,
];

function harness(): { tools: SubagentTools; notifications: Notification[] } {
  const dir = mkdtempSync(join(tmpdir(), 'tools-background-precedence-'));
  tempDirs.push(dir);
  const notifications: Notification[] = [];
  const spawn = asSpawn((cmd: string, args: readonly string[], options: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, options);
    spawned.push(proc);
    return proc;
  });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: ({ agentId }) => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (): ChildLaunch => ({
        command: process.execPath,
        args: [STUB, '--scenario', 'normal'],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile: join(dir, `${agentId}.jsonl`) }) },
      }),
    }),
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: () => {},
    notify: (notification) => notifications.push(notification),
    isCurrent: () => true,
  });
  registries.push(registry);
  const settings = { ...DEFAULT_SETTINGS, defaultBackground: true };
  const tools = createSubagentTools({
    registry,
    definitions: () => DEFINITIONS,
    settings: () => settings,
    foregroundOnly: () => false,
  });
  return { tools, notifications };
}

async function callAgent(tools: SubagentTools, params: Record<string, unknown>): Promise<AgentToolDetails | undefined> {
  const execute = tools.agent.execute as unknown as (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ details: AgentToolDetails | undefined }>;
  const ctx = { cwd: import.meta.dirname, hasUI: false };
  return (await execute('call_1', params, new AbortController().signal, undefined, ctx)).details;
}

describe('run_in_background precedence under defaultBackground: true', () => {
  it('a definition with explicit background: false runs in the foreground', async () => {
    const { tools } = harness();
    const details = await callAgent(tools, { description: 'fg', prompt: 'p', subagent_type: 'explicit-foreground' });
    assert.equal(details?.background, false);
    assert.equal(details?.status, 'completed');
  });

  it('a definition without background takes the global default', async () => {
    const { tools, notifications } = harness();
    const details = await callAgent(tools, { description: 'bg', prompt: 'p', subagent_type: 'unset' });
    assert.equal(details?.background, true);
    await waitFor(() => notifications.length === 1, 'notification');
  });

  it('an explicit run_in_background: false in the call still wins', async () => {
    const { tools } = harness();
    const details = await callAgent(tools, { description: 'fg', prompt: 'p', subagent_type: 'unset', run_in_background: false });
    assert.equal(details?.background, false);
  });
});
