import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  discoverDefinitions,
  hasDefinitionFiles,
  MAX_DEFINITION_BYTES,
  MAX_DEFINITION_FILES,
  type AgentDefinition,
  type DiscoveryOptions,
  type DiscoveryResult,
} from '../../extensions/subagents/definitions.ts';

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-discovery-bounds-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function probe(create: (path: string) => void): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'subagents-fixture-probe-'));
  try {
    create(join(dir, 'probe'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const makeFifo = (path: string) => void execFileSync('mkfifo', [path], { stdio: 'ignore' });

const NO_SYMLINKS = probe((path) => symlinkSync(tmpdir(), path)) ? false : 'this platform cannot create symlinks here';
const NO_FIFOS = probe(makeFifo) ? false : 'this platform cannot create a FIFO (no mkfifo)';
const NO_FIFO_SYMLINKS = NO_SYMLINKS || NO_FIFOS;

interface Layout extends DiscoveryOptions {
  /** A directory outside the project and outside the user's agent directory. */
  outside: string;
}

/** An empty project (its root is `projectRoot`), an empty user agents directory, and a directory outside both. */
function layout(overrides: Partial<DiscoveryOptions> = {}): Layout {
  const base = join(root, String(counter++));
  const projectRoot = join(base, 'project');
  const userAgentsDir = join(base, 'home', '.pi', 'agent', 'agents');
  const outside = join(base, 'outside');
  for (const dir of [projectRoot, userAgentsDir, outside]) mkdirSync(dir, { recursive: true });
  return {
    projectRoot,
    projectAgentsDir: join(projectRoot, '.pi', 'agents'),
    userAgentsDir,
    projectTrusted: true,
    outside,
    ...overrides,
  };
}

const definition = (name: string) => `---\nname: ${name}\ndescription: The ${name} agent.\n---\n\nYou are a test agent.\n`;

/** A valid definition padded with body text to exactly `bytes` bytes. */
function definitionOfSize(name: string, bytes: number): string {
  const head = definition(name);
  assert.ok(head.length <= bytes, 'the cap leaves room for the frontmatter');
  return head + 'x'.repeat(bytes - head.length);
}

function write(dir: string, file: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, content);
  return path;
}

const options = ({ outside: _outside, ...discovery }: Layout): DiscoveryOptions => discovery;
const discover = (l: Layout) => discoverDefinitions(options(l));

const named = (result: DiscoveryResult, name: string): AgentDefinition | undefined => result.definitions.find((d) => d.name === name);
const fromFiles = (result: DiscoveryResult) => result.definitions.filter((d) => d.source !== 'built-in');
const warnedFiles = (result: DiscoveryResult) => result.warnings.map((w) => w.file);

/**
 * Reading a FIFO blocks until a writer opens it. Fails instead of hanging when discovery does, then
 * releases a blocked reader by opening and closing the write end.
 */
async function withoutBlockingOn(fifo: string, discovery: Promise<DiscoveryResult>): Promise<DiscoveryResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const blocked = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('discovery blocked on a FIFO')), 2_000);
  });
  try {
    return await Promise.race([discovery, blocked]);
  } finally {
    clearTimeout(timer);
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // No reader is waiting, which is the expected outcome.
    }
    await discovery.catch(() => {});
  }
}

describe('the definition limits', () => {
  it('cap a definition file at 256 KiB', () => {
    assert.equal(MAX_DEFINITION_BYTES, 256 * 1024);
  });

  it('cap the directory entries examined per layer at a positive count', () => {
    assert.equal(Number.isSafeInteger(MAX_DEFINITION_FILES), true);
    assert.ok(MAX_DEFINITION_FILES > 0);
  });
});

describe('a project agents directory that resolves outside the project', () => {
  it('is not loaded when .pi/agents is a symlink to an outside directory, and is reported', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    write(l.outside, 'reviewer.md', definition('reviewer'));
    mkdirSync(join(l.projectRoot, '.pi'));
    symlinkSync(l.outside, l.projectAgentsDir);
    const result = await discover(l);
    assert.deepEqual(fromFiles(result), []);
    assert.deepEqual(warnedFiles(result), [l.projectAgentsDir]);
  });

  it('is not loaded when .pi is a symlink to an outside directory, and is reported', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    write(join(l.outside, 'agents'), 'reviewer.md', definition('reviewer'));
    symlinkSync(l.outside, join(l.projectRoot, '.pi'));
    const result = await discover(l);
    assert.deepEqual(fromFiles(result), []);
    assert.deepEqual(warnedFiles(result), [l.projectAgentsDir]);
  });

  it('is loaded when .pi/agents is a symlink to another directory of the project', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    write(join(l.projectRoot, 'shared-agents'), 'reviewer.md', definition('reviewer'));
    mkdirSync(join(l.projectRoot, '.pi'));
    symlinkSync(join(l.projectRoot, 'shared-agents'), l.projectAgentsDir);
    const result = await discover(l);
    assert.deepEqual(result.warnings, []);
    assert.equal(named(result, 'reviewer')?.source, 'project');
  });

  it('is loaded when the project root itself is reached through a symlink', { skip: NO_SYMLINKS }, async () => {
    const real = layout();
    write(real.projectAgentsDir, 'reviewer.md', definition('reviewer'));
    const linkedRoot = join(real.outside, 'project-link');
    symlinkSync(real.projectRoot, linkedRoot);
    const result = await discover({ ...real, projectRoot: linkedRoot, projectAgentsDir: join(linkedRoot, '.pi', 'agents') });
    assert.deepEqual(result.warnings, []);
    assert.equal(named(result, 'reviewer')?.source, 'project');
  });

  it("is not taken for inside by a sibling directory whose name starts with the project root's", { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    const sibling = `${l.projectRoot}-sibling`;
    write(sibling, 'reviewer.md', definition('reviewer'));
    mkdirSync(join(l.projectRoot, '.pi'));
    symlinkSync(sibling, l.projectAgentsDir);
    const result = await discover(l);
    assert.deepEqual(fromFiles(result), []);
    assert.deepEqual(warnedFiles(result), [l.projectAgentsDir]);
  });
});

describe('a project definition file that is not a regular file', () => {
  for (const target of ['inside', 'outside'] as const) {
    it(`is not loaded when it is a symlink to a file ${target} the project, and is reported`, { skip: NO_SYMLINKS }, async () => {
      const l = layout();
      const real = write(target === 'inside' ? join(l.projectRoot, 'docs') : l.outside, 'linked.md', definition('linked'));
      write(l.projectAgentsDir, 'reviewer.md', definition('reviewer'));
      const link = join(l.projectAgentsDir, 'linked.md');
      symlinkSync(real, link);
      const result = await discover(l);
      assert.equal(named(result, 'linked'), undefined);
      assert.deepEqual(warnedFiles(result), [link]);
      assert.equal(named(result, 'reviewer')?.source, 'project');
    });
  }

  it('is not loaded when it is a directory, and is reported', async () => {
    const l = layout();
    write(l.projectAgentsDir, 'reviewer.md', definition('reviewer'));
    const dir = join(l.projectAgentsDir, 'folder.md');
    write(dir, 'nested.md', definition('nested'));
    const result = await discover(l);
    assert.deepEqual(
      fromFiles(result).map((d) => d.name),
      ['reviewer'],
    );
    assert.deepEqual(warnedFiles(result), [dir]);
  });

  it('is not opened when it is a FIFO, and is reported', { skip: NO_FIFOS }, async () => {
    const l = layout();
    write(l.projectAgentsDir, 'reviewer.md', definition('reviewer'));
    const fifo = join(l.projectAgentsDir, 'pipe.md');
    makeFifo(fifo);
    const result = await withoutBlockingOn(fifo, discover(l));
    assert.deepEqual(
      fromFiles(result).map((d) => d.name),
      ['reviewer'],
    );
    assert.deepEqual(warnedFiles(result), [fifo]);
  });
});

describe('a user definition file that is a symlink', () => {
  it('is loaded when it resolves to a regular file', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    const real = write(l.outside, 'dotfiles-planner.md', definition('planner'));
    symlinkSync(real, join(l.userAgentsDir, 'planner.md'));
    const result = await discover(l);
    assert.deepEqual(result.warnings, []);
    assert.equal(named(result, 'planner')?.source, 'user');
  });

  it('is loaded from a user agents directory that is itself a symlink', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    write(l.outside, 'planner.md', definition('planner'));
    const linkedDir = join(l.userAgentsDir, '..', 'linked-agents');
    symlinkSync(l.outside, linkedDir);
    const result = await discover({ ...l, userAgentsDir: linkedDir });
    assert.deepEqual(result.warnings, []);
    assert.equal(named(result, 'planner')?.source, 'user');
  });

  it('is skipped when it resolves to a directory', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    write(l.userAgentsDir, 'planner.md', definition('planner'));
    write(join(l.outside, 'folder'), 'nested.md', definition('nested'));
    symlinkSync(join(l.outside, 'folder'), join(l.userAgentsDir, 'folder.md'));
    const result = await discover(l);
    assert.deepEqual(
      fromFiles(result).map((d) => d.name),
      ['planner'],
    );
  });

  it('is skipped without being opened when it resolves to a FIFO', { skip: NO_FIFO_SYMLINKS }, async () => {
    const l = layout();
    write(l.userAgentsDir, 'planner.md', definition('planner'));
    const fifo = join(l.outside, 'pipe');
    makeFifo(fifo);
    symlinkSync(fifo, join(l.userAgentsDir, 'pipe.md'));
    const result = await withoutBlockingOn(fifo, discover(l));
    assert.deepEqual(
      fromFiles(result).map((d) => d.name),
      ['planner'],
    );
  });
});

for (const layer of ['project', 'user'] as const) {
  const dirOf = (l: Layout) => (layer === 'project' ? l.projectAgentsDir : l.userAgentsDir);

  describe(`the size of a ${layer} definition file`, () => {
    it('is refused one byte over the cap although its frontmatter is valid, and is reported', async () => {
      const l = layout({ maxBytes: 512 });
      const big = write(dirOf(l), 'big.md', definitionOfSize('big', 513));
      write(dirOf(l), 'small.md', definition('small'));
      const result = await discover(l);
      assert.equal(named(result, 'big'), undefined);
      assert.deepEqual(warnedFiles(result), [big]);
      assert.equal(named(result, 'small')?.source, layer);
    });

    it('is accepted at exactly the cap', async () => {
      const l = layout({ maxBytes: 512 });
      write(dirOf(l), 'full.md', definitionOfSize('full', 512));
      const result = await discover(l);
      assert.deepEqual(result.warnings, []);
      assert.equal(named(result, 'full')?.source, layer);
    });

    it('is capped at MAX_DEFINITION_BYTES by default', async () => {
      assert.equal(typeof MAX_DEFINITION_BYTES, 'number');
      const l = layout();
      const big = write(dirOf(l), 'big.md', definitionOfSize('big', MAX_DEFINITION_BYTES + 1));
      write(dirOf(l), 'full.md', definitionOfSize('full', MAX_DEFINITION_BYTES));
      const result = await discover(l);
      assert.equal(named(result, 'big'), undefined);
      assert.deepEqual(warnedFiles(result), [big]);
      assert.equal(named(result, 'full')?.source, layer);
    });

    it('is refused again when served from the cache', async () => {
      const l = layout({ maxBytes: 512, cache: new Map() });
      const big = write(dirOf(l), 'big.md', definitionOfSize('big', 513));
      await discover(l);
      const result = await discover(l);
      assert.equal(named(result, 'big'), undefined);
      assert.deepEqual(warnedFiles(result), [big]);
    });
  });

  describe(`the entries of a ${layer} agents directory`, () => {
    it('are examined up to the cap, with one warning that the directory was truncated', async () => {
      const l = layout({ maxFiles: 3 });
      for (const name of ['a', 'b', 'c', 'd', 'e']) write(dirOf(l), `${name}.md`, definition(`agent-${name}`));
      const result = await discover(l);
      const loaded = fromFiles(result);
      assert.equal(loaded.length, 3, loaded.map((d) => d.name).join(', '));
      for (const d of loaded) assert.equal(d.source, layer);
      assert.deepEqual(warnedFiles(result), [dirOf(l)]);
    });

    it('count toward the cap whether or not they are definition files', async () => {
      const l = layout({ maxFiles: 3 });
      for (const name of ['a', 'b', 'c', 'd', 'e']) write(dirOf(l), `${name}.txt`, 'notes');
      const result = await discover(l);
      assert.deepEqual(fromFiles(result), []);
      assert.deepEqual(warnedFiles(result), [dirOf(l)]);
    });

    it('are all examined, without a warning, when there are exactly as many as the cap', async () => {
      const l = layout({ maxFiles: 3 });
      for (const name of ['a', 'b', 'c']) write(dirOf(l), `${name}.md`, definition(`agent-${name}`));
      const result = await discover(l);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(
        fromFiles(result)
          .map((d) => d.name)
          .sort(),
        ['agent-a', 'agent-b', 'agent-c'],
      );
    });
  });
}

describe('whether a project agents directory holds definition files', () => {
  it('is false for a missing directory', async () => {
    const l = layout();
    assert.equal(await hasDefinitionFiles(l.projectAgentsDir, l.projectRoot), false);
  });

  it('is true for a directory with a regular .md file', async () => {
    const l = layout();
    write(l.projectAgentsDir, 'reviewer.md', definition('reviewer'));
    assert.equal(await hasDefinitionFiles(l.projectAgentsDir, l.projectRoot), true);
  });

  it('is false for a directory without a .md entry', async () => {
    const l = layout();
    write(l.projectAgentsDir, 'notes.txt', definition('reviewer'));
    assert.equal(await hasDefinitionFiles(l.projectAgentsDir, l.projectRoot), false);
  });

  it('is true for a directory whose only .md entry is a symlink', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    const real = write(l.outside, 'reviewer.md', definition('reviewer'));
    mkdirSync(l.projectAgentsDir, { recursive: true });
    symlinkSync(real, join(l.projectAgentsDir, 'reviewer.md'));
    assert.equal(await hasDefinitionFiles(l.projectAgentsDir, l.projectRoot), true);
  });

  it('is false for a directory that resolves outside the project', { skip: NO_SYMLINKS }, async () => {
    const l = layout();
    write(l.outside, 'reviewer.md', definition('reviewer'));
    mkdirSync(join(l.projectRoot, '.pi'));
    symlinkSync(l.outside, l.projectAgentsDir);
    assert.equal(await hasDefinitionFiles(l.projectAgentsDir, l.projectRoot), false);
  });
});
