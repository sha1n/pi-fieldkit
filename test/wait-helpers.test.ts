import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sleep, waitFor } from './helpers/wait.ts';

describe('waitFor', () => {
  it('rejects at its deadline while an async predicate never settles', async () => {
    const started = Date.now();
    await assert.rejects(
      waitFor(() => new Promise<boolean>(() => {}), 'a hung predicate', { timeoutMs: 50 }),
      { message: 'timed out waiting for a hung predicate' },
    );
    assert.ok(Date.now() - started < 1_000);
  });

  it('rejects when an async predicate holds only after the deadline', async () => {
    await assert.rejects(
      waitFor(
        async () => {
          await sleep(200);
          return true;
        },
        'a late predicate',
        { timeoutMs: 50 },
      ),
      { message: 'timed out waiting for a late predicate' },
    );
  });

  it('rejects when an async predicate holds only on a poll that the interval puts past the deadline', async () => {
    const results = [false, true];
    await assert.rejects(
      waitFor(async () => results.shift() ?? true, 'a predicate that holds on its second poll', {
        timeoutMs: 5,
        intervalMs: 30,
      }),
      { message: 'timed out waiting for a predicate that holds on its second poll' },
    );
  });

  it('rejects without waiting another interval when a slow sync predicate exhausts the timeout', async () => {
    const started = Date.now();
    await assert.rejects(
      waitFor(
        () => {
          const until = Date.now() + 15;
          while (Date.now() < until);
          return false;
        },
        'a slow predicate',
        { timeoutMs: 5, intervalMs: 150 },
      ),
      { message: 'timed out waiting for a slow predicate' },
    );
    assert.ok(Date.now() - started < 100);
  });

  it('resolves once a sync or async predicate holds', async () => {
    let polls = 0;
    await waitFor(() => ++polls >= 3, 'three polls');
    assert.equal(polls, 3);
    await waitFor(async () => true, 'an async predicate');
  });

  it('rejects after the timeout when a sync predicate never holds', async () => {
    await assert.rejects(
      waitFor(() => false, 'never', { timeoutMs: 20 }),
      {
        message: 'timed out waiting for never',
      },
    );
  });
});
