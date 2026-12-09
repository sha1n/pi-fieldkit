import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createRun, type Run, type RunOptions } from '../../extensions/subagents/run.ts';
import { MAX_EVENT_DEPTH } from '../../extensions/subagents/transcript.ts';
import { waitFor } from '../helpers/wait.ts';
import { fakeSpawner, flush, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';

// Event shapes follow pi 1.8.0: `turn_end` carries the assistant message and its tool results
// (pi-agent-core dist/types.d.ts:468-472, dist/agent-loop.js:156 and :185) and `message_end` the message
// (types.d.ts:479-481); pi writes each event as one JSON line (pi-coding-agent dist/modes/rpc/rpc-mode.js:241).

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-deep-event-')));
  tempDirs.push(dir);
  return dir;
}

/** JSON text of nested arrays one level deeper than any record may be; written to the child's stdout as is. */
const overDeepJson = () => `${'['.repeat(MAX_EVENT_DEPTH + 1)}0${']'.repeat(MAX_EVENT_DEPTH + 1)}`;

/** One stdout line: the event's JSON with the over-deep JSON text spliced in where `marker` stands. */
function lineWithDeepValue(event: unknown, marker: string): string {
  const json = JSON.stringify(event);
  const at = json.indexOf(JSON.stringify(marker));
  assert.ok(at !== -1, 'the event holds the marker');
  return `${json.slice(0, at)}${overDeepJson()}${json.slice(at + JSON.stringify(marker).length)}\n`;
}

const line = (event: unknown) => `${JSON.stringify(event)}\n`;
const DEEP = '__over_deep__';

const assistant = (extra: Record<string, unknown> = {}) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id: 'call-1', name: 'custom', arguments: { value: DEEP } }],
  api: 'test',
  provider: 'test',
  model: 'test',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  stopReason: 'toolUse',
  timestamp: 1,
  ...extra,
});

async function startedRun(extra: Partial<RunOptions> = {}): Promise<{ run: Run; child: FakeChild; spawner: FakeSpawner }> {
  const sessionDir = tempDir();
  const spawner = fakeSpawner({ exitOnEof: true, sessionDir });
  const run = createRun({
    agentId: 'd0d0d0',
    type: 'general-purpose',
    description: 'deep event run',
    prompt: 'do the task',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: tempDir(),
    sessionDir,
    buildLaunch: () => ({ command: 'fake-pi', args: [], cwd: import.meta.dirname }),
    spawn: spawner.spawn,
    requestTimeoutMs: 5_000,
    abortGraceMs: 2_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
    ...extra,
  });
  run.start();
  await waitFor(() => run.state === 'running', 'the run to be running', { intervalMs: 2 });
  return { run, child: spawner.children.at(-1)!, spawner };
}

describe('a run applies the lifecycle of an over-deep event', () => {
  it('maxTurns stops the run when the over-deep turn_end reaches the limit', async () => {
    const { run, child } = await startedRun({ maxTurns: 1 });
    child.writeStdout(line({ type: 'turn_start' }));
    child.writeStdout(lineWithDeepValue({ type: 'turn_end', message: assistant(), toolResults: [] }, DEEP));
    child.writeStdout(line({ type: 'turn_start' }));
    await flush(20);
    // A run that missed the limit would run on; settling it then ends it as completed instead of stopped.
    if (run.state === 'running') child.settle();
    assert.equal(await run.whenTerminal(), 'stopped');
    assert.match(run.reason ?? '', /maxTurns \(1\)/);
    assert.equal(run.transcript.turns, 1);
    assert.ok(
      child.commands.some((command) => command.type === 'abort'),
      'the turn beyond the limit is aborted',
    );
    await run.whenClosed();
  });

  it('fails the run with the error text of an over-deep last assistant message', async () => {
    const { run, child } = await startedRun();
    const errorMessage = 'provider failed: overloaded';
    child.writeStdout(line({ type: 'message_start', message: { ...assistant(), content: [] } }));
    child.writeStdout(lineWithDeepValue({ type: 'message_end', message: assistant({ stopReason: 'error', errorMessage }) }, DEEP));
    child.settle();
    assert.equal(await run.whenTerminal(), 'failed');
    assert.equal(run.reason, errorMessage);
    await run.whenClosed();
  });
});
