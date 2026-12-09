import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { describe, it } from 'node:test';
import { ghHosts, MAX_GIT_FILE_BYTES } from '../extensions/pr-status/repo.ts';

describe('gh hosts.yml parsing', () => {
  it('reads top-level keys and skips comments, indented keys and keys with a value', () => {
    const yml = [
      '# github.com:',
      'github.com:',
      '    user: me',
      '    oauth_token: x',
      '    git_protocol: ssh',
      'GHE.Example.COM:  ',
      '  nested.example:',
      'inline.example: value',
      'tenant.ghe.com:',
      '',
    ].join('\n');
    assert.deepEqual(ghHosts(yml), ['github.com', 'ghe.example.com', 'tenant.ghe.com']);
  });

  it('reads keys of a file with CRLF line endings', () => {
    assert.deepEqual(ghHosts('github.com:\r\n    user: me\r\nghe.example.com:\r\n'), ['github.com', 'ghe.example.com']);
  });

  it('reads no key from an empty file or one without a top-level key', () => {
    assert.deepEqual(ghHosts(''), []);
    assert.deepEqual(ghHosts('    user: me\n# x:\n'), []);
  });
});

describe('crafted gh hosts.yml parses within a deadline', () => {
  const DEADLINE_MS = 10_000;
  const PARSE_BOUND_MS = 100;

  it('parses colon-less lines that fill the hosts.yml cap', async () => {
    const worker = new Worker(new URL('./fixtures/pr-status-gh-hosts-worker.ts', import.meta.url), {
      workerData: { bytes: MAX_GIT_FILE_BYTES },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const results = await Promise.race([
        new Promise<{ name: string; length: number; hosts: string[]; ms: number }[]>((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`parsing did not finish within ${DEADLINE_MS} ms`)), DEADLINE_MS);
        }),
      ]);
      assert.equal(results.length, 3);
      for (const result of results) {
        assert.ok(result.length <= MAX_GIT_FILE_BYTES, `${result.name}: ${result.length} characters exceed the cap`);
        assert.deepEqual(result.hosts, [], result.name);
        assert.ok(result.ms < PARSE_BOUND_MS, `${result.name}: parsed in ${Math.round(result.ms)} ms`);
      }
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  });
});
