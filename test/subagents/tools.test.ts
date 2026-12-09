import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { formatBackgroundStarted, formatRunResult, type RunSummary } from '../../extensions/subagents/output.ts';
import type { Notification, Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput, RunState } from '../../extensions/subagents/run.ts';
import { DEFAULT_SETTINGS, type SubagentsSettings } from '../../extensions/subagents/settings.ts';
import { formatToolActivity } from '../../extensions/subagents/transcript.ts';
import type { AgentToolDetails, SubagentTools, SubagentToolsOptions } from '../../extensions/subagents/tools.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { stub } from '../helpers/stub.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createRegistry } = await import('../../extensions/subagents/registry.ts');
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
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

function definition(name: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name,
    description: `The ${name} test agent.`,
    systemPrompt: '',
    source: 'built-in',
    ...overrides,
  };
}

/**
 * The run `type` selects the child: `session` is session-child.mjs, `general-purpose`
 * is the stub's `normal` scenario, any other type is a stub-child.mjs scenario of the same name.
 */
const DEFINITIONS: AgentDefinition[] = [
  definition('general-purpose'),
  definition('session'),
  definition('normal'),
  definition('hang'),
  definition('early-exit'),
  definition('bg-default', { background: true }),
];

interface HarnessOptions {
  definitions?: AgentDefinition[];
  settings?: Partial<SubagentsSettings>;
  foregroundOnly?: boolean;
  stubOptions?: Record<string, unknown>;
}

interface Harness {
  tools: SubagentTools;
  registry: Registry;
  notifications: Notification[];
  launches: Array<{ agentId: string; input: LaunchInput }>;
  pids: number[];
  recordFile: string;
  sessionFile: (agentId: string) => string;
  received: () => Array<Record<string, unknown>>;
}

function harness(options: HarnessOptions = {}): Harness {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tools-test-')));
  tempDirs.push(dir);
  const recordFile = join(dir, 'received.jsonl');
  const notifications: Notification[] = [];
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const pids: number[] = [];
  const sessionFile = (agentId: string) => join(dir, `${agentId}.jsonl`);
  const spawn = asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: ({ agentId, type }) => ({
      systemPrompt: `You are a ${type} test subagent.\n`,
      buildLaunch: (input: LaunchInput): ChildLaunch => {
        launches.push({ agentId, input });
        const scenario = type === 'general-purpose' || type === 'bg-default' ? 'normal' : type;
        const script = type === 'session' ? [SESSION_CHILD] : [STUB, '--scenario', scenario];
        const stubOptions = { sessionFile: existingFile(sessionFile(agentId)), recordFile, ...options.stubOptions };
        return {
          command: process.execPath,
          args: script,
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: JSON.stringify(stubOptions) },
        };
      },
    }),
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      sessionDir: dir,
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
  const settings: SubagentsSettings = { ...DEFAULT_SETTINGS, ...options.settings };
  const definitions = options.definitions ?? DEFINITIONS;
  const toolsOptions: SubagentToolsOptions = {
    registry,
    definitions: () => definitions,
    settings: () => settings,
    foregroundOnly: () => options.foregroundOnly ?? false,
  };
  const tools = createSubagentTools(toolsOptions);
  const received = () => {
    let text = '';
    try {
      text = readFileSync(recordFile, 'utf8');
    } catch {
      return [];
    }
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { received?: Record<string, unknown> })
      .flatMap((entry) => (entry.received ? [entry.received] : []));
  };
  return { tools, registry, notifications, launches, pids, recordFile, sessionFile, received };
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details: AgentToolDetails | undefined;
  isError?: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { total: number };
  };
}

type Tool = SubagentTools['agent'];

type ToolContext = Parameters<Tool['execute']>[4];
const STUB_MODEL = stub<ReturnType<ToolContext['modelRegistry']['getAvailable']>[number]>('stub/model', {
  provider: 'stub',
  id: 'model',
});
const fakeCtx = stub<ToolContext>('ctx', {
  cwd: import.meta.dirname,
  mode: 'print',
  hasUI: false,
  model: STUB_MODEL,
  modelRegistry: stub<ToolContext['modelRegistry']>('modelRegistry', { getAvailable: () => [STUB_MODEL], getAll: () => [STUB_MODEL] }),
});

let callCounter = 0;

async function call(
  tool: Tool | SubagentTools['sendMessage'] | SubagentTools['taskStop'],
  params: Record<string, unknown>,
  options: { signal?: AbortSignal; onUpdate?: (partial: ToolResult) => void } = {},
): Promise<ToolResult> {
  const execute = tool.execute as unknown as (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
  return execute(`call_${++callCounter}`, params, options.signal ?? new AbortController().signal, options.onUpdate, fakeCtx);
}

const textOf = (result: ToolResult) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

const state = (h: Harness, agentId: string) => h.registry.get(agentId)?.state;

const waitForState = (h: Harness, agentId: string, wanted: RunState) => waitFor(() => state(h, agentId) === wanted, `${agentId} ${wanted}`);

async function waitNoProcess(h: Harness): Promise<void> {
  await waitFor(() => h.pids.every((pid) => !isAlive(pid)), 'no child process');
}

function agentIdOf(result: ToolResult): string {
  const agentId = result.details?.agentId;
  assert.equal(typeof agentId, 'string', 'details.agentId');
  return agentId as string;
}

/** Starts a background `hang` run through the Agent tool and waits until it runs. */
async function startHanging(h: Harness): Promise<string> {
  const result = await call(h.tools.agent, {
    description: 'Hang around',
    prompt: 'wait',
    subagent_type: 'hang',
    run_in_background: true,
  });
  const agentId = agentIdOf(result);
  await waitForState(h, agentId, 'running');
  return agentId;
}

function schemaOf(tool: { parameters: unknown }) {
  const schema = tool.parameters as {
    type?: string;
    properties: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
  return {
    type: schema.type,
    properties: schema.properties,
    required: [...(schema.required ?? [])].sort(),
    names: Object.keys(schema.properties).sort(),
  };
}

describe('tool definitions', () => {
  it('names the three tools as in Claude Code', () => {
    const { tools } = harness();
    assert.equal(tools.agent.name, 'Agent');
    assert.equal(tools.sendMessage.name, 'SendMessage');
    assert.equal(tools.taskStop.name, 'TaskStop');
    for (const tool of [tools.agent, tools.sendMessage, tools.taskStop]) {
      assert.equal(typeof tool.label, 'string');
      assert.ok(tool.label.length > 0);
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 0);
      assert.equal(typeof tool.execute, 'function');
    }
  });

  it('Agent takes description, prompt, subagent_type, run_in_background, and model', () => {
    const schema = schemaOf(harness().tools.agent);
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.names, ['description', 'model', 'prompt', 'run_in_background', 'subagent_type']);
    assert.deepEqual(schema.required, ['description', 'prompt']);
    assert.equal(schema.properties.description.type, 'string');
    assert.equal(schema.properties.prompt.type, 'string');
    assert.equal(schema.properties.subagent_type.type, 'string');
    assert.equal(schema.properties.run_in_background.type, 'boolean');
    assert.equal(schema.properties.model.type, 'string');
    for (const name of schema.names) {
      assert.ok(schema.properties[name].description, `${name} has a description`);
    }
  });

  it('SendMessage takes to, message, and run_in_background', () => {
    const schema = schemaOf(harness().tools.sendMessage);
    assert.deepEqual(schema.names, ['message', 'run_in_background', 'to']);
    assert.deepEqual(schema.required, ['message', 'to']);
    assert.equal(schema.properties.to.type, 'string');
    assert.equal(schema.properties.message.type, 'string');
    assert.equal(schema.properties.run_in_background.type, 'boolean');
  });

  it('TaskStop takes task_id', () => {
    const schema = schemaOf(harness().tools.taskStop);
    assert.deepEqual(schema.names, ['task_id']);
    assert.deepEqual(schema.required, ['task_id']);
    assert.equal(schema.properties.task_id.type, 'string');
  });

  it('Agent runs in parallel with other calls of the same message', () => {
    const { tools } = harness();
    assert.notEqual((tools.agent as { executionMode?: string }).executionMode, 'sequential');
  });

  it('Agent has a prompt snippet and guidelines that name a tool and list the agent types', () => {
    const { tools } = harness();
    const snippet = (tools.agent as { promptSnippet?: string }).promptSnippet;
    assert.equal(typeof snippet, 'string');
    assert.ok((snippet as string).trim().length > 0);
    const guidelines = (tools.agent as { promptGuidelines?: string[] }).promptGuidelines;
    assert.ok(Array.isArray(guidelines) && guidelines.length > 0);
    for (const guideline of guidelines) {
      assert.match(guideline, /\b(Agent|SendMessage|TaskStop)\b/, `guideline names its tool: ${guideline}`);
    }
    const all = guidelines.join('\n');
    for (const def of DEFINITIONS) {
      assert.ok(all.includes(def.name), `lists ${def.name}`);
      assert.ok(all.includes(def.description), `describes ${def.name}`);
    }
    assert.match(all, /self-contained/i);
    assert.match(all, /background/i);
  });

  it('the agent type list follows the definitions the tools are built with', () => {
    const { tools } = harness({ definitions: [definition('general-purpose'), definition('reviewer')] });
    const all = ((tools.agent as { promptGuidelines?: string[] }).promptGuidelines ?? []).join('\n');
    assert.ok(all.includes('reviewer'));
    assert.ok(!all.includes('bg-default'));
  });

  it('Agent reuses the preview of an error when pi wraps the same content afresh', () => {
    const { tools } = harness();
    type RenderResult = (result: unknown, options: unknown, theme: unknown, context: unknown) => { render(width: number): string[] };
    const renderResult = (tools.agent as unknown as { renderResult: RenderResult }).renderResult;
    const text = Array.from({ length: 50_000 }, (_, i) => `line ${i}`).join('\n');
    // pi builds `{ content, details }` anew on every render, around the content of the stored result.
    const content = [{ type: 'text', text }];
    const draw = () =>
      renderResult({ content, details: undefined }, { expanded: false, isPartial: false }, plainTheme, { args: {}, state: {} });
    assert.ok(draw().render(200).join('\n').includes('… 49995 more lines'));
    const { indexOf } = String.prototype;
    let scanned = 0;
    String.prototype.indexOf = function (this: string, ...args: [string, number?]) {
      const at = indexOf.apply(this, args);
      scanned += at === -1 ? this.length - (args[1] ?? 0) : at - (args[1] ?? 0) + 1;
      return at;
    };
    try {
      draw();
      draw();
    } finally {
      String.prototype.indexOf = indexOf;
    }
    assert.ok(scanned < 1024, `redraws scanned ${scanned} code units`);
  });

  it('Agent renders its tool row', () => {
    const { tools } = harness();
    const agent = tools.agent as unknown as {
      renderCall?: (args: unknown, theme: unknown, context: unknown) => { render(width: number): string[] };
      renderResult?: unknown;
    };
    assert.equal(typeof agent.renderCall, 'function');
    assert.equal(typeof agent.renderResult, 'function');
    const args = { description: 'Find auth code', prompt: 'p', subagent_type: 'explore' };
    const context = {
      args,
      state: {},
      lastComponent: undefined,
      invalidate: () => {},
      toolCallId: 'call_1',
      cwd: import.meta.dirname,
      executionStarted: false,
      argsComplete: true,
      isPartial: true,
      expanded: false,
      showImages: false,
      isError: false,
      keyText: () => '',
      keyHint: (_id: string, description: string) => description,
    };
    const component = agent.renderCall!(args, plainTheme, context);
    assert.ok(component.render(200).join('\n').includes('Agent explore · Find auth code'));
  });
});

describe('Agent foreground', () => {
  it('returns the formatted result with details and the summed usage', async () => {
    const h = harness();
    const result = await call(h.tools.agent, {
      description: 'Do the thing',
      prompt: 'do it',
      subagent_type: 'session',
      model: 'stub/model',
    });
    assert.notEqual(result.isError, true);
    const details = result.details as AgentToolDetails;
    const agentId = agentIdOf(result);
    assert.match(agentId, /^[0-9a-f]{6}$/);
    const summary: RunSummary = {
      agentId,
      type: 'session',
      description: 'Do the thing',
      status: 'completed',
      turns: 1,
      tokens: 10,
      cost: 0,
      finalText: 'answer: do it',
      sessionFile: h.sessionFile(agentId),
    };
    assert.equal(textOf(result), formatRunResult(summary).text);

    assert.equal(details.type, 'session');
    assert.equal(details.description, 'Do the thing');
    assert.equal(details.status, 'completed');
    assert.equal(details.background, false);
    assert.equal(details.turns, 1);
    assert.equal(details.model, 'stub/model');
    assert.equal(details.sessionFile, h.sessionFile(agentId));
    assert.equal(details.usage.input, 7);
    assert.equal(details.usage.output, 3);
    assert.equal(typeof details.startedAt, 'number');
    assert.equal(typeof details.endedAt, 'number');
    assert.ok((details.endedAt as number) >= (details.startedAt as number));

    assert.ok(result.usage, 'usage is reported to pi');
    assert.equal(result.usage.input, 7);
    assert.equal(result.usage.output, 3);
    assert.equal(result.usage.totalTokens, 10);
    assert.equal(result.usage.cost.total, 0);

    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });

  it('defaults subagent_type to general-purpose', async () => {
    const h = harness();
    const result = await call(h.tools.agent, { description: 'Default type', prompt: 'p' });
    assert.notEqual(result.isError, true);
    assert.equal(result.details?.type, 'general-purpose');
    assert.equal(result.details?.status, 'completed');
    assert.ok(
      textOf(result).startsWith(`Result of agent ${agentIdOf(result)} (general-purpose):\n<result>\nstub final answer`),
      textOf(result),
    );
    await waitNoProcess(h);
  });

  it('reports progress through onUpdate while the run is active', async () => {
    const h = harness({ stubOptions: { eventDelayMs: 20 } });
    const updates: ToolResult[] = [];
    const result = await call(
      h.tools.agent,
      { description: 'Progress', prompt: 'p', subagent_type: 'normal' },
      { onUpdate: (partial) => updates.push(structuredClone(partial)) },
    );
    const agentId = agentIdOf(result);
    assert.ok(updates.length > 0, 'onUpdate was called');
    for (const update of updates) {
      assert.ok(Array.isArray(update.content), 'partial results carry content');
      assert.equal(update.details?.agentId, agentId);
      assert.equal(update.details?.type, 'normal');
      assert.equal(update.details?.description, 'Progress');
    }
    const readLine = formatToolActivity('read', { path: 'README.md' });
    const withTool = updates.find((update) => update.details?.activity?.includes(readLine));
    assert.ok(withTool, `an update shows the activity line "${readLine}"`);
    assert.ok((withTool.details?.toolCalls ?? 0) >= 1);
    assert.ok(updates.some((update) => !TERMINAL.includes(update.details?.status as RunState)));
    await waitNoProcess(h);
  });

  it('Esc stops the run and returns an error result with what it produced so far', async () => {
    const h = harness();
    const controller = new AbortController();
    const pending = call(h.tools.agent, { description: 'Esc me', prompt: 'p', subagent_type: 'hang' }, { signal: controller.signal });
    await waitFor(() => h.registry.list().some((view) => view.state === 'running'), 'run running');
    controller.abort();
    const result = await pending;
    const agentId = agentIdOf(result);
    assert.equal(result.isError, true);
    assert.equal(result.details?.status, 'stopped');
    assert.equal(state(h, agentId), 'stopped');
    assert.ok(textOf(result).includes(`agent_id: ${agentId} (hang, stopped`));
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });

  it('a failed run is an error result with the stderr tail', async () => {
    const h = harness();
    const result = await call(h.tools.agent, { description: 'Fail', prompt: 'p', subagent_type: 'early-exit' });
    assert.equal(result.isError, true);
    assert.equal(result.details?.status, 'failed');
    assert.match(textOf(result), /model not found/);
    await waitNoProcess(h);
  });

  it('a run moved to the background returns the background result', async () => {
    const h = harness();
    const pending = call(h.tools.agent, { description: 'Move me', prompt: 'p', subagent_type: 'hang' });
    await waitFor(() => h.registry.list().some((view) => view.state === 'running'), 'run running');
    const [{ agentId }] = h.registry.list();
    assert.equal(h.registry.moveToBackground(agentId), true);
    const result = await pending;
    assert.notEqual(result.isError, true);
    assert.equal(textOf(result), formatBackgroundStarted({ agentId, type: 'hang' }));
    assert.equal(result.details?.background, true);
    await h.registry.shutdown();
  });
});

describe('Agent background', () => {
  it('returns the background-started text at once', async () => {
    const h = harness();
    const result = await call(h.tools.agent, {
      description: 'Hang around',
      prompt: 'p',
      subagent_type: 'hang',
      run_in_background: true,
    });
    assert.notEqual(result.isError, true);
    const agentId = agentIdOf(result);
    assert.equal(textOf(result), formatBackgroundStarted({ agentId, type: 'hang' }));
    assert.equal(result.details?.background, true);
    assert.equal(result.details?.type, 'hang');
    assert.ok(!TERMINAL.includes(state(h, agentId) as RunState), 'the run is still active');
    await h.registry.shutdown();
    await waitNoProcess(h);
  });

  it('a background run notifies when it ends', async () => {
    const h = harness();
    const result = await call(h.tools.agent, {
      description: 'Notify me',
      prompt: 'p',
      subagent_type: 'normal',
      run_in_background: true,
    });
    const agentId = agentIdOf(result);
    await waitFor(() => h.notifications.length === 1, 'notification');
    assert.equal(h.notifications[0].summary.agentId, agentId);
    await waitNoProcess(h);
  });

  it('defaults to the definition, then to the defaultBackground setting', async () => {
    const h = harness();
    const fromDefinition = await call(h.tools.agent, { description: 'Def', prompt: 'p', subagent_type: 'bg-default' });
    assert.equal(fromDefinition.details?.background, true);
    assert.equal(textOf(fromDefinition), formatBackgroundStarted({ agentId: agentIdOf(fromDefinition), type: 'bg-default' }));

    const overridden = await call(h.tools.agent, {
      description: 'Def',
      prompt: 'p',
      subagent_type: 'bg-default',
      run_in_background: false,
    });
    assert.equal(overridden.details?.background, false);
    assert.equal(overridden.details?.status, 'completed');

    const s = harness({ settings: { defaultBackground: true } });
    const fromSetting = await call(s.tools.agent, { description: 'Set', prompt: 'p', subagent_type: 'normal' });
    assert.equal(fromSetting.details?.background, true);
    await waitFor(() => h.notifications.length === 1 && s.notifications.length === 1, 'notifications');
    await waitNoProcess(h);
    await waitNoProcess(s);
  });

  it('runs in the foreground in print or JSON mode and says so', async () => {
    const h = harness({ foregroundOnly: true });
    const result = await call(h.tools.agent, {
      description: 'Print mode',
      prompt: 'do it',
      subagent_type: 'session',
      run_in_background: true,
    });
    assert.notEqual(result.isError, true);
    const agentId = agentIdOf(result);
    assert.equal(result.details?.background, false);
    assert.equal(result.details?.status, 'completed');
    const summary: RunSummary = {
      agentId,
      type: 'session',
      description: 'Print mode',
      status: 'completed',
      turns: 1,
      tokens: 10,
      cost: 0,
      finalText: 'answer: do it',
      sessionFile: h.sessionFile(agentId),
    };
    assert.equal(textOf(result), formatRunResult(summary, { backgroundIgnored: true }).text);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });

  it('a definition that defaults to background runs in the foreground in print or JSON mode', async () => {
    const h = harness({ foregroundOnly: true });
    const result = await call(h.tools.agent, { description: 'Print mode', prompt: 'p', subagent_type: 'bg-default' });
    assert.equal(result.details?.background, false);
    assert.equal(result.details?.status, 'completed');
    await waitNoProcess(h);
  });
});

describe('Agent errors', () => {
  it('an unknown subagent_type is an error that lists the available types', async () => {
    const h = harness();
    const result = await call(h.tools.agent, { description: 'Nope', prompt: 'p', subagent_type: 'missing' });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.ok(text.includes('missing'));
    for (const def of DEFINITIONS) assert.ok(text.includes(def.name), `lists ${def.name}`);
    assert.equal(h.registry.list().length, 0);
    assert.equal(h.launches.length, 0);
  });

  it('matches subagent_type case-insensitively', async () => {
    const h = harness();
    const result = await call(h.tools.agent, { description: 'Case', prompt: 'p', subagent_type: 'NORMAL' });
    assert.notEqual(result.isError, true);
    assert.equal(result.details?.type, 'normal');
    await waitNoProcess(h);
  });

  for (const [name, params] of [
    ['missing prompt', { description: 'No prompt' }],
    ['empty prompt', { description: 'Empty prompt', prompt: '  ' }],
    ['missing description', { prompt: 'p' }],
    ['non-string prompt', { description: 'Bad', prompt: 42 }],
    ['non-boolean run_in_background', { description: 'Bad', prompt: 'p', run_in_background: 'yes' }],
  ] as const) {
    it(`invalid params (${name}) give an error result and start nothing`, async () => {
      const h = harness();
      const result = await call(h.tools.agent, params as Record<string, unknown>);
      assert.equal(result.isError, true);
      assert.ok(textOf(result).length > 0);
      assert.equal(h.registry.list().length, 0);
      assert.equal(h.launches.length, 0);
    });
  }
});

describe('SendMessage', () => {
  it('to a running agent steers it and returns at once', async () => {
    const h = harness();
    const agentId = await startHanging(h);
    const result = await call(h.tools.sendMessage, { to: agentId, message: 'also check the tests' });
    assert.notEqual(result.isError, true);
    assert.ok(textOf(result).includes(agentId));
    await waitFor(
      () => h.received().some((command) => command.type === 'steer' && command.message === 'also check the tests'),
      'steer command',
    );
    assert.equal(state(h, agentId), 'running');
    assert.equal(h.launches.length, 1);
    await h.registry.shutdown();
    await waitNoProcess(h);
  });

  it('to a finished agent resumes its session in the foreground', async () => {
    const h = harness();
    const first = await call(h.tools.agent, { description: 'Resume me', prompt: 'first', subagent_type: 'session' });
    const agentId = agentIdOf(first);
    assert.equal(first.details?.status, 'completed');

    const result = await call(h.tools.sendMessage, { to: agentId, message: 'again' });
    assert.notEqual(result.isError, true);
    const text = textOf(result);
    assert.ok(text.startsWith(`Result of agent ${agentId} (session):\n<result>\nanswer: again`), text);
    assert.ok(text.includes(`agent_id: ${agentId} (session, completed`));
    assert.equal(result.details?.agentId, agentId);
    assert.equal(result.details?.status, 'completed');
    assert.ok(result.usage, 'usage is reported to pi');
    assert.equal(h.launches.length, 2);
    assert.equal(h.launches[1].input.resumeSessionFile, h.sessionFile(agentId));
    assert.equal(h.registry.list().length, 1);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });

  it('to a finished agent with run_in_background returns at once and notifies once', async () => {
    const h = harness();
    const first = await call(h.tools.agent, { description: 'Resume me', prompt: 'first', subagent_type: 'session' });
    const agentId = agentIdOf(first);

    const result = await call(h.tools.sendMessage, { to: agentId, message: 'later', run_in_background: true });
    assert.notEqual(result.isError, true);
    assert.equal(textOf(result), formatBackgroundStarted({ agentId, type: 'session' }));
    await waitFor(() => h.notifications.length === 1, 'notification');
    assert.equal(h.notifications[0].summary.finalText, 'answer: later');
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 1);
  });

  it('resumes in the foreground in print or JSON mode', async () => {
    const h = harness({ foregroundOnly: true });
    const first = await call(h.tools.agent, { description: 'Resume me', prompt: 'first', subagent_type: 'session' });
    const agentId = agentIdOf(first);
    const result = await call(h.tools.sendMessage, { to: agentId, message: 'again', run_in_background: true });
    assert.notEqual(result.isError, true);
    assert.ok(textOf(result).startsWith(`Result of agent ${agentId} (session):\n<result>\nanswer: again`), textOf(result));
    assert.equal(result.details?.background, false);
    await waitNoProcess(h);
  });

  it('to an unknown id is an error that lists the known ids', async () => {
    const h = harness();
    const known = agentIdOf(await call(h.tools.agent, { description: 'Known', prompt: 'p', subagent_type: 'normal' }));
    const result = await call(h.tools.sendMessage, { to: 'ffffff', message: 'hello' });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.ok(text.includes('ffffff'));
    assert.ok(text.includes(known), 'lists the known id');
    assert.equal(h.launches.length, 1);
    await waitNoProcess(h);
  });

  it('invalid params give an error result', async () => {
    const h = harness();
    const result = await call(h.tools.sendMessage, { to: 'ffffff' });
    assert.equal(result.isError, true);
    assert.equal(h.launches.length, 0);
  });
});

describe('TaskStop', () => {
  it('stops a running agent and reports its status', async () => {
    const h = harness();
    const agentId = await startHanging(h);
    const result = await call(h.tools.taskStop, { task_id: agentId });
    assert.notEqual(result.isError, true);
    const text = textOf(result);
    assert.ok(text.includes(agentId));
    assert.match(text, /stopped/);
    assert.equal(state(h, agentId), 'stopped');
    await waitNoProcess(h);
  });

  it('stopping a finished agent is not an error and reports its status and last output', async () => {
    const h = harness();
    const agentId = agentIdOf(await call(h.tools.agent, { description: 'Done', prompt: 'finished', subagent_type: 'session' }));
    const result = await call(h.tools.taskStop, { task_id: agentId });
    assert.notEqual(result.isError, true);
    const text = textOf(result);
    assert.ok(text.includes(agentId));
    assert.match(text, /completed/);
    assert.ok(text.includes('answer: finished'));
    assert.equal(state(h, agentId), 'completed');
    await waitNoProcess(h);
  });

  it('an unknown id is an error result', async () => {
    const h = harness();
    const result = await call(h.tools.taskStop, { task_id: 'ffffff' });
    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes('ffffff'));
  });

  it('invalid params give an error result', async () => {
    const h = harness();
    const result = await call(h.tools.taskStop, {});
    assert.equal(result.isError, true);
  });
});
