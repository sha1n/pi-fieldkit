import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MAX_OUTPUT_BYTES } from '../../extensions/subagents/output.ts';
import { startRpcChild, type RpcChild, type RpcResponse } from '../../extensions/subagents/rpc-child.ts';
import { fakeSpawner, flush, type FakeChild } from './fixtures/fake-child.ts';

// The fake child answers only the commands it knows; this one stays pending until the test answers it.
const COMMAND = 'custom_probe';
const malformed = (command: string) => `malformed ${command} response from the subagent`;

const uncaught: unknown[] = [];
const recordUncaught = (error: unknown) => uncaught.push(error);
beforeEach(() => {
  uncaught.length = 0;
  process.on('uncaughtException', recordUncaught);
});
afterEach(() => {
  process.off('uncaughtException', recordUncaught);
});

interface Harness {
  rpc: RpcChild;
  child: FakeChild;
}

function harness(): Harness {
  const spawner = fakeSpawner({ exitOnEof: true });
  const rpc = startRpcChild({
    command: 'fake-pi',
    args: [],
    spawn: spawner.spawn,
    requestTimeoutMs: 2_000,
    stdinCloseGraceMs: 50,
    sigtermGraceMs: 50,
  });
  return { rpc, child: spawner.children[0] };
}

/** Records the request's settlement without leaving a rejection unhandled. */
function track(promise: Promise<RpcResponse>): {
  settled: () => boolean;
  result: Promise<{ ok: true; response: RpcResponse } | { ok: false; error: unknown }>;
} {
  let done = false;
  const result = promise.then(
    (response) => {
      done = true;
      return { ok: true as const, response };
    },
    (error: unknown) => {
      done = true;
      return { ok: false as const, error };
    },
  );
  return { settled: () => done, result };
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const line = (record: unknown) => `${JSON.stringify(record)}\n`;

async function expectRejected(promise: ReturnType<typeof track>, message: string): Promise<void> {
  const outcome = await within(promise.result, 1_000, 'the request');
  assert.equal(outcome.ok, false, 'a malformed response must not resolve the request');
  if (outcome.ok) return;
  assert.ok(outcome.error instanceof Error);
  assert.equal(outcome.error.message, message);
}

/** A later well-formed response still settles its request: dispatch survived the malformed record. */
async function assertDispatchAlive(h: Harness, id: string): Promise<void> {
  const later = track(h.rpc.request({ type: COMMAND }));
  h.child.writeStdout(line({ type: 'response', id, command: COMMAND, success: true, data: 'still alive' }));
  const outcome = await within(later.result, 1_000, 'the later request');
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.response.data, 'still alive');
}

afterEach(async () => {
  await flush();
  assert.deepEqual(uncaught, [], 'a response record must never throw out of the line handler');
});

describe('rpc responses are settled only when well formed', () => {
  it('rejects a failure whose error has no primitive conversion with the protocol error, without throwing', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    // JSON cannot carry functions; an object whose toString and valueOf are not callable throws on string coercion.
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: false, error: { toString: 1, valueOf: 1 } }));
    await expectRejected(pending, malformed(COMMAND));
    await assertDispatchAlive(h, 'req-2');
    await h.rpc.close();
  });

  it('keeps dispatching the records that follow a malformed response in the same chunk', async () => {
    const h = harness();
    const first = track(h.rpc.request({ type: COMMAND }));
    const second = track(h.rpc.request({ type: COMMAND }));
    h.child.writeStdout(
      line({ type: 'response', id: 'req-1', command: COMMAND, success: false, error: { toString: 1, valueOf: 1 } }) +
        line({ type: 'response', id: 'req-2', command: COMMAND, success: true, data: 'second' }),
    );
    await expectRejected(first, malformed(COMMAND));
    const outcome = await within(second.result, 1_000, 'the second request');
    assert.equal(outcome.ok, true);
    await h.rpc.close();
  });

  for (const success of ['false', 'true', 1, 0, null, {}, []] as const) {
    it(`treats success ${JSON.stringify(success)} as malformed, not as success or failure`, async () => {
      const h = harness();
      const pending = track(h.rpc.request({ type: COMMAND }));
      h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success, data: 'data', error: 'child error' }));
      await expectRejected(pending, malformed(COMMAND));
      await assertDispatchAlive(h, 'req-2');
      await h.rpc.close();
    });
  }

  it('treats a response without success as malformed', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, data: 'data' }));
    await expectRejected(pending, malformed(COMMAND));
    await h.rpc.close();
  });

  for (const error of [42, true, ['child error'], { message: 'child error' }, null] as const) {
    it(`treats a failure with error ${JSON.stringify(error)} as malformed`, async () => {
      const h = harness();
      const pending = track(h.rpc.request({ type: COMMAND }));
      h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: false, error }));
      await expectRejected(pending, malformed(COMMAND));
      await h.rpc.close();
    });
  }

  it('rejects a failure without an error with the fixed failure text', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: false }));
    await expectRejected(pending, `${COMMAND} failed`);
    await h.rpc.close();
  });

  it('rejects a failure with a string error with that error', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: false, error: 'the child refused' }));
    await expectRejected(pending, 'the child refused');
    await h.rpc.close();
  });

  for (const command of [undefined, 'prompt', 42, `${COMMAND} `, COMMAND.toUpperCase()] as const) {
    it(`rejects a response for the pending id whose command is ${JSON.stringify(command)} as malformed, naming the pending command`, async () => {
      const h = harness();
      const pending = track(h.rpc.request({ type: COMMAND }));
      h.child.writeStdout(line({ type: 'response', id: 'req-1', command, success: true, data: 'data' }));
      await expectRejected(pending, malformed(COMMAND));
      await h.rpc.close();
    });
  }

  it('names the pending command in the protocol error, never text from the record', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: 'x'.repeat(100_000), success: 'yes' }));
    await expectRejected(pending, malformed(COMMAND));
    await h.rpc.close();
  });

  it('does not settle or consume a pending request with a response for another id', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    const ignoredBefore = h.rpc.ignoredLines;
    h.child.writeStdout(
      line({ type: 'response', id: 'req-99', command: COMMAND, success: true, data: 'other' }) +
        line({ type: 'response', id: 'req-99', command: COMMAND, success: false, error: { toString: 1, valueOf: 1 } }) +
        line({ type: 'response', id: 1, command: COMMAND, success: true }) +
        line({ type: 'response', command: COMMAND, success: true }),
    );
    await flush(10);
    assert.equal(pending.settled(), false, 'a response for another id settled the pending request');
    assert.equal(h.rpc.ignoredLines, ignoredBefore + 4);
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: true, data: 'mine' }));
    const outcome = await within(pending.result, 1_000, 'the pending request');
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.equal(outcome.response.data, 'mine');
    await h.rpc.close();
  });

  it('a malformed response settles only its own request', async () => {
    const h = harness();
    const first = track(h.rpc.request({ type: COMMAND }));
    const second = track(h.rpc.request({ type: 'other_probe' }));
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: 1 }));
    await expectRejected(first, malformed(COMMAND));
    await flush(10);
    assert.equal(second.settled(), false);
    h.child.writeStdout(line({ type: 'response', id: 'req-2', command: 'other_probe', success: true }));
    assert.equal((await within(second.result, 1_000, 'the second request')).ok, true);
    await h.rpc.close();
  });

  it('bounds a long child error in the rejection to MAX_OUTPUT_BYTES, keeping its head', async () => {
    const h = harness();
    const pending = track(h.rpc.request({ type: COMMAND }));
    const error = `child error head ${'é'.repeat(200_000)}`;
    h.child.writeStdout(line({ type: 'response', id: 'req-1', command: COMMAND, success: false, error }));
    const outcome = await within(pending.result, 1_000, 'the request');
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.ok(outcome.error instanceof Error);
    const message = outcome.error.message;
    assert.ok(message.startsWith('child error head '), 'the head of the child error is kept');
    assert.ok(Buffer.byteLength(message, 'utf8') <= MAX_OUTPUT_BYTES, `rejection is ${Buffer.byteLength(message, 'utf8')} bytes`);
    assert.ok(!message.includes('\uFFFD'), 'the cut does not split a UTF-8 sequence');
    await h.rpc.close();
  });
});
