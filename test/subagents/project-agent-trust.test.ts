import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import type { ProjectTrustFacts } from '../../extensions/subagents/project-trust.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, type EventName, type EventPayload, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { existingSessionFile } from './fixtures/existing-file.ts';
import { waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { MAX_DEFINITION_BYTES } = await import('../../extensions/subagents/definitions.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const REVIEWER = '---\nname: reviewer\ndescription: Reviews diffs.\ntools: read, grep\n---\nYou review code.\n';

type GatheredFacts = Omit<ProjectTrustFacts, 'trusted'>;

/** What pi holds for a project it trusts by default or for this session only: nothing saved, no flag. */
const NO_DECISION: GatheredFacts = { savedDecision: undefined, approveFlag: false };
const SAVED_DECISION: GatheredFacts = { savedDecision: true, approveFlag: false };

/** C0 and C1 control characters other than the line feed that separates the lines of a notice. */
const CONTROL_CHARACTER = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: { agentId?: string };
  isError?: boolean;
}

interface RegisteredTool {
  name: string;
  promptGuidelines?: string[];
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface HarnessOptions {
  /** What `ctx.isProjectTrusted()` returns; defaults to true. */
  trusted?: boolean;
  /** `ctx.isProjectTrusted()` for a test that changes the answer while the session runs; wins over `trusted`. */
  isTrusted?: () => boolean;
  /** Files under `<agentDir>/agents/`. */
  userAgents?: Record<string, string>;
  facts?: NonNullable<SubagentsExtensionDeps['projectTrustFacts']>;
  /** Leaves `projectTrustFacts` out of the extension's dependencies. */
  withoutFacts?: boolean;
  /** Makes `<cwd>/.pi/agents` a symlink to a directory outside the project that holds these files. */
  outsideAgents?: Record<string, string>;
  /** Files under `<cwd>/.pi/agents/`; without it the directory does not exist. */
  projectAgents?: Record<string, string>;
  /** stub-child.mjs scenario of every child; defaults to `normal`. */
  scenario?: string;
  stubOptions?: Record<string, unknown>;
  /** Makes every child report a session file of this name in the session's subagent directory, so its run can be resumed. */
  childSessionFile?: string;
  /** What `pi.getSettings()` returns. */
  settings?: unknown;
}

function harness(options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'project-agent-trust-'));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  const projectAgentsDir = join(cwd, '.pi', 'agents');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  if (options.projectAgents) {
    mkdirSync(projectAgentsDir, { recursive: true });
    for (const [name, content] of Object.entries(options.projectAgents)) writeFileSync(join(projectAgentsDir, name), content);
  }
  if (options.userAgents) {
    mkdirSync(join(agentDir, 'agents'));
    for (const [name, content] of Object.entries(options.userAgents)) writeFileSync(join(agentDir, 'agents', name), content);
  }
  if (options.outsideAgents) {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    for (const [name, content] of Object.entries(options.outsideAgents)) writeFileSync(join(outside, name), content);
    mkdirSync(join(cwd, '.pi'));
    symlinkSync(outside, projectAgentsDir);
  }

  const {
    tools,
    commands,
    members: registering,
  } = captureRegistrations<{
    tool: RegisteredTool;
    command: { handler: (args: string) => Promise<void> };
  }>();
  const notices: Array<{ message: string; level: string | undefined }> = [];
  const notifications: string[] = [];
  const spawns: Array<{ args: string[] }> = [];
  const factsContexts: unknown[] = [];
  const noop = () => {};

  const { pi, emit: emitEvent } = fakePi({
    events: fakeEvents(),
    ...registering,
    registerFlag: noop,
    registerEntryRenderer: noop,
    sendMessage(message) {
      if (typeof message.content === 'string') notifications.push(message.content);
    },
    appendEntry: noop,
    getSettings: () => options.settings ?? {},
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => ['read', 'bash', 'grep', 'Agent', 'SendMessage', 'TaskStop'],
    setActiveTools: noop,
  });

  const ctx = {
    cwd,
    mode: 'tui',
    hasUI: true,
    ui: {
      notify(message: string, level?: string) {
        notices.push({ message, level });
      },
      select: () => Promise.resolve(undefined),
      confirm: () => Promise.resolve(false),
      input: () => Promise.resolve(undefined),
      editor: () => Promise.resolve(undefined),
      setStatus: noop,
      setWidget: noop,
      setTitle: noop,
      setWorkingMessage: noop,
      setWorkingIndicator: noop,
      custom: () => Promise.resolve(undefined),
      theme: plainTheme,
    },
    model: { provider: 'stub', id: 'parent-model' },
    isProjectTrusted: () => options.isTrusted?.() ?? options.trusted ?? true,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => join(root, '2026-01-01T00-00-00-000Z_0198c0de-1a2b-7c3d-8e4f-0123456789ab.jsonl'),
      getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
      getSessionDir: () => root,
      getCwd: () => cwd,
      getEntries: () => [],
      getBranch: () => [],
    },
  };

  const spawn: SpawnFunction = (command, args, spawnOptions) => {
    spawns.push({ args: [...args] });
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    return proc;
  };

  const gatherFacts = options.facts ?? (() => NO_DECISION);
  const stubOptions = { ...options.stubOptions };
  if (options.childSessionFile)
    stubOptions.sessionFile = existingSessionFile(
      join(root, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents', options.childSessionFile),
      cwd,
    );
  const deps: SubagentsExtensionDeps = {
    env: {
      ...process.env,
      PI_SUBAGENT_DEPTH: undefined,
      STUB_SCENARIO: options.scenario ?? 'normal',
      STUB_OPTIONS: JSON.stringify(stubOptions),
    },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    agentDir,
  };
  if (!options.withoutFacts) {
    deps.projectTrustFacts = (factsCtx) => {
      factsContexts.push(factsCtx);
      return gatherFacts(factsCtx);
    };
  }

  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);

  let ended = false;
  const h = {
    ctx,
    projectAgentsDir,
    tools,
    notices,
    /** The text of every message the extension sent to the main session, such as a background run's result. */
    notifications,
    spawns,
    /** The files in the directory the session's subagent prompt files are written to, other than session files. */
    promptFiles: (): string[] => {
      try {
        return readdirSync(join(root, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents')).filter((name) => !name.endsWith('.jsonl'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
    factsContexts,
    load: () => createSubagentsExtension(deps)(pi),
    start: (reason: EventPayload<'session_start'>['reason'] = 'startup') => emit('session_start', { reason }),
    agents: (args: string) => {
      const handler = commands.get('agents')?.handler;
      assert.ok(handler, 'the agents command is registered');
      return handler(args);
    },
    endSession: async () => {
      if (ended) return;
      ended = true;
      await emit('session_shutdown', { reason: 'quit' });
    },
  };
  shutdowns.push(h.endSession);
  return h;
}

type Harness = ReturnType<typeof harness>;

async function started(options: HarnessOptions): Promise<Harness> {
  const h = harness(options);
  h.load();
  await h.start();
  return h;
}

let callCounter = 0;

function callTool(h: Harness, name: string, params: Record<string, unknown>): Promise<ToolResult> {
  const tool = h.tools.get(name);
  assert.ok(tool, `the ${name} tool is registered`);
  return tool.execute(`call_${++callCounter}`, params, new AbortController().signal, undefined, undefined);
}

const callAgent = (h: Harness, subagentType: string) =>
  callTool(h, 'Agent', { description: 'Do it', prompt: 'p', subagent_type: subagentType });

function agentIdOf(result: ToolResult): string {
  assert.notEqual(result.isError, true, textOf(result));
  const agentId = result.details?.agentId;
  assert.equal(typeof agentId, 'string', `details.agentId of: ${textOf(result)}`);
  return agentId as string;
}

const textOf = (result: ToolResult) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

const catalog = (h: Harness) => (h.tools.get('Agent')?.promptGuidelines ?? []).join('\n');

/** The notices that tell the user project agents were held back for lack of a trust decision. */
const trustNotices = (h: Harness) => h.notices.filter((n) => n.message.includes('/trust'));

async function assertReviewerUnknown(h: Harness): Promise<void> {
  assert.doesNotMatch(catalog(h), /reviewer/);
  const spawnsBefore = h.spawns.length;
  const result = await callAgent(h, 'reviewer');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Unknown subagent_type "reviewer"/);
  assert.equal(h.spawns.length, spawnsBefore, 'no child was started');
}

/** Starts a `reviewer` subagent and returns the arguments of its pi process. */
async function launchReviewer(h: Harness): Promise<string[]> {
  assert.match(catalog(h), /reviewer/);
  return launch(h, 'reviewer');
}

/** Starts a subagent of a built-in type and returns the arguments of its pi process. */
async function launch(h: Harness, subagentType = 'general-purpose'): Promise<string[]> {
  const spawnsBefore = h.spawns.length;
  const result = await callAgent(h, subagentType);
  assert.notEqual(result.isError, true, textOf(result));
  assert.equal(h.spawns.length, spawnsBefore + 1);
  return h.spawns[spawnsBefore].args;
}

function assertChildApproved(args: string[]): void {
  assert.equal(args.includes('--approve'), true, 'the child gets --approve');
  assert.equal(args.includes('--no-approve'), false);
}

function assertChildNotApproved(args: string[]): void {
  assert.equal(args.includes('--no-approve'), true, 'the child gets --no-approve');
  assert.equal(args.includes('--approve'), false);
}

function assertNoControlCharacters(h: Harness): void {
  for (const { message } of h.notices) assert.doesNotMatch(message, CONTROL_CHARACTER);
}

const SYMLINKS_UNAVAILABLE = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'project-agent-trust-probe-'));
  try {
    symlinkSync(dir, join(dir, 'link'));
    return false;
  } catch {
    return 'this platform cannot create symlinks here';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("a project trusted without a decision, by pi's default or for this session only", () => {
  it('does not load project agent definitions', async () => {
    const h = await started({ projectAgents: { 'reviewer.md': REVIEWER } });
    await assertReviewerUnknown(h);
    await h.endSession();
  });

  it('tells the user that the agents directory needs a trust decision, pointing to /trust', async () => {
    const h = await started({ projectAgents: { 'reviewer.md': REVIEWER } });
    const told = trustNotices(h);
    assert.equal(told.length, 1, JSON.stringify(h.notices));
    assert.ok(told[0].message.includes(join('.pi', 'agents')), told[0].message);
    await h.endSession();
  });

  it('tells the user once per session, however often the definitions are loaded', async () => {
    const h = await started({ projectAgents: { 'reviewer.md': REVIEWER } });
    await h.agents('reload');
    await h.agents('reload');
    assert.equal(trustNotices(h).length, 1, JSON.stringify(h.notices));
    await assertReviewerUnknown(h);

    await h.start('new');
    assert.equal(trustNotices(h).length, 2, 'a new session is told again');
    await h.agents('reload');
    assert.equal(trustNotices(h).length, 2);
    await h.endSession();
  });

  it('says nothing when the project has no agents directory', async () => {
    const h = await started({});
    await h.agents('reload');
    assert.deepEqual(trustNotices(h), []);
    await h.endSession();
  });

  it('says nothing when the agents directory holds no definition file', async () => {
    const h = await started({ projectAgents: { 'notes.txt': REVIEWER } });
    await h.agents('reload');
    assert.deepEqual(trustNotices(h), []);
    await h.endSession();
  });

  it('says nothing when the agents directory resolves outside the project', { skip: SYMLINKS_UNAVAILABLE }, async () => {
    const h = await started({ outsideAgents: { 'reviewer.md': REVIEWER } });
    await h.agents('reload');
    assert.deepEqual(trustNotices(h), []);
    await assertReviewerUnknown(h);
    await h.endSession();
  });

  it('starts subagents with --no-approve, as nobody decided to trust the project', async () => {
    const h = await started({ projectAgents: { 'reviewer.md': REVIEWER } });
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });

  it('starts subagents with --no-approve in a project without agent definitions', async () => {
    const h = await started({});
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });

  it('gathers the trust facts from the session context', async () => {
    const h = await started({ projectAgents: { 'reviewer.md': REVIEWER } });
    assert.ok(h.factsContexts.length > 0, 'the facts were gathered');
    for (const ctx of h.factsContexts) assert.equal(ctx, h.ctx);
    await h.endSession();
  });

  it('does not take a saved refusal that the session overrode as a decision', async () => {
    const h = await started({
      projectAgents: { 'reviewer.md': REVIEWER },
      facts: () => ({ savedDecision: false, approveFlag: false }),
    });
    await assertReviewerUnknown(h);
    assert.equal(trustNotices(h).length, 1);
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });
});

describe('a project trusted by a decision', () => {
  const decisions: Array<[string, GatheredFacts]> = [
    ['a saved decision trusts the project', SAVED_DECISION],
    ['pi was started with --approve', { ...NO_DECISION, approveFlag: true }],
  ];

  for (const [label, facts] of decisions) {
    it(`loads project agent definitions when ${label}, without a notice`, async () => {
      const h = await started({ projectAgents: { 'reviewer.md': REVIEWER }, facts: () => facts });
      assert.deepEqual(trustNotices(h), []);
      await launchReviewer(h);
      await h.endSession();
    });

    it(`starts subagents with --approve when ${label}`, async () => {
      const h = await started({ facts: () => facts });
      assertChildApproved(await launch(h));
      await h.endSession();
    });
  }

  it('loads project agent definitions when the facts are gathered asynchronously', async () => {
    const h = await started({
      projectAgents: { 'reviewer.md': REVIEWER },
      facts: () => new Promise((resolve) => setImmediate(() => resolve(SAVED_DECISION))),
    });
    assert.deepEqual(trustNotices(h), []);
    assertChildApproved(await launchReviewer(h));
    await h.endSession();
  });

  it('does not load an agents directory that resolves outside the project, and reports it', { skip: SYMLINKS_UNAVAILABLE }, async () => {
    const h = await started({ outsideAgents: { 'reviewer.md': REVIEWER }, facts: () => SAVED_DECISION });
    await assertReviewerUnknown(h);
    const reported = h.notices.filter((n) => n.level === 'warning' && n.message.includes(join('.pi', 'agents')));
    assert.equal(reported.length, 1, JSON.stringify(h.notices));
    await h.endSession();
  });
});

describe('an untrusted project', () => {
  const allFacts: Array<[string, GatheredFacts]> = [
    ['no fact holds', NO_DECISION],
    ['every fact holds', { savedDecision: true, approveFlag: true }],
  ];

  for (const [label, facts] of allFacts) {
    it(`does not load project agent definitions and says nothing when ${label}`, async () => {
      const h = await started({ trusted: false, projectAgents: { 'reviewer.md': REVIEWER }, facts: () => facts });
      await h.agents('reload');
      assert.deepEqual(trustNotices(h), []);
      await assertReviewerUnknown(h);
      await h.endSession();
    });

    it(`starts subagents with --no-approve when ${label}`, async () => {
      const h = await started({ trusted: false, facts: () => facts });
      assertChildNotApproved(await launch(h));
      await h.endSession();
    });
  }
});

describe('an extension without a way to gather the trust facts', () => {
  it('does not load project agent definitions and tells the user', async () => {
    const h = await started({ withoutFacts: true, projectAgents: { 'reviewer.md': REVIEWER } });
    await assertReviewerUnknown(h);
    assert.equal(trustNotices(h).length, 1, JSON.stringify(h.notices));
    await h.endSession();
  });

  it('starts subagents with --no-approve', async () => {
    const h = await started({ withoutFacts: true });
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });
});

describe('a trust lookup that fails on /agents reload', () => {
  const FAILURE = 'trust store unreadable \x1b]0;x\x07\nsecond line \x9b31m';

  async function reloadedAfterFailure(): Promise<Harness> {
    let failing = false;
    const h = await started({
      projectAgents: { 'reviewer.md': REVIEWER },
      facts: () => {
        if (failing) throw new Error(FAILURE);
        return SAVED_DECISION;
      },
    });
    assertChildApproved(await launchReviewer(h));
    failing = true;
    await h.agents('reload');
    return h;
  }

  it('withdraws the project agent definitions that were loaded', async () => {
    const h = await reloadedAfterFailure();
    await assertReviewerUnknown(h);
    await h.endSession();
  });

  it('still starts a built-in agent, with --no-approve', async () => {
    const h = await reloadedAfterFailure();
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });

  it('reports the failure without control characters', async () => {
    const h = await reloadedAfterFailure();
    await h.agents('list');
    assert.ok(
      h.notices.some((n) => n.message.includes('trust store unreadable')),
      JSON.stringify(h.notices),
    );
    assertNoControlCharacters(h);
    await h.endSession();
  });

  it('reports a failure at session start without control characters', async () => {
    const h = await started({
      projectAgents: { 'reviewer.md': REVIEWER },
      facts: () => {
        throw new Error(FAILURE);
      },
    });
    assert.ok(
      h.notices.some((n) => n.message.includes('trust store unreadable')),
      JSON.stringify(h.notices),
    );
    assertNoControlCharacters(h);
    await assertReviewerUnknown(h);
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });
});

describe('a refused project definition file whose name holds an escape sequence', () => {
  const NAME = 'bad\x1b[31m\x07.md';

  it('is reported without control characters', async (t) => {
    assert.equal(typeof MAX_DEFINITION_BYTES, 'number', 'MAX_DEFINITION_BYTES is exported');
    const oversized = REVIEWER + 'x'.repeat(MAX_DEFINITION_BYTES + 1 - REVIEWER.length);
    let h: Harness;
    try {
      h = await started({ projectAgents: { [NAME]: oversized }, facts: () => SAVED_DECISION });
    } catch (error) {
      if (!['EINVAL', 'EILSEQ', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      t.skip('this filesystem does not allow control characters in file names');
      return;
    }
    await assertReviewerUnknown(h);
    await h.agents('list');
    const reported = h.notices.filter((n) => n.message.includes('bad') && n.message.includes('.md'));
    assert.ok(reported.length > 0, JSON.stringify(h.notices));
    assertNoControlCharacters(h);
    await h.endSession();
  });
});

describe('the trust decision at the moment a subagent process starts', () => {
  /** Facts a test changes while the session runs, as `/trust` or an edited trust store would. */
  function changingFacts(initial: GatheredFacts) {
    let gather: () => GatheredFacts | Promise<GatheredFacts> = () => initial;
    return {
      facts: () => gather(),
      become: (facts: GatheredFacts) => {
        gather = () => facts;
      },
      becomeAsync: (facts: GatheredFacts) => {
        gather = () => new Promise((resolve) => setImmediate(() => resolve(facts)));
      },
      fail: () => {
        gather = () => {
          throw new Error('trust store unreadable');
        };
      },
    };
  }

  const startBackground = (h: Harness, description: string) =>
    callTool(h, 'Agent', { description, prompt: 'wait', subagent_type: 'general-purpose', run_in_background: true }).then(agentIdOf);

  it('refuses --approve to a queued run that starts after the saved decision was revoked', async () => {
    const trust = changingFacts(SAVED_DECISION);
    const h = await started({
      scenario: 'hang',
      settings: { subagents: { maxConcurrent: 1 } },
      projectAgents: { 'reviewer.md': REVIEWER },
      facts: trust.facts,
    });
    const catalogAtStart = catalog(h);
    assert.match(catalogAtStart, /reviewer/);

    const first = await startBackground(h, 'First');
    await waitFor(() => h.spawns.length === 1, 'the first run to start');
    assertChildApproved(h.spawns[0].args);
    await startBackground(h, 'Second');

    trust.become(NO_DECISION);
    await callTool(h, 'TaskStop', { task_id: first });
    await waitFor(() => h.spawns.length === 2, 'the queued run to start once the slot is free');
    assertChildNotApproved(h.spawns[1].args);

    assert.equal(catalog(h), catalogAtStart, 'the definitions still follow the last discovery');
    await h.endSession();
  });

  it('gives --approve to a queued run that starts after a decision was saved', async () => {
    const trust = changingFacts(NO_DECISION);
    const h = await started({ scenario: 'hang', settings: { subagents: { maxConcurrent: 1 } }, facts: trust.facts });
    const first = await startBackground(h, 'First');
    await waitFor(() => h.spawns.length === 1, 'the first run to start');
    assertChildNotApproved(h.spawns[0].args);
    await startBackground(h, 'Second');

    trust.becomeAsync(SAVED_DECISION);
    await callTool(h, 'TaskStop', { task_id: first });
    await waitFor(() => h.spawns.length === 2, 'the queued run to start once the slot is free');
    assertChildApproved(h.spawns[1].args);
    await h.endSession();
  });

  it('gives --approve once a decision is saved, without a reload, and leaves the definitions as discovered', async () => {
    const trust = changingFacts(NO_DECISION);
    const h = await started({ projectAgents: { 'reviewer.md': REVIEWER }, facts: trust.facts });
    assertChildNotApproved(await launch(h));

    trust.become(SAVED_DECISION);
    assertChildApproved(await launch(h));
    await assertReviewerUnknown(h);

    await h.agents('reload');
    assertChildApproved(await launchReviewer(h));
    await h.endSession();
  });

  it('refuses --approve once the saved decision is revoked, without a reload', async () => {
    const trust = changingFacts(SAVED_DECISION);
    const h = await started({ facts: trust.facts });
    assertChildApproved(await launch(h));
    trust.become(NO_DECISION);
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });

  it('starts the run with --no-approve when the trust lookup fails at that moment', async () => {
    const trust = changingFacts(SAVED_DECISION);
    const h = await started({ facts: trust.facts });
    assertChildApproved(await launch(h));
    trust.fail();
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });

  it('refuses --approve to a launch in a session that is not trusted, whatever the facts become', async () => {
    const trust = changingFacts(NO_DECISION);
    const h = await started({ trusted: false, facts: trust.facts });
    trust.become({ savedDecision: true, approveFlag: true });
    assertChildNotApproved(await launch(h));
    await h.endSession();
  });

  for (const [label, before, after, assertFlag] of [
    ['refuses --approve to a resumed run after the saved decision was revoked', SAVED_DECISION, NO_DECISION, assertChildNotApproved],
    ['gives --approve to a resumed run after a decision was saved', NO_DECISION, SAVED_DECISION, assertChildApproved],
  ] as const) {
    it(label, async () => {
      const trust = changingFacts(before);
      const h = await started({ childSessionFile: 'resumed.jsonl', facts: trust.facts });
      const agentId = agentIdOf(await callAgent(h, 'general-purpose'));
      assert.equal(h.spawns.length, 1);

      trust.become(after);
      const resumed = await callTool(h, 'SendMessage', { to: agentId, message: 'more' });
      assert.notEqual(resumed.isError, true, textOf(resumed));
      assert.equal(h.spawns.length, 2);
      assertFlag(h.spawns[1].args);
      await h.endSession();
    });
  }
});

describe('a project-defined agent whose project has no current trust decision', () => {
  const PLANNER = '---\nname: planner\ndescription: Plans work.\n---\nYou plan.\n';
  const LOOKUP_FAILURE = 'trust store unreadable \x1b]0;x\x07\nsecond line \x9b31m';

  /** A session that discovered `reviewer` under a saved decision, with a switch that takes the decision away. */
  async function decidedSession(options: HarnessOptions = {}) {
    let facts: () => GatheredFacts = () => SAVED_DECISION;
    let trusted = true;
    const h = await started({
      projectAgents: { 'reviewer.md': REVIEWER },
      ...options,
      facts: () => facts(),
      isTrusted: () => trusted,
    });
    assert.match(catalog(h), /reviewer/);
    return {
      h,
      revoke: () => {
        facts = () => NO_DECISION;
      },
      failLookup: () => {
        facts = () => {
          throw new Error(LOOKUP_FAILURE);
        };
      },
      distrustSession: () => {
        trusted = false;
      },
    };
  }

  function assertRefusal(text: string): void {
    assert.match(text, /\/trust/);
    assert.match(text, /reviewer/);
    assert.doesNotMatch(text, CONTROL_CHARACTER);
  }

  for (const [label, withdraw] of [
    ['the saved decision was revoked', 'revoke'],
    ['the trust lookup fails', 'failLookup'],
    ['the session is no longer trusted', 'distrustSession'],
  ] as const) {
    it(`is not started once ${label}, and the run fails pointing to /trust`, async () => {
      const session = await decidedSession();
      const { h } = session;
      session[withdraw]();
      const result = await callAgent(h, 'reviewer');
      assert.equal(result.isError, true, textOf(result));
      assertRefusal(textOf(result));
      assert.deepEqual(h.spawns, [], 'no child was started');
      await waitFor(() => h.promptFiles().length === 0, 'the prompt file of the refused run to be removed');
      await h.endSession();
    });
  }

  it('is started with --approve while the decision stands', async () => {
    const { h } = await decidedSession();
    assertChildApproved(await launchReviewer(h));
    await h.endSession();
  });

  it('is not started from the queue once the saved decision was revoked', async () => {
    const session = await decidedSession({ scenario: 'hang', settings: { subagents: { maxConcurrent: 1 } } });
    const { h } = session;
    const first = agentIdOf(
      await callTool(h, 'Agent', { description: 'First', prompt: 'wait', subagent_type: 'general-purpose', run_in_background: true }),
    );
    await waitFor(() => h.spawns.length === 1, 'the first run to start');
    const queued = agentIdOf(
      await callTool(h, 'Agent', { description: 'Second', prompt: 'wait', subagent_type: 'reviewer', run_in_background: true }),
    );

    session.revoke();
    await callTool(h, 'TaskStop', { task_id: first });
    await waitFor(() => h.notifications.some((text) => text.includes('/trust')), 'the queued run to be refused');
    assertRefusal(h.notifications.find((text) => text.includes('/trust')) ?? '');
    assert.equal(h.spawns.length, 1, 'no child was started for the queued run');
    const stopped = await callTool(h, 'TaskStop', { task_id: queued });
    assert.match(textOf(stopped), /failed/);
    await waitFor(() => h.promptFiles().length === 0, 'the prompt files to be removed');
    await h.endSession();
  });

  it('is not resumed once the saved decision was revoked', async () => {
    const session = await decidedSession({ childSessionFile: 'reviewer.jsonl' });
    const { h } = session;
    const agentId = agentIdOf(await callAgent(h, 'reviewer'));
    assert.equal(h.spawns.length, 1);

    session.revoke();
    const resumed = await callTool(h, 'SendMessage', { to: agentId, message: 'more' });
    assert.equal(resumed.isError, true, textOf(resumed));
    assertRefusal(textOf(resumed));
    assert.equal(h.spawns.length, 1, 'no child was started for the resume');
    await waitFor(() => h.promptFiles().length === 0, 'the prompt file of the refused resume to be removed');
    await h.endSession();
  });

  it('leaves built-in and user-defined agents starting, with --no-approve', async () => {
    const session = await decidedSession({ userAgents: { 'planner.md': PLANNER } });
    const { h } = session;
    session.revoke();
    assertChildNotApproved(await launch(h, 'general-purpose'));
    assertChildNotApproved(await launch(h, 'planner'));
    await h.endSession();
  });
});

describe('the trust decision of a launch that waits behind an earlier one', () => {
  /**
   * A session whose launch-time trust lookups are counted, and held open while `hold` is set: the first
   * launch then keeps its place at the head of the launch order until `release()`.
   */
  async function sessionWithHeldLookup() {
    let facts = SAVED_DECISION;
    let hold = false;
    let lookups = 0;
    const held: Array<() => void> = [];
    const h = await started({
      projectAgents: { 'reviewer.md': REVIEWER },
      facts: () => {
        lookups++;
        const answer = facts;
        if (!hold) return answer;
        return new Promise((resolve) => held.push(() => resolve(answer)));
      },
    });
    assert.match(catalog(h), /reviewer/);
    lookups = 0;
    hold = true;
    return {
      h,
      lookups: () => lookups,
      revoke: () => {
        facts = NO_DECISION;
      },
      /** Answers the held lookups with the facts of the moment each was made, and holds no later one. */
      release: () => {
        hold = false;
        for (const answer of held.splice(0)) answer();
      },
    };
  }

  const background = (h: Harness, description: string, subagentType: string) =>
    callTool(h, 'Agent', { description, prompt: 'p', subagent_type: subagentType, run_in_background: true }).then(agentIdOf);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('is not read before the earlier launch settled', async () => {
    const session = await sessionWithHeldLookup();
    const { h } = session;
    await background(h, 'First', 'general-purpose');
    await background(h, 'Second', 'general-purpose');
    await settle();
    assert.deepEqual(h.spawns, [], 'the first launch is held, and the second waits behind it');
    assert.equal(session.lookups(), 1, 'only the launch at the head of the order has read the decision');

    session.release();
    await waitFor(() => h.spawns.length === 2, 'both runs to start');
    assert.ok(session.lookups() >= 2, 'the second launch read the decision once its turn came');
    await h.endSession();
  });

  it('is the one in force after the earlier launch settled: a revoked decision gives --no-approve', async () => {
    const session = await sessionWithHeldLookup();
    const { h } = session;
    await background(h, 'First', 'general-purpose');
    await background(h, 'Second', 'general-purpose');
    await settle();

    session.revoke();
    session.release();
    await waitFor(() => h.spawns.length === 2, 'both runs to start');
    assertChildApproved(h.spawns[0].args);
    assertChildNotApproved(h.spawns[1].args);
    await h.endSession();
  });

  it('refuses a project-defined agent whose decision was revoked while it waited', async () => {
    const session = await sessionWithHeldLookup();
    const { h } = session;
    await background(h, 'First', 'general-purpose');
    await background(h, 'Second', 'reviewer');
    await settle();

    session.revoke();
    session.release();
    await waitFor(() => h.notifications.some((text) => text.includes('/trust')), 'the waiting run to be refused');
    await waitFor(() => h.spawns.length === 1, 'the first run to start');
    await settle();
    assert.equal(h.spawns.length, 1, 'no child was started for the project-defined agent');
    assertChildApproved(h.spawns[0].args);
    await h.endSession();
  });
});
