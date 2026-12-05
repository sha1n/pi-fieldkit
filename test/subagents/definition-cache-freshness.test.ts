import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import {
  discoverDefinitions,
  type DefinitionCache,
  type DiscoveryOptions,
  type DiscoveryResult,
} from '../../extensions/subagents/definitions.ts';
import { sleep } from '../helpers/wait.ts';

const FIXED_MTIME = new Date(1_700_000_000_000);

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-cache-freshness-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

const definition = (description: string) => `---\nname: reviewer\ndescription: ${description}\n---\nYou review code.\n`;
const ORIGINAL = definition('Reviews AAAA.');
const REPLACEMENT = definition('Reviews BBBB.');
const INVALID_REPLACEMENT = ORIGINAL.replace('name:', 'nome:');

type Layer = 'project' | 'user';
type Replace = (file: string, content: string, t: TestContext) => boolean;

/** A new file renamed over the old one: another inode under the same path, size and mtime. */
const replaceAtomically: Replace = (file, content) => {
  const staged = `${file}.staged`;
  writeFileSync(staged, content);
  utimesSync(staged, FIXED_MTIME, FIXED_MTIME);
  renameSync(staged, file);
  return true;
};

/** The same inode rewritten, with its mtime put back: only the change time tells. */
const rewriteInPlace: Replace = (file, content, t) => {
  const before = statSync(file, { bigint: true });
  writeFileSync(file, content);
  utimesSync(file, FIXED_MTIME, FIXED_MTIME);
  const after = statSync(file, { bigint: true });
  if (after.ino === before.ino && after.ctimeNs === before.ctimeNs) {
    t.skip('this filesystem did not advance the change time of a file rewritten in place');
    return false;
  }
  return true;
};

/** One definition file, discovered once so that the returned options' cache holds it. */
async function cached(layer: Layer): Promise<{ file: string; options: DiscoveryOptions; first: DiscoveryResult }> {
  const base = join(root, String(counter++));
  const projectRoot = join(base, 'project');
  const projectAgentsDir = join(projectRoot, '.pi', 'agents');
  const userAgentsDir = join(base, 'home', 'agents');
  const dir = layer === 'project' ? projectAgentsDir : userAgentsDir;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'reviewer.md');
  writeFileSync(file, ORIGINAL);
  utimesSync(file, FIXED_MTIME, FIXED_MTIME);
  const cache: DefinitionCache = new Map();
  const options: DiscoveryOptions = { projectRoot, projectAgentsDir, userAgentsDir, projectTrusted: true, cache };
  const first = await discoverDefinitions(options);
  // Filesystems that stamp times from a coarse clock give two changes within one tick the same change time.
  await sleep(50);
  return { file, options, first };
}

const reviewerOf = (result: DiscoveryResult) => result.definitions.find((d) => d.name === 'reviewer');

function assertSameSizeAndMtime(file: string, content: string): void {
  assert.equal(Buffer.byteLength(content), Buffer.byteLength(ORIGINAL), 'the replacement has the same byte length');
  assert.equal(statSync(file).size, Buffer.byteLength(ORIGINAL));
  assert.equal(statSync(file).mtimeMs, FIXED_MTIME.getTime(), 'the mtime was restored');
}

for (const layer of ['project', 'user'] as const) {
  for (const [how, replace] of [
    ['replaced atomically', replaceAtomically],
    ['rewritten in place', rewriteInPlace],
  ] as const) {
    describe(`a cached ${layer} definition whose file was ${how} with the same size and mtime`, () => {
      it('is discovered with its new content', async (t) => {
        const { file, options, first } = await cached(layer);
        assert.equal(reviewerOf(first)?.description, 'Reviews AAAA.');
        if (!replace(file, REPLACEMENT, t)) return;
        assertSameSizeAndMtime(file, REPLACEMENT);
        const second = await discoverDefinitions(options);
        assert.deepEqual(second.warnings, []);
        assert.equal(reviewerOf(second)?.description, 'Reviews BBBB.');
        assert.equal(reviewerOf(second)?.source, layer);
      });

      it('is gone and reported when the new content is invalid', async (t) => {
        const { file, options, first } = await cached(layer);
        assert.equal(reviewerOf(first)?.source, layer);
        if (!replace(file, INVALID_REPLACEMENT, t)) return;
        assertSameSizeAndMtime(file, INVALID_REPLACEMENT);
        const second = await discoverDefinitions(options);
        assert.equal(reviewerOf(second), undefined);
        assert.deepEqual(
          second.warnings.map((w) => w.file),
          [file],
        );
      });

      it('is served from the new content on the discovery after that as well', async (t) => {
        const { file, options } = await cached(layer);
        if (!replace(file, REPLACEMENT, t)) return;
        await discoverDefinitions(options);
        const third = await discoverDefinitions(options);
        assert.deepEqual(third.warnings, []);
        assert.equal(reviewerOf(third)?.description, 'Reviews BBBB.');
      });
    });
  }
}
