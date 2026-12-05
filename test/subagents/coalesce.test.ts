import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { enableMockTimers } from '../helpers/mock-timers.ts';

const { COALESCE_MS, createCoalescer } = await import('../../extensions/subagents/ui/coalesce.ts');

beforeEach(enableMockTimers);
afterEach(() => mock.timers.reset());

/** Requests on every millisecond for `ms` milliseconds. */
function burst(request: () => void, ms: number): void {
  for (let t = 0; t < ms; t++) {
    request();
    mock.timers.tick(1);
  }
}

describe('COALESCE_MS', () => {
  it('bounds redraws to at most 20 per second while keeping latency at a quarter second or less', () => {
    assert.ok(COALESCE_MS >= 50, `COALESCE_MS is ${COALESCE_MS}`);
    assert.ok(COALESCE_MS <= 250, `COALESCE_MS is ${COALESCE_MS}`);
  });
});

describe('createCoalescer', () => {
  it('never calls back synchronously from request', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    coalescer.request();
    assert.equal(calls, 0);
    coalescer.dispose();
  });

  it('calls back once within the interval of a request', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    coalescer.request();
    mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1);
    coalescer.dispose();
  });

  it('collapses many requests within one interval into one call', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    for (let i = 0; i < 1_000; i++) coalescer.request();
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(calls, 1);
    coalescer.dispose();
  });

  it('calls back a bounded number of times per second under a continuous stream of requests', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    burst(() => coalescer.request(), 1_000);
    assert.ok(calls <= Math.ceil(1_000 / COALESCE_MS) + 1, `${calls} calls in one second`);
    assert.ok(calls >= Math.floor(1_000 / COALESCE_MS) - 1, `${calls} calls in one second: requests must not starve`);
    coalescer.dispose();
  });

  it('spaces calls at least the interval apart', () => {
    const at: number[] = [];
    const coalescer = createCoalescer(() => void at.push(Date.now()));
    burst(() => coalescer.request(), 1_000);
    for (let i = 1; i < at.length; i++) assert.ok(at[i]! - at[i - 1]! >= COALESCE_MS, `calls at ${at.join(', ')}`);
    coalescer.dispose();
  });

  it('never drops the last request of a burst', () => {
    const seen: number[] = [];
    let latest = 0;
    const coalescer = createCoalescer(() => void seen.push(latest));
    for (let i = 1; i <= 537; i++) {
      latest = i;
      coalescer.request();
      mock.timers.tick(1);
    }
    mock.timers.tick(COALESCE_MS);
    assert.equal(seen.at(-1), 537);
    coalescer.dispose();
  });

  it('honors a custom interval', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++, 500);
    burst(() => coalescer.request(), 1_000);
    mock.timers.tick(500);
    assert.ok(calls <= 3, `${calls} calls`);
    assert.ok(calls >= 2, `${calls} calls`);
    coalescer.dispose();
  });

  it('flush runs a pending request at once and cancels its timer', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    coalescer.request();
    coalescer.flush();
    assert.equal(calls, 1);
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(calls, 1);
    coalescer.dispose();
  });

  it('flush does nothing without a pending request', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    coalescer.flush();
    assert.equal(calls, 0);
    coalescer.dispose();
  });

  it('dispose cancels a pending request and ignores later ones', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => void calls++);
    coalescer.request();
    coalescer.dispose();
    coalescer.request();
    coalescer.flush();
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(calls, 0);
  });

  it('keeps working after the callback throws', () => {
    let calls = 0;
    const coalescer = createCoalescer(() => {
      calls++;
      throw new Error('observer failure');
    });
    coalescer.request();
    mock.timers.tick(COALESCE_MS);
    coalescer.request();
    mock.timers.tick(COALESCE_MS * 2);
    assert.equal(calls, 2);
    coalescer.dispose();
  });
});
