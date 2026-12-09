import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './helpers/wait.ts';

const script = fileURLToPath(new URL('../scripts/run-with-deadline.ts', import.meta.url));
const recorder = fileURLToPath(new URL('./helpers/record-process-kill.ts', import.meta.url));

interface RunResult {
  code: number | string | null;
  stderr: string;
  ms: number;
  /** Milliseconds from sending `signalWhenReady` to the wrapper's exit. */
  msAfterSignal?: number;
}

/** Runs the wrapper; with `killLog`, every `process.kill` call it makes is appended to that file. */
function run(args: string[], signalWhenReady?: NodeJS.Signals, killLog?: string): Promise<RunResult> {
  const started = Date.now();
  let signaledAt: number | undefined;
  const argv = killLog ? ['--import', recorder, script, ...args] : [script, ...args];
  const env = killLog ? { ...process.env, RECORD_PROCESS_KILL_FILE: killLog } : process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { stdio: ['ignore', 'ignore', 'pipe'], env });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (signalWhenReady && stderr.includes('ready')) {
        signaledAt = Date.now();
        child.kill(signalWhenReady);
        signalWhenReady = undefined;
      }
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      const now = Date.now();
      resolve({ code: code ?? signal, stderr, ms: now - started, msAfterSignal: signaledAt === undefined ? undefined : now - signaledAt });
    });
  });
}

const killLogDir = mkdtempSync(join(tmpdir(), 'run-with-deadline-'));
after(() => rmSync(killLogDir, { recursive: true, force: true }));
let killLogs = 0;
const newKillLog = () => join(killLogDir, `kills-${killLogs++}.jsonl`);

/** The process-group signals (negative pid) the wrapper sent, in order. */
function groupSignals(killLog: string): { pid: number; signal: string | number }[] {
  if (!existsSync(killLog)) return [];
  return readFileSync(killLog, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { pid: number; signal: string | number })
    .filter((call) => call.pid < 0);
}

const leaderPid = (stderr: string) => {
  const pid = Number(/pid=(\d+)/.exec(stderr)?.[1]);
  assert.ok(pid > 0, stderr);
  return pid;
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('passes through a zero exit code', async () => {
  const result = await run(['10', process.execPath, '-e', '']);
  assert.equal(result.code, 0);
});

test('passes through a non-zero exit code', async () => {
  const result = await run(['10', process.execPath, '-e', 'process.exit(3)']);
  assert.equal(result.code, 3);
});

test('fails a command that outlives the deadline', async () => {
  const result = await run(['1', process.execPath, '-e', 'setInterval(() => {}, 1000)']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /deadline of 1s/);
  assert.ok(result.ms < 5000, `took ${result.ms}ms`);
});

test('kills grandchildren of a command that outlives the deadline', async () => {
  const spawnGrandchild = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.error('grandchild=' + grandchild.pid);
    setInterval(() => {}, 1000);
  `;
  const result = await run(['1', process.execPath, '-e', spawnGrandchild]);
  assert.equal(result.code, 1);
  const pid = Number(/grandchild=(\d+)/.exec(result.stderr)?.[1]);
  assert.ok(pid > 0, result.stderr);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(isAlive(pid), false);
});

test('rejects a missing or invalid deadline', async () => {
  const result = await run(['soon', process.execPath, '-e', '']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /usage/i);
});

const hangAndReportPid = `console.error('ready pid=' + process.pid); setInterval(() => {}, 1000);`;

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const) {
  test(`forwards ${signal} to the command and exits ${code}`, { timeout: 5000 }, async () => {
    const result = await run(['10', process.execPath, '-e', hangAndReportPid], signal);
    assert.equal(result.code, code);
    const pid = Number(/pid=(\d+)/.exec(result.stderr)?.[1]);
    assert.ok(pid > 0, result.stderr);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(isAlive(pid), false);
  });
}

test('exits 128 plus the signal number when the command dies by a signal', async () => {
  const result = await run(['10', process.execPath, '-e', `process.kill(process.pid, 'SIGTERM')`]);
  assert.equal(result.code, 143);
});

// Once the command has been reaped its pid, and so its process group id, can be reused by an unrelated process.
describe('signals the process group only while the command has not exited', () => {
  for (const [name, source, code] of [
    ['exits 0', '', 0],
    ['exits non-zero', 'process.exit(3)', 3],
    ['dies by its own signal', `process.kill(process.pid, 'SIGTERM')`, 143],
  ] as const) {
    test(`sends no group signal when the command ${name} on its own`, async () => {
      const killLog = newKillLog();
      const result = await run(['10', process.execPath, '-e', source], undefined, killLog);
      assert.equal(result.code, code);
      assert.deepEqual(groupSignals(killLog), []);
    });
  }

  test('sends SIGKILL to the group once at the deadline and nothing after the command exits', async () => {
    const killLog = newKillLog();
    const result = await run(['1', process.execPath, '-e', hangAndReportPid], undefined, killLog);
    assert.equal(result.code, 1);
    assert.deepEqual(groupSignals(killLog), [{ pid: -leaderPid(result.stderr), signal: 'SIGKILL' }]);
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    test(`forwards ${signal} to the group once and sends nothing after a command that exits on it`, { timeout: 5000 }, async () => {
      const killLog = newKillLog();
      const result = await run(['10', process.execPath, '-e', hangAndReportPid], signal, killLog);
      assert.deepEqual(groupSignals(killLog), [{ pid: -leaderPid(result.stderr), signal }]);
    });
  }
});

/** The grace period between forwarding a cancellation signal to the group and escalating to SIGKILL. */
const CANCEL_GRACE_MS = 5000;
const ignoreSignalsAndReportPid = `
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {});
  console.error('ready pid=' + process.pid);
  setInterval(() => {}, 1000);
`;

describe(`escalates to SIGKILL ${CANCEL_GRACE_MS} ms after forwarding a cancellation signal the command ignores`, {
  concurrency: true,
}, () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    test(`kills a command that ignores ${signal} after the grace period, well before the deadline`, { timeout: 20_000 }, async () => {
      const killLog = newKillLog();
      const result = await run(['12', process.execPath, '-e', ignoreSignalsAndReportPid], signal, killLog);
      const pid = leaderPid(result.stderr);
      assert.equal(result.code, 137, 'exits 128 plus SIGKILL, the signal the command died by');
      assert.ok(
        result.msAfterSignal !== undefined && result.msAfterSignal >= CANCEL_GRACE_MS - 100,
        `escalated after ${result.msAfterSignal}ms`,
      );
      assert.ok(result.msAfterSignal < CANCEL_GRACE_MS + 3000, `escalated after ${result.msAfterSignal}ms`);
      assert.deepEqual(groupSignals(killLog), [
        { pid: -pid, signal },
        { pid: -pid, signal: 'SIGKILL' },
      ]);
      await sleep(200);
      assert.equal(isAlive(pid), false);
    });
  }
});
