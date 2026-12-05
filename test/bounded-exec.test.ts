import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execBounded, RELEASE_SCRIPT_LIMITS } from '../scripts/bounded-exec.ts';

const cwd = new URL('..', import.meta.url);
const node = (script: string) => ['-e', script];

describe('execBounded', () => {
  it("returns the command's standard output", () => {
    assert.equal(execBounded(process.execPath, node('process.stdout.write("out")'), cwd), 'out');
  });

  it('fails when the command fails', () => {
    assert.throws(() => execBounded(process.execPath, node('process.exit(3)'), cwd), { status: 3 });
  });

  it('stops the command at its deadline', () => {
    const started = Date.now();
    assert.throws(() => execBounded(process.execPath, node('setTimeout(() => {}, 10_000)'), cwd, { timeoutMs: 100, maxBytes: 1024 }), {
      code: 'ETIMEDOUT',
    });
    assert.ok(Date.now() - started < 5000);
  });

  it('kills a command that ignores SIGTERM at its deadline', () => {
    const started = Date.now();
    assert.throws(
      () =>
        execBounded(process.execPath, node('process.on("SIGTERM", () => {}); setTimeout(() => {}, 10_000)'), cwd, {
          timeoutMs: 300,
          maxBytes: 1024,
        }),
      { code: 'ETIMEDOUT' },
    );
    assert.ok(Date.now() - started < 300 + 1000, `returned after ${Date.now() - started} ms`);
  });

  it('stops the command once its output passes the byte cap', () => {
    assert.throws(
      () => execBounded(process.execPath, node('process.stdout.write("x".repeat(4096))'), cwd, { timeoutMs: 5000, maxBytes: 1024 }),
      {
        code: 'ENOBUFS',
      },
    );
  });

  it('bounds the release scripts by default', () => {
    assert.ok(RELEASE_SCRIPT_LIMITS.timeoutMs > 0 && RELEASE_SCRIPT_LIMITS.timeoutMs <= 5 * 60_000);
    assert.ok(RELEASE_SCRIPT_LIMITS.maxBytes > 0 && RELEASE_SCRIPT_LIMITS.maxBytes <= 64 * 1024 * 1024);
  });
});
