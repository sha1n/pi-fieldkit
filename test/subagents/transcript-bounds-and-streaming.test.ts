import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_OUTPUT_BYTES } from '../../extensions/subagents/output.ts';
import { createRegistry, type Notification, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, RunState } from '../../extensions/subagents/run.ts';
import { createTranscript } from '../../extensions/subagents/transcript.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];
const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');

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

function assistantEnd(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra },
  };
}

describe('released transcript keeps a bounded summary', () => {
  const big = 'A'.repeat(1_000_000);
  const bigLines = Array.from({ length: 50_000 }, (_, i) => `line ${i}`).join('\n');

  function largeRun() {
    const t = createTranscript();
    t.apply({ type: 'extension_error', extensionPath: '/ext.ts', event: 'tool_call', error: big });
    for (let i = 0; i < 100; i++) {
      t.apply({ type: 'extension_error', extensionPath: `/ext${i}.ts`, event: 'tool_call', error: `e${i} ${'x'.repeat(10_000)}` });
    }
    t.apply({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: big } });
    t.apply(assistantEnd(bigLines));
    t.apply(assistantEnd(big, { stopReason: 'error', errorMessage: big }));
    return t;
  }

  it('keeps the start of the last assistant text within the output budget, and drops the error the run consumed', () => {
    const t = largeRun();
    const live = t.lastErrorMessage ?? '';
    assert.ok(live.length > 0 && big.startsWith(live.slice(0, 100)), 'the live transcript keeps the start of the error');
    assert.ok(byteLength(live) < byteLength(big), 'the live error is bounded');
    t.release();
    const text = t.lastAssistantText ?? '';
    assert.ok(byteLength(text) <= MAX_OUTPUT_BYTES, `lastAssistantText keeps ${byteLength(text)} bytes`);
    assert.ok(text.length > 0 && big.startsWith(text.slice(0, 100)));
    assert.equal(t.lastErrorMessage, undefined, 'a released transcript keeps no error message');
    assert.equal(t.lastStopReason, undefined, 'a released transcript keeps no stop reason');
  });

  it('keeps activity lines and extension errors within the output budget', () => {
    const t = largeRun();
    t.release();
    for (const line of t.activity) assert.ok(byteLength(line) <= MAX_OUTPUT_BYTES, `activity line of ${byteLength(line)} bytes`);
    const errors = JSON.stringify(t.extensionErrors);
    assert.ok(byteLength(errors) <= MAX_OUTPUT_BYTES, `extension errors keep ${byteLength(errors)} bytes`);
  });

  it('keeps small values unchanged', () => {
    const t = createTranscript();
    t.apply({ type: 'extension_error', extensionPath: '/ext.ts', event: 'tool_call', error: 'boom' });
    t.apply(assistantEnd('Short answer.\nSecond line.'));
    t.release();
    assert.equal(t.lastAssistantText, 'Short answer.\nSecond line.');
    assert.deepEqual(t.activity, ['Short answer.']);
    assert.deepEqual(t.extensionErrors, [{ extensionPath: '/ext.ts', event: 'tool_call', error: 'boom' }]);
  });
});

describe('streaming tool-call arguments', () => {
  function update(event: Record<string, unknown>) {
    return { type: 'message_update', assistantMessageEvent: { contentIndex: 0, ...event } };
  }

  it('accumulates toolcall_delta into partialJson until toolcall_end', () => {
    const t = createTranscript();
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    t.apply(update({ type: 'toolcall_start', id: 'call_1', toolName: 'read' }));
    t.apply(update({ type: 'toolcall_delta', delta: '{"path":' }));
    t.apply(update({ type: 'toolcall_delta', delta: '"README.md"}' }));
    const block = t.streaming?.content[0] as Record<string, unknown>;
    assert.equal(block.type, 'toolCall');
    assert.equal(block.id, 'call_1');
    assert.equal(block.name, 'read');
    assert.equal(block.partialJson, '{"path":"README.md"}');

    const toolCall = { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'README.md' } };
    t.apply(update({ type: 'toolcall_end', toolCall }));
    assert.deepEqual(t.streaming?.content[0], toolCall);
  });
});

describe('partial assistant text survives a mid-message end', () => {
  function harness(): { registry: Registry; notifications: Notification[] } {
    const dir = mkdtempSync(join(tmpdir(), 'transcript-streaming-'));
    tempDirs.push(dir);
    const notifications: Notification[] = [];
    const spawn = asSpawn((cmd: string, args: readonly string[], options: Record<string, unknown>) => {
      const proc = nodeSpawn(cmd, args, options);
      spawned.push(proc);
      return proc;
    });
    const registry = createRegistry({
      maxConcurrent: 4,
      resolveChild: ({ agentId, type }) => ({
        systemPrompt: 'You are a test subagent.\n',
        buildLaunch: (): ChildLaunch => ({
          command: process.execPath,
          args: [STUB, '--scenario', type],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile: join(dir, `${agentId}.jsonl`) }) },
        }),
      }),
      runDefaults: {
        spawn,
        systemPromptDir: dir,
        requestTimeoutMs: 2_000,
        abortGraceMs: 200,
        stdinCloseGraceMs: 200,
        sigtermGraceMs: 200,
      },
      appendEntry: () => {},
      notify: (notification) => notifications.push(notification),
      isCurrent: () => true,
    });
    registries.push(registry);
    return { registry, notifications };
  }

  /** The stub streams its partial message right after accepting the prompt. */
  const streamed = async (registry: Registry, agentId: string) => {
    await waitFor(() => registry.get(agentId)?.state === 'running', 'running');
    await new Promise((resolve) => setTimeout(resolve, 100));
  };

  it('a child that exits mid-message fails with the streamed text as its final text', async () => {
    const { registry } = harness();
    const { agentId } = registry.start({ type: 'exit-mid-run', description: 'exit', prompt: 'p' });
    const outcome = await registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    assert.ok(outcome.kind === 'terminal');
    assert.equal(outcome.summary.status, 'failed');
    assert.equal(outcome.summary.finalText, 'working');
  });

  it('a run stopped by abort mid-message keeps the streamed text', async () => {
    const { registry } = harness();
    const { agentId } = registry.start({ type: 'hang', description: 'hang', prompt: 'p' });
    const waiting = registry.wait(agentId);
    await streamed(registry, agentId);
    await registry.stop(agentId);
    const outcome = await waiting;
    assert.ok(outcome.kind === 'terminal');
    assert.equal(outcome.summary.status, 'stopped');
    assert.equal(outcome.summary.finalText, 'working');
  });

  it('a run stopped by abort escalation mid-message keeps the streamed text', async () => {
    const { registry, notifications } = harness();
    const { agentId } = registry.start({ type: 'ignore-abort', description: 'escalate', prompt: 'p', background: true });
    await streamed(registry, agentId);
    await registry.stop(agentId);
    await waitFor(() => TERMINAL.includes(registry.get(agentId)?.state as RunState), 'terminal');
    await waitFor(() => notifications.length === 1, 'notification');
    assert.equal(notifications[0].summary.status, 'stopped');
    assert.equal(notifications[0].summary.finalText, 'working');
  });
});
