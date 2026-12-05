import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { createRun, type Run, type RunOptions } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { waitFor } from '../helpers/wait.ts';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A child that answers get_state and prompt, and whose stdout chunks the test writes. */
function fakeChild() {
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdout = Object.assign(new EventEmitter(), { destroy: () => {}, pause: () => {}, resume: () => {} });
  const stderr = Object.assign(new EventEmitter(), { destroy: () => {} });
  const write = (text: string) => stdout.emit('data', Buffer.from(text));
  let exited = false;
  const kill = (signal: NodeJS.Signals) => {
    if (!exited) {
      exited = true;
      setImmediate(() => {
        proc.emit('exit', null, signal);
        proc.emit('close', null, signal);
      });
    }
    return true;
  };
  let pending = '';
  stdin.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      const command = JSON.parse(pending.slice(0, newline)) as { id: string; type: string };
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
      const data = command.type === 'get_state' ? { sessionFile: '/tmp/session.jsonl' } : undefined;
      write(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data })}\n`);
    }
  });
  stdin.on('finish', () => kill('SIGTERM'));
  Object.assign(proc, { stdin, stdout, stderr, pid: 515151, kill });
  const spawn = asSpawn(() => proc);
  return { spawn, write };
}

function createFakeRun(spawn: RunOptions['spawn']): Run {
  const dir = mkdtempSync(join(tmpdir(), 'run-overflow-'));
  tempDirs.push(dir);
  return createRun({
    agentId: 'f00f00',
    type: 'general-purpose',
    description: 'overflow',
    prompt: 'do the task',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: dir,
    buildLaunch: () => ({ command: 'pi', args: [] }),
    spawn,
    maxLineBytes: 1024,
    requestTimeoutMs: 2_000,
    stdinCloseGraceMs: 100,
    sigtermGraceMs: 100,
  });
}

const settled = `${JSON.stringify({ type: 'agent_settled' })}\n`;
const oversized = `{"type":"big","pad":"${'a'.repeat(2048)}"}\n`;

describe('a run whose child overflows the line budget after agent_settled', () => {
  for (const [name, writeChunks] of [
    ['in the same chunk', (write: (text: string) => void) => write(settled + oversized)],
    [
      'in the next chunk',
      (write: (text: string) => void) => {
        write(settled);
        write(oversized);
      },
    ],
  ] as const) {
    it(`fails with the line limit as the reason when the overflow arrives ${name}`, async () => {
      const fake = fakeChild();
      const run = createFakeRun(fake.spawn);
      run.start();
      await waitFor(() => run.state === 'running', 'state running', { intervalMs: 2 });
      writeChunks(fake.write);
      assert.equal(await run.whenTerminal(), 'failed');
      assert.match(run.reason ?? '', /\b1024 bytes\b/);
      assert.match(run.reason ?? '', /line/i);
      await run.whenClosed();
    });
  }
});
