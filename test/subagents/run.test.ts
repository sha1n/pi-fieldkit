import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  DEFAULT_ABORT_GRACE_MS,
  createRun,
  type ChildLaunch,
  type LaunchInput,
  type Run,
  type RunOptions,
  type RunState,
} from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';
import { waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];
const SYSTEM_PROMPT = 'You are a test subagent.\n';

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

after(() => {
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

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-test-')));
  tempDirs.push(dir);
  return dir;
}

function readRecord(file: string): Array<{ argv?: string[]; received?: Record<string, unknown> }> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

function received(file: string, type: string): Array<Record<string, unknown>> {
  return readRecord(file)
    .map((entry) => entry.received)
    .filter((command): command is Record<string, unknown> => command?.type === type);
}

interface Harness {
  run: Run;
  launches: LaunchInput[];
  pids: number[];
  /** Every state seen by the change listener, consecutive duplicates removed. */
  states: RunState[];
  recordFile: string;
}

interface HarnessOptions extends Partial<RunOptions> {
  child?: 'stub' | 'session';
  scenario?: string;
  stubOptions?: Record<string, unknown>;
  command?: string;
}

function harness(options: HarnessOptions = {}): Harness {
  const { child = 'stub', scenario = 'normal', stubOptions = {}, command, ...rest } = options;
  const recordFile = join(tempDir(), 'record.jsonl');
  const launches: LaunchInput[] = [];
  const pids: number[] = [];
  const states: RunState[] = [];
  const spawn = asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  });
  const buildLaunch = (input: LaunchInput): ChildLaunch => {
    launches.push(input);
    const script = child === 'stub' ? [STUB, '--scenario', scenario] : [SESSION_CHILD];
    return {
      command: command ?? process.execPath,
      args: script,
      cwd: import.meta.dirname,
      env: { ...process.env, STUB_OPTIONS: JSON.stringify({ recordFile, ...stubOptions }) },
    };
  };
  const run = createRun({
    agentId: 'a1b2c3',
    type: 'general-purpose',
    description: 'test run',
    prompt: 'do the task',
    systemPrompt: SYSTEM_PROMPT,
    systemPromptDir: tempDir(),
    sessionDir: realpathSync(tmpdir()),
    buildLaunch,
    spawn,
    requestTimeoutMs: 2_000,
    abortGraceMs: 2_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
    onChange: (changed) => {
      if (states.at(-1) !== changed.state) states.push(changed.state);
    },
    ...rest,
  });
  return { run, launches, pids, states, recordFile };
}

const waitForState = (run: Run, state: RunState) => waitFor(() => run.state === state, `state ${state}`);

function terminalTransitions(states: RunState[]): number {
  return states.filter((state) => TERMINAL.includes(state)).length;
}

async function assertNoProcess(h: Harness): Promise<void> {
  await h.run.whenClosed();
  for (const pid of h.pids) assert.equal(isAlive(pid), false, `pid ${pid} is still alive`);
}

describe('defaults', () => {
  it('waits up to 5 seconds for agent_settled after abort', () => {
    assert.equal(DEFAULT_ABORT_GRACE_MS, 5_000);
  });
});

describe('creation', () => {
  it('starts queued, spawns nothing, and emits no change event', () => {
    const h = harness();
    assert.equal(h.run.state, 'queued');
    assert.equal(h.run.agentId, 'a1b2c3');
    assert.deepEqual(h.states, []);
    assert.equal(h.launches.length, 0);
    assert.equal(h.run.startedAt, undefined);
    assert.equal(h.run.endedAt, undefined);
  });
});

describe('completed', () => {
  it('moves queued -> starting -> running -> completed on agent_settled', async () => {
    const h = harness();
    h.run.start();
    assert.equal(h.run.state, 'starting');
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.equal(h.run.state, 'completed');
    assert.deepEqual(h.states, ['starting', 'running', 'completed']);
    assert.equal(h.run.reason, undefined);
    await assertNoProcess(h);
  });

  it('sends the task with the prompt command, not as an argument', async () => {
    const h = harness();
    h.run.start();
    await h.run.whenTerminal();
    await h.run.whenClosed();
    const prompts = received(h.recordFile, 'prompt');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].message, 'do the task');
    const argv = readRecord(h.recordFile).find((entry) => entry.argv)?.argv ?? [];
    assert.ok(!argv.includes('do the task'));
  });

  it('carries the result text, usage, and turns from the transcript', async () => {
    const h = harness();
    h.run.start();
    await h.run.whenTerminal();
    assert.equal(h.run.transcript.lastAssistantText, 'stub final answer');
    assert.equal(h.run.transcript.turns, 2);
    assert.equal(h.run.transcript.usage.input, 20);
    assert.equal(h.run.transcript.usage.output, 10);
    await h.run.whenClosed();
  });

  it('stamps startedAt and endedAt from the injected clock', async () => {
    let clock = 1_000;
    const h = harness({ now: () => (clock += 10) });
    h.run.start();
    await h.run.whenTerminal();
    const { startedAt, endedAt } = h.run;
    assert.ok(startedAt !== undefined && startedAt > 1_000 && startedAt < 100_000, `startedAt ${startedAt}`);
    assert.ok(endedAt !== undefined && endedAt > startedAt && endedAt < 100_000, `endedAt ${endedAt}`);
    await h.run.whenClosed();
  });

  it('closes the child after completion without changing the terminal state', async () => {
    const h = harness();
    h.run.start();
    await h.run.whenTerminal();
    await assertNoProcess(h);
    assert.equal(h.run.state, 'completed');
    assert.equal(terminalTransitions(h.states), 1);
  });

  it('start is a no-op unless queued', async () => {
    const h = harness();
    h.run.start();
    h.run.start();
    await h.run.whenTerminal();
    h.run.start();
    await h.run.whenClosed();
    assert.equal(h.launches.length, 1);
    assert.equal(h.pids.length, 1);
    assert.equal(h.run.state, 'completed');
  });
});

describe('context window', () => {
  const model = (contextWindow: unknown) => ({ provider: 'stub', id: 'stub-model', contextWindow });

  it('is the context window of the model in the get_state response the run already requests', async () => {
    const h = harness({ stubOptions: { model: model(200_000) } });
    assert.equal(h.run.contextWindow, undefined);
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.equal(h.run.contextWindow, 200_000);
    await h.run.whenClosed();
    assert.equal(received(h.recordFile, 'get_state').length, 1);
    assert.deepEqual(
      readRecord(h.recordFile)
        .flatMap((entry) => (entry.received ? [entry.received.type] : []))
        .sort(),
      ['get_state', 'prompt'],
    );
  });

  it('is known while the run is running', async () => {
    const h = harness({ scenario: 'hang', stubOptions: { model: model(1_000_000) } });
    h.run.start();
    await waitForState(h.run, 'running');
    assert.equal(h.run.contextWindow, 1_000_000);
    await h.run.stop();
    assert.equal(h.run.contextWindow, 1_000_000);
    await assertNoProcess(h);
  });

  for (const [name, reported] of [
    ['no model', undefined],
    ['a null model', null],
    ['a model that is not an object', 'stub/model'],
    ['a model without a context window', { provider: 'stub', id: 'stub-model' }],
    ['a zero context window', model(0)],
    ['a negative context window', model(-1)],
    ['a context window that is not a number', model('200000')],
    ['a null context window', model(null)],
  ] as const) {
    it(`is undefined, and the run completes, when get_state reports ${name}`, async () => {
      const h = harness({ stubOptions: reported === undefined ? {} : { model: reported } });
      h.run.start();
      assert.equal(await h.run.whenTerminal(), 'completed');
      assert.equal(h.run.contextWindow, undefined);
      assert.equal(h.run.reason, undefined);
      await assertNoProcess(h);
    });
  }

  it('follows the model the child reports when the run is resumed', async () => {
    const sessionFile = existingFile(join(tempDir(), 'child-session.jsonl'));
    const windows = [200_000, 1_000_000];
    let launched = 0;
    const h = harness({
      buildLaunch: () => ({
        command: process.execPath,
        args: [STUB],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile, model: model(windows[launched++]) }) },
      }),
    });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.equal(h.run.contextWindow, 200_000);
    await h.run.whenClosed();

    await h.run.sendMessage('one more thing');
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.equal(h.run.contextWindow, 1_000_000);
    assert.equal(launched, 2);
    await assertNoProcess(h);
  });
});

describe('system prompt file', () => {
  it('is written with mode 0600 into the given directory and removed when the run ends', async () => {
    const dir = tempDir();
    const h = harness({ scenario: 'hang', systemPromptDir: dir });
    h.run.start();
    await waitForState(h.run, 'running');
    const file = h.launches[0].systemPromptFile;
    assert.equal(dirname(file), dir);
    assert.equal(readFileSync(file, 'utf8'), SYSTEM_PROMPT);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    await h.run.stop();
    await h.run.whenClosed();
    assert.equal(existsSync(file), false);
  });

  it('is removed when the run completes', async () => {
    const h = harness();
    h.run.start();
    await h.run.whenTerminal();
    await h.run.whenClosed();
    assert.equal(existsSync(h.launches[0].systemPromptFile), false);
  });

  it('is removed when the spawn fails', async () => {
    const h = harness({ command: join(tmpdir(), 'no-such-executable-for-run-test') });
    h.run.start();
    await h.run.whenTerminal();
    await h.run.whenClosed();
    assert.equal(existsSync(h.launches[0].systemPromptFile), false);
  });
});

describe('failed', () => {
  it('fails on a spawn error, with the error as the reason', async () => {
    const h = harness({ command: join(tmpdir(), 'no-such-executable-for-run-test') });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.match(h.run.reason ?? '', /ENOENT/);
    assert.deepEqual(h.states, ['starting', 'failed']);
    await h.run.whenClosed();
  });

  it('fails when the child exits at startup, keeping its stderr tail', async () => {
    const h = harness({ scenario: 'early-exit', stubOptions: { exitCode: 1, stderr: 'Error: model not found' } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.deepEqual(h.states, ['starting', 'failed']);
    assert.match(h.run.reason ?? '', /code 1/);
    assert.match(h.run.stderrTail, /Error: model not found/);
    await assertNoProcess(h);
  });

  it('fails when the prompt is rejected, with the rejection as the reason', async () => {
    const h = harness({ child: 'session', stubOptions: { rejectPrompt: 'prompt rejected by stub' } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.deepEqual(h.states, ['starting', 'failed']);
    assert.match(h.run.reason ?? '', /prompt rejected by stub/);
    await assertNoProcess(h);
  });

  it('fails when the child exits mid-run, with the exit code as the reason', async () => {
    const h = harness({ scenario: 'exit-mid-run', stubOptions: { exitCode: 3 } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.deepEqual(h.states, ['starting', 'running', 'failed']);
    assert.match(h.run.reason ?? '', /code 3/);
    await assertNoProcess(h);
  });

  it('fails when the child is killed mid-run, with the signal as the reason', async () => {
    const h = harness({ scenario: 'exit-mid-run', stubOptions: { signal: 'SIGKILL' } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.match(h.run.reason ?? '', /SIGKILL/);
    await assertNoProcess(h);
  });

  it('fails on a protocol timeout', async () => {
    const h = harness({ scenario: 'no-response', requestTimeoutMs: 100 });
    h.run.start();
    const startedAt = Date.now();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.ok(Date.now() - startedAt < 2_000);
    assert.match(h.run.reason ?? '', /tim(e|ed) ?out/i);
    await assertNoProcess(h);
  });

  it('fails when the last stop reason is error', async () => {
    const h = harness({ stubOptions: { stopReason: 'error' } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.deepEqual(h.states, ['starting', 'running', 'failed']);
    assert.ok(h.run.reason);
    await assertNoProcess(h);
  });
});

describe('stopped', () => {
  it('stop() aborts a running child and ends when agent_settled arrives', async () => {
    const h = harness({ scenario: 'hang', abortGraceMs: 2_000 });
    h.run.start();
    await waitForState(h.run, 'running');
    const startedAt = Date.now();
    assert.equal(await h.run.stop(), 'stopped');
    assert.ok(Date.now() - startedAt < 1_500, 'did not wait for the abort grace period');
    assert.equal(h.run.state, 'stopped');
    assert.deepEqual(h.states, ['starting', 'running', 'stopped']);
    await assertNoProcess(h);
    assert.equal(received(h.recordFile, 'abort').length, 1);
  });

  it('stop() closes a child that ignores abort after the abort grace period', async () => {
    const h = harness({
      scenario: 'ignore-abort',
      stubOptions: { ignoreStdinClose: true },
      abortGraceMs: 150,
      stdinCloseGraceMs: 100,
      sigtermGraceMs: 200,
    });
    h.run.start();
    await waitForState(h.run, 'running');
    const startedAt = Date.now();
    assert.equal(await h.run.stop(), 'stopped');
    await assertNoProcess(h);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 140, `closed after ${elapsed} ms`);
    assert.ok(elapsed < 2_500, `closed after ${elapsed} ms`);
    assert.equal(h.run.state, 'stopped');
    assert.equal(terminalTransitions(h.states), 1);
  });

  it('stop() records the given reason', async () => {
    const h = harness({ scenario: 'hang' });
    h.run.start();
    await waitForState(h.run, 'running');
    await h.run.stop('stopped by the user');
    assert.equal(h.run.reason, 'stopped by the user');
    await h.run.whenClosed();
  });

  it('an aborted signal stops a running run', async () => {
    const controller = new AbortController();
    const h = harness({ scenario: 'hang', signal: controller.signal });
    h.run.start();
    await waitForState(h.run, 'running');
    controller.abort();
    assert.equal(await h.run.whenTerminal(), 'stopped');
    assert.deepEqual(h.states, ['starting', 'running', 'stopped']);
    await assertNoProcess(h);
    assert.equal(received(h.recordFile, 'abort').length, 1);
  });

  it('a signal aborted before start stops the queued run without spawning', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness({ signal: controller.signal });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'stopped');
    await h.run.whenClosed();
    assert.equal(h.launches.length, 0);
    assert.equal(h.pids.length, 0);
  });

  it('maxTurns stops the run when the next turn starts', async () => {
    const h = harness({ maxTurns: 1, stubOptions: { eventDelayMs: 20 } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'stopped');
    assert.deepEqual(h.states, ['starting', 'running', 'stopped']);
    assert.match(h.run.reason ?? '', /maxTurns \(1\)/);
    assert.equal(h.run.transcript.turns, 1);
    await assertNoProcess(h);
    assert.equal(received(h.recordFile, 'abort').length, 1);
  });

  it('maxTurns does not count the aborted turn beyond the limit', async () => {
    const h = harness({ maxTurns: 1, scenario: 'hang-next-turn', stubOptions: { eventDelayMs: 5 } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'stopped');
    assert.equal(h.run.transcript.lastStopReason, 'aborted');
    assert.equal(h.run.transcript.turns, 1);
    await assertNoProcess(h);
  });

  it('maxTurns does not stop a run that ends naturally on its final allowed turn', async () => {
    const h = harness({ maxTurns: 2, stubOptions: { eventDelayMs: 20 } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.deepEqual(h.states, ['starting', 'running', 'completed']);
    assert.equal(h.run.reason, undefined);
    assert.equal(h.run.transcript.turns, 2);
    await h.run.whenClosed();
    assert.equal(received(h.recordFile, 'abort').length, 0);
  });

  it('stop while queued ends the run at once without spawning', async () => {
    const h = harness();
    assert.equal(await h.run.stop(), 'stopped');
    assert.deepEqual(h.states, ['stopped']);
    await h.run.whenClosed();
    h.run.start();
    assert.equal(h.launches.length, 0);
    assert.equal(h.pids.length, 0);
    assert.equal(h.run.state, 'stopped');
  });

  it('stop while starting ends the run and leaves no process', async () => {
    const h = harness({ scenario: 'hang' });
    h.run.start();
    assert.equal(h.run.state, 'starting');
    assert.equal(await h.run.stop(), 'stopped');
    assert.deepEqual(h.states, ['starting', 'stopped']);
    await assertNoProcess(h);
    for (const launch of h.launches) assert.equal(existsSync(launch.systemPromptFile), false);
  });

  it('double stop is a no-op: one abort, one terminal transition', async () => {
    const h = harness({ scenario: 'hang' });
    h.run.start();
    await waitForState(h.run, 'running');
    const [first, second] = await Promise.all([h.run.stop(), h.run.stop()]);
    assert.equal(first, 'stopped');
    assert.equal(second, 'stopped');
    assert.equal(await h.run.stop(), 'stopped');
    await assertNoProcess(h);
    assert.equal(received(h.recordFile, 'abort').length, 1);
    assert.equal(terminalTransitions(h.states), 1);
  });

  it('stop after completion keeps the completed state and emits nothing', async () => {
    const h = harness();
    h.run.start();
    await h.run.whenTerminal();
    const before = [...h.states];
    assert.equal(await h.run.stop(), 'completed');
    assert.equal(h.run.state, 'completed');
    assert.deepEqual(h.states, before);
    await h.run.whenClosed();
  });
});

describe('one terminal state (rule 1)', () => {
  it('drops events that arrive after the terminal state', async () => {
    const h = harness({ maxTurns: 1, stubOptions: { eventDelayMs: 20 }, abortGraceMs: 2_000 });
    h.run.start();
    await h.run.whenTerminal();
    const turns = h.run.transcript.turns;
    const text = h.run.transcript.lastAssistantText;
    await h.run.whenClosed();
    assert.equal(h.run.state, 'stopped');
    assert.equal(h.run.transcript.turns, turns);
    assert.equal(h.run.transcript.lastAssistantText, text);
    assert.equal(terminalTransitions(h.states), 1);
  });

  it('a stop racing a child exit yields exactly one terminal transition', async () => {
    const h = harness({ scenario: 'exit-mid-run', stubOptions: { exitCode: 3, eventDelayMs: 5 } });
    h.run.start();
    await waitForState(h.run, 'running');
    const stopped = h.run.stop();
    const terminal = await h.run.whenTerminal();
    assert.ok(terminal === 'stopped' || terminal === 'failed', terminal);
    assert.equal(await stopped, terminal);
    await assertNoProcess(h);
    assert.equal(h.run.state, terminal);
    assert.equal(terminalTransitions(h.states), 1);
  });
});

describe('steer', () => {
  it('a message to a running run is sent as steering and keeps the state', async () => {
    const h = harness({ scenario: 'hang' });
    h.run.start();
    await waitForState(h.run, 'running');
    await h.run.sendMessage('change course');
    assert.equal(h.run.state, 'running');
    await waitFor(() => received(h.recordFile, 'steer').length === 1, 'steer');
    assert.equal(received(h.recordFile, 'steer')[0].message, 'change course');
    assert.equal(h.launches.length, 1);
    await h.run.stop();
    await h.run.whenClosed();
  });
});

describe('resume (rule 6)', () => {
  it('a message to a terminal run starts a new child with --session on the same run', async () => {
    const sessionFile = existingFile(join(tempDir(), 'child-session.jsonl'));
    const h = harness({ child: 'session', stubOptions: { sessionFile } });
    h.run.start();
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.equal(h.run.sessionFile, sessionFile);
    assert.equal(h.run.transcript.lastAssistantText, 'answer: do the task');
    await h.run.whenClosed();
    const firstPid = h.pids[0];

    const sent = h.run.sendMessage('one more thing');
    assert.equal(h.run.state, 'starting');
    await sent;
    assert.equal(await h.run.whenTerminal(), 'completed');
    await assertNoProcess(h);

    assert.equal(h.run.agentId, 'a1b2c3');
    assert.deepEqual(h.states, ['starting', 'running', 'completed', 'starting', 'running', 'completed']);
    assert.equal(h.launches.length, 2);
    assert.equal(h.launches[0].resumeSessionFile, undefined);
    assert.equal(h.launches[1].resumeSessionFile, sessionFile);
    assert.equal(h.pids.length, 2);
    assert.notEqual(h.pids[1], firstPid);
    assert.equal(h.run.transcript.lastAssistantText, 'answer: one more thing');
    assert.deepEqual(
      received(h.recordFile, 'prompt').map((command) => command.message),
      ['do the task', 'one more thing'],
    );
    for (const launch of h.launches) assert.equal(existsSync(launch.systemPromptFile), false);
  });
});
