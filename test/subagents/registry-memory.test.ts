import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry, type SubagentRunRecord } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput, RunState } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';
import { waitFor } from '../helpers/wait.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];

const pids: number[] = [];
const tempDirs: string[] = [];
/** The session directory of every harness, at its real path: a resume checks it with symbolic links resolved. */
const SESSIONS = realpathSync(mkdtempSync(join(tmpdir(), 'sessions-')));
tempDirs.push(SESSIONS);
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const pid of pids) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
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

/** Spawned children are held only weakly, so a test can observe whether the registry still retains them. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'registry-memory-test-'));
  tempDirs.push(dir);
  const resolved: string[] = [];
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const children: Array<WeakRef<ChildProcess>> = [];
  const spawn = asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    if (proc.pid !== undefined) pids.push(proc.pid);
    children.push(new WeakRef(proc));
    return proc;
  });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: ({ agentId, type }) => {
      resolved.push(agentId);
      return {
        systemPrompt: `You are a ${type} test subagent.\n`,
        buildLaunch: (input: LaunchInput): ChildLaunch => {
          launches.push({ agentId, input });
          const script = type === 'session' ? [SESSION_CHILD] : [STUB, '--scenario', type];
          return {
            command: process.execPath,
            args: script,
            cwd: import.meta.dirname,
            env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile: existingFile(join(SESSIONS, `${agentId}.jsonl`)) }) },
          };
        },
      };
    },
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      sessionDir: SESSIONS,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, resolved, launches, children };
}

function entry(data: Partial<SubagentRunRecord> & { agentId: string; status: SubagentRunRecord['status'] }) {
  return {
    type: 'custom',
    customType: SUBAGENT_RUN_ENTRY,
    data: {
      type: 'session',
      description: `restored ${data.agentId}`,
      background: false,
      sessionFile: existingFile(join(SESSIONS, `${data.agentId}.jsonl`)),
      model: 'stub/model',
      usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0.5 },
      turns: 2,
      startedAt: 1_000,
      endedAt: 2_000,
      ...data,
    },
  };
}

async function collect(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

describe('restore keeps compact records (issue #22)', () => {
  it('resolves no child for restored runs until one is resumed', () => {
    const h = harness();
    h.registry.restore([
      entry({ agentId: 'aaaaaa', status: 'completed' }),
      entry({ agentId: 'bbbbbb', status: 'failed' }),
      entry({ agentId: 'cccccc', status: 'running', endedAt: undefined }),
    ]);
    assert.deepEqual(h.resolved, []);
    const views = h.registry.list();
    assert.deepEqual(
      views.map((view) => [view.agentId, view.state, view.sessionFile, view.turns, view.usage.cost]),
      [
        ['aaaaaa', 'completed', join(SESSIONS, 'aaaaaa.jsonl'), 2, 0.5],
        ['bbbbbb', 'failed', join(SESSIONS, 'bbbbbb.jsonl'), 2, 0.5],
        ['cccccc', 'interrupted', join(SESSIONS, 'cccccc.jsonl'), 2, 0.5],
      ],
    );
    assert.equal(views[0]!.transcript.released, true, 'a restored run has no transcript in memory');
  });

  it('materializes a restored run on resume and completes it from its session file', async () => {
    const h = harness();
    h.registry.restore([entry({ agentId: 'aaaaaa', status: 'completed' }), entry({ agentId: 'bbbbbb', status: 'completed' })]);
    assert.deepEqual(h.resolved, []);
    h.registry.resume('aaaaaa', 'one more thing', { background: false });
    const outcome = await h.registry.wait('aaaaaa');
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'completed');
    assert.equal(outcome.summary.finalText, 'answer: one more thing');
    assert.deepEqual(h.resolved, ['aaaaaa']);
    assert.equal(h.launches[0]?.input.resumeSessionFile, join(SESSIONS, 'aaaaaa.jsonl'));
    assert.equal(h.registry.get('bbbbbb')?.state, 'completed');
  });
});

describe('a finished run keeps no child (issue #22)', () => {
  it('releases the RPC child once the run ends and its process exits, and still resumes', async () => {
    const h = harness();
    const view = h.registry.start({ type: 'session', description: 'task', prompt: 'P'.repeat(100_000) });
    const outcome = await h.registry.wait(view.agentId);
    assert.equal(outcome.kind, 'terminal');
    await waitFor(() => pids.every((pid) => !isAlive(pid)), 'no child process');
    await waitFor(() => TERMINAL.includes(h.registry.get(view.agentId)!.state), 'terminal');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await collect();
    assert.equal(h.children.length, 1);
    assert.equal(h.children[0]!.deref(), undefined, 'the finished run no longer retains its child process');

    h.registry.resume(view.agentId, 'and again', { background: false });
    const resumed = await h.registry.wait(view.agentId);
    assert.equal(resumed.kind, 'terminal');
    if (resumed.kind !== 'terminal') return;
    assert.equal(resumed.summary.status, 'completed');
    assert.equal(resumed.summary.finalText, 'answer: and again');
    assert.equal(h.launches.at(-1)?.input.resumeSessionFile, h.registry.get(view.agentId)?.sessionFile);
  });
});
