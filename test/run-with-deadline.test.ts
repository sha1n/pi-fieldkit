import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/run-with-deadline.ts', import.meta.url));

function run(args: string[], signalWhenReady?: NodeJS.Signals): Promise<{ code: number | string | null; stderr: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (signalWhenReady && stderr.includes('ready')) {
        child.kill(signalWhenReady);
        signalWhenReady = undefined;
      }
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code: code ?? signal, stderr, ms: Date.now() - started }));
  });
}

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
