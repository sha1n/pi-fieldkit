import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { craftedSessions, flagValues, textOf, type CraftedPaths } from './fixtures/crafted-session.ts';

const sessions = craftedSessions();
after(() => sessions.cleanup());

/** Every entry below `dir`, recursively. */
const contentsOf = (dir: string) => readdirSync(dir, { recursive: true }).map(String);

/**
 * Plants a symlink at one component of `sessionDir` (`<main session dir>/<storage id>/subagents`) and returns the
 * directory outside the main session directory it leads to.
 */
const plantings: Array<[string, (paths: CraftedPaths) => string]> = [
  [
    'the storage id component links to an outside directory',
    ({ root, sessionDir }) => {
      const outside = join(root, 'outside');
      mkdirSync(join(outside, 'subagents'), { recursive: true });
      symlinkSync(outside, join(sessionDir, '..'), 'dir');
      return outside;
    },
  ],
  [
    'the storage id component links to an empty outside directory',
    ({ root, sessionDir }) => {
      const outside = join(root, 'outside');
      mkdirSync(outside);
      symlinkSync(outside, join(sessionDir, '..'), 'dir');
      return outside;
    },
  ],
  [
    'the subagents component links to an outside directory',
    ({ root, sessionDir }) => {
      const outside = join(root, 'outside');
      mkdirSync(outside);
      mkdirSync(join(sessionDir, '..'), { recursive: true });
      symlinkSync(outside, sessionDir, 'dir');
      return outside;
    },
  ],
  [
    'the subagents component is a dangling link into an outside directory',
    ({ root, sessionDir }) => {
      const outside = join(root, 'outside');
      mkdirSync(outside);
      mkdirSync(join(sessionDir, '..'), { recursive: true });
      symlinkSync(join(outside, 'not-yet'), sessionDir, 'dir');
      return outside;
    },
  ],
];

describe('a fresh Agent launch whose session directory has a linked component', () => {
  for (const [label, plant] of plantings) {
    it(`fails without writing or spawning: ${label}`, async () => {
      let outside = '';
      const h = await sessions.sessionWith((paths) => {
        outside = plant(paths);
        return [];
      });
      const before = contentsOf(outside);
      const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
      assert.equal(started.isError, true, textOf(started));
      assert.deepEqual(h.spawns, [], 'no child is spawned');
      assert.deepEqual(contentsOf(outside), before, 'nothing is written to the outside directory');
    });
  }
});

describe('a fresh Agent launch whose session directory does not exist yet', () => {
  it('creates both components as real directories and launches there', async () => {
    const h = await sessions.sessionWith(() => []);
    const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
    assert.notEqual(started.isError, true, textOf(started));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0]!, '--session-dir'), [h.sessionDir]);
    assert.ok(lstatSync(join(h.sessionDir, '..')).isDirectory());
    assert.ok(lstatSync(h.sessionDir).isDirectory());
  });

  it('launches when the main session directory itself is reached through a symlink', async () => {
    const h = await sessions.sessionWith(() => [], { linkSessionsDir: true });
    const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
    assert.notEqual(started.isError, true, textOf(started));
    assert.equal(h.spawns.length, 1);
    const [sessionDir] = flagValues(h.spawns[0]!, '--session-dir');
    assert.equal(realpathSync(sessionDir!), join(realpathSync(h.sessionsDir), '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents'));
  });

  it('launches when both components already exist as private real directories', async () => {
    const h = await sessions.sessionWith(({ sessionDir }) => {
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      return [];
    });
    const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
    assert.notEqual(started.isError, true, textOf(started));
    assert.equal(h.spawns.length, 1);
  });
});
