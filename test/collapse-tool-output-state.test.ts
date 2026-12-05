import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { readStoredStyle, STATE_FILE_NAME, writeStoredStyle } from '../extensions/collapse-tool-output/state.ts';

const root = mkdtempSync(join(tmpdir(), 'collapse-state-'));
after(() => rmSync(root, { recursive: true, force: true }));
let next = 0;
const freshDir = () => {
  const dir = join(root, `agent-${next++}`);
  mkdirSync(dir);
  return dir;
};
const store = (dir: string, content: string) => writeFileSync(join(dir, STATE_FILE_NAME), content);

describe('collapse-tool-output stored style', () => {
  it('names the file collapse-tool-output.json', () => {
    assert.equal(STATE_FILE_NAME, 'collapse-tool-output.json');
  });

  it('reads the style stored in <agentDir>/collapse-tool-output.json', () => {
    const dir = freshDir();
    store(dir, '{ "style": "minimal" }');
    assert.equal(readStoredStyle(dir), 'minimal');
    store(dir, '{ "style": "off" }');
    assert.equal(readStoredStyle(dir), 'off');
  });

  it('reads the legacy styles one-line and summary as minimal, without rewriting the file', () => {
    const dir = freshDir();
    for (const legacy of ['one-line', 'summary']) {
      const content = `{ "style": "${legacy}" }`;
      store(dir, content);
      assert.equal(readStoredStyle(dir), 'minimal', legacy);
      assert.equal(readFileSync(join(dir, STATE_FILE_NAME), 'utf8'), content, legacy);
    }
  });

  it('returns undefined when the directory or the file is missing', () => {
    assert.equal(readStoredStyle(join(root, 'missing')), undefined);
    assert.equal(readStoredStyle(freshDir()), undefined);
  });

  it('returns undefined for a file that is unreadable, not JSON, or not a stored style', () => {
    const unreadable = freshDir();
    mkdirSync(join(unreadable, STATE_FILE_NAME));
    assert.equal(readStoredStyle(unreadable), undefined);
    for (const content of [
      '',
      'not json',
      '{"style":',
      'null',
      '"minimal"',
      '["minimal"]',
      '{}',
      '{"style":3}',
      '{"style":"hidden"}',
      '{"style":"result"}',
      '{"style":"Off"}',
      '{"style":"Minimal"}',
    ]) {
      const dir = freshDir();
      store(dir, content);
      assert.equal(readStoredStyle(dir), undefined, content);
    }
  });

  it('writes { "style": <style> }, which reads back', () => {
    const dir = freshDir();
    writeStoredStyle(dir, 'minimal');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, STATE_FILE_NAME), 'utf8')), { style: 'minimal' });
    assert.equal(readStoredStyle(dir), 'minimal');
    writeStoredStyle(dir, 'off');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, STATE_FILE_NAME), 'utf8')), { style: 'off' });
    assert.equal(readStoredStyle(dir), 'off');
  });

  it('creates a missing agent directory', () => {
    const dir = join(root, 'created', 'agent');
    writeStoredStyle(dir, 'minimal');
    assert.equal(readStoredStyle(dir), 'minimal');
  });

  it('leaves only the state file behind', () => {
    const dir = freshDir();
    writeStoredStyle(dir, 'minimal');
    writeStoredStyle(dir, 'off');
    assert.deepEqual(readdirSync(dir), [STATE_FILE_NAME]);
  });

  it('throws when the state file path is a directory, leaving only that directory', () => {
    const dir = freshDir();
    mkdirSync(join(dir, STATE_FILE_NAME));
    assert.throws(() => writeStoredStyle(dir, 'minimal'));
    assert.deepEqual(readdirSync(dir), [STATE_FILE_NAME]);
  });

  it('replaces the state file atomically, so a reader holding the old file still reads the old contents', () => {
    const dir = freshDir();
    writeStoredStyle(dir, 'minimal');
    const fd = openSync(join(dir, STATE_FILE_NAME), 'r');
    try {
      writeStoredStyle(dir, 'off');
      assert.deepEqual(JSON.parse(readFileSync(fd, 'utf8')), { style: 'minimal' });
    } finally {
      closeSync(fd);
    }
    assert.equal(readStoredStyle(dir), 'off');
  });

  it('never overwrites a file already at its temp path; the write throws and that file keeps its contents', (t) => {
    const fixed = Buffer.alloc(8, 0xab);
    t.mock.method(crypto, 'randomBytes', () => Buffer.from(fixed));
    // state.ts imports randomBytes by name; this copies the mock into node:crypto's named exports.
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const dir = freshDir();
    const taken = join(dir, `${STATE_FILE_NAME}.${fixed.toString('hex')}.tmp`);
    writeFileSync(taken, 'other');
    assert.throws(() => writeStoredStyle(dir, 'minimal'), { code: 'EEXIST' });
    assert.equal(readFileSync(taken, 'utf8'), 'other');
    assert.equal(readStoredStyle(dir), undefined);
  });

  describe('when the rename fails', () => {
    const fixed = Buffer.alloc(8, 0xcd);
    const renameError = Object.assign(new Error('rename refused'), { code: 'EPERM' });
    const cleanupError = Object.assign(new Error('unlink refused'), { code: 'EACCES' });
    /** Fails the rename and, with `failCleanup`, removing the temp file; restored when the test ends. */
    const inject = (t: import('node:test').TestContext, failCleanup: boolean) => {
      t.mock.method(crypto, 'randomBytes', () => Buffer.from(fixed));
      t.mock.method(fs, 'renameSync', () => {
        throw renameError;
      });
      if (failCleanup)
        t.mock.method(fs, 'rmSync', () => {
          throw cleanupError;
        });
      // state.ts imports these by name; this copies the mocks into the builtins' named exports.
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
    };

    it('throws the rename error as is when the temp file is removed', (t) => {
      inject(t, false);
      const dir = freshDir();
      assert.throws(
        () => writeStoredStyle(dir, 'minimal'),
        (error) => error === renameError,
      );
      assert.deepEqual(readdirSync(dir), []);
    });

    it('throws an AggregateError of the rename and cleanup errors, naming the leftover temp file, when the temp file cannot be removed', (t) => {
      inject(t, true);
      const dir = freshDir();
      const temp = join(dir, `${STATE_FILE_NAME}.${fixed.toString('hex')}.tmp`);
      let thrown: unknown;
      try {
        writeStoredStyle(dir, 'minimal');
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof AggregateError, String(thrown));
      assert.equal(thrown.errors.length, 2);
      assert.equal(thrown.errors[0], renameError);
      assert.equal(thrown.errors[1], cleanupError);
      assert.ok(thrown.message.includes('rename refused'), thrown.message);
      assert.ok(thrown.message.includes(temp), thrown.message);
    });
  });

  it('throws when it cannot write', () => {
    const dir = freshDir();
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, '');
    assert.throws(() => writeStoredStyle(join(file, 'agent'), 'minimal'));
  });
});
