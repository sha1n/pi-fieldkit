import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkRelease, readInput } from '../scripts/release-gate.ts';
import { type ReleaseSandbox, releaseSandbox } from './helpers/release-sandbox.ts';

const SHIPPED_PROBLEM = /changes what pi loads/;
const sandboxes: ReleaseSandbox[] = [];
after(() => {
  for (const sandbox of sandboxes) sandbox.cleanup();
});

/**
 * A repository whose base commit has version 1.0.0, a shipped `extensions/a.ts` and an unshipped `docs/x.md`.
 * Paths are written to the index directly, so names the file system of the test machine would refuse or fold
 * still reach Git as given.
 */
function repository(config: Record<string, string> = {}) {
  const sandbox = releaseSandbox('release-gate-paths-');
  sandboxes.push(sandbox);
  const { git } = sandbox;
  for (const [key, value] of Object.entries(config)) git('config', key, value);
  writeFileSync(join(sandbox.root, 'package.json'), '{"version":"1.0.0"}\n');
  writeFileSync(join(sandbox.root, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n');
  git('add', 'package.json', 'CHANGELOG.md');
  const blob = (content: string) => {
    const file = join(sandbox.root, '.blob');
    writeFileSync(file, content);
    return git('hash-object', '-w', file);
  };
  const add = (path: string, content: string) => git('update-index', '--add', '--cacheinfo', `100644,${blob(content)},${path}`);
  const remove = (path: string) => git('update-index', '--force-remove', path);
  const shippedSource = Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i};\n`).join('');
  add('extensions/a.ts', shippedSource);
  add('docs/x.md', Array.from({ length: 40 }, (_, i) => `Line ${i} of the docs.\n`).join(''));
  const base = sandbox.commit('feat: initial release');
  return { sandbox, base, add, remove, shippedSource };
}

async function problemsFor(sandbox: ReleaseSandbox, base: string): Promise<string[]> {
  return checkRelease(await readInput(base, pathToFileURL(`${sandbox.root}/`)));
}

async function assertNeedsRelease(sandbox: ReleaseSandbox, base: string) {
  const problems = await problemsFor(sandbox, base);
  assert.ok(
    problems.some((problem) => SHIPPED_PROBLEM.test(problem)),
    `expected the gate to see a shipped change, got ${JSON.stringify(problems)}`,
  );
}

describe('release gate: shipped paths Git reports', () => {
  const unusualNames: [label: string, path: string][] = [
    ['a non-ASCII name', 'extensions/café.ts'],
    ['a non-ASCII directory', 'skills/ünïcode/SKILL.md'],
    ['a double quote', 'lib/quo"te.ts'],
    ['a backslash', 'lib/back\\slash.ts'],
    ['a tab', 'extensions/tab\there.ts'],
    ['a newline', 'extensions/new\nline.ts'],
    ['an escape character', 'extensions/\u001b[31mred.ts'],
    ['a leading double quote', 'extensions/"quoted".ts'],
  ];

  for (const quotePath of ['true', 'false']) {
    for (const [label, path] of unusualNames) {
      it(`needs a release for a new shipped file with ${label} (core.quotePath=${quotePath})`, async () => {
        const { sandbox, base, add } = repository({ 'core.quotePath': quotePath });
        add(path, 'export {};\n');
        sandbox.commit('feat: add a file');
        await assertNeedsRelease(sandbox, base);
      });
    }
  }

  it('needs a release when a shipped file is renamed out of the shipped directories unchanged', async () => {
    const { sandbox, base, add, remove, shippedSource } = repository();
    remove('extensions/a.ts');
    add('docs/a.ts', shippedSource);
    sandbox.commit('refactor: move a file');
    await assertNeedsRelease(sandbox, base);
  });

  it('needs a release when a shipped file is renamed out of the shipped directories with small edits', async () => {
    const { sandbox, base, add, remove, shippedSource } = repository();
    remove('extensions/a.ts');
    add('scripts/a.ts', `${shippedSource}// moved\n`);
    sandbox.commit('refactor: move a file');
    await assertNeedsRelease(sandbox, base);
  });

  it('needs a release for a rename out of the shipped directories when Git also detects copies', async () => {
    const { sandbox, base, add, remove, shippedSource } = repository({ 'diff.renames': 'copies' });
    remove('extensions/a.ts');
    add('docs/a.ts', shippedSource);
    sandbox.commit('refactor: move a file');
    await assertNeedsRelease(sandbox, base);
  });

  it('needs a release when an unshipped file is renamed into a shipped directory', async () => {
    const { sandbox, base, add, remove } = repository();
    const docs = Array.from({ length: 40 }, (_, i) => `Line ${i} of the docs.\n`).join('');
    remove('docs/x.md');
    add('extensions/x.ts', docs);
    sandbox.commit('feat: move a file');
    await assertNeedsRelease(sandbox, base);
  });

  for (const path of ['Extensions/b.ts', 'LIB/b.ts', 'Skills/s/SKILL.md']) {
    it(`needs a release for ${JSON.stringify(path)}, which a case-insensitive checkout places in a shipped directory`, async () => {
      const { sandbox, base, add } = repository();
      add(path, 'export {};\n');
      sandbox.commit('feat: add a file');
      await assertNeedsRelease(sandbox, base);
    });
  }

  it('needs a release for a non-ASCII top-level directory through the Git flow (ſkills, folded to skills by APFS)', async () => {
    const { sandbox, base, add } = repository();
    add('\u017fkills/a/SKILL.md', 'Skill.\n');
    sandbox.commit('feat: add a skill');
    await assertNeedsRelease(sandbox, base);
  });

  it('passes a non-ASCII name below an unshipped ASCII directory through the Git flow', async () => {
    const { sandbox, base, add } = repository();
    add('docs/\u00e9.md', 'Notes.\n');
    sandbox.commit('docs: add notes');
    assert.deepEqual(await problemsFor(sandbox, base), []);
  });

  it('passes an unshipped change with an unusual name and no version bump', async () => {
    const { sandbox, base, add } = repository();
    add('docs/café "notes"\n.md', 'Notes.\n');
    add('scripts/tool.ts', 'export {};\n');
    sandbox.commit('docs: add notes');
    assert.deepEqual(await problemsFor(sandbox, base), []);
  });

  it('passes an unshipped file renamed within unshipped directories', async () => {
    const { sandbox, base, add, remove } = repository();
    const docs = Array.from({ length: 40 }, (_, i) => `Line ${i} of the docs.\n`).join('');
    remove('docs/x.md');
    add('test/x.md', docs);
    sandbox.commit('docs: move notes');
    assert.deepEqual(await problemsFor(sandbox, base), []);
  });
});

describe('release gate: top-level directories a case-insensitive file system may fold', () => {
  const gate = (path: string) =>
    checkRelease({
      changedFiles: [path],
      basePackageJson: '{"version":"1.0.0"}\n',
      headPackageJson: '{"version":"1.0.0"}\n',
      headChangelog: '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n',
      labels: [],
    });

  // Non-ASCII first components fail closed: APFS folds U+017F to s and U+212A to k, NTFS upper-cases U+0131 to I.
  for (const [label, path] of [
    ['a long s (U+017F) in skills', '\u017fkills/a/SKILL.md'],
    ['mixed ASCII case in skills', 'sKills/a/SKILL.md'],
    ['a long s (U+017F) in extensions', 'exten\u017fions/x.ts'],
    ['a Kelvin sign (U+212A) in skills', 's\u212Aills/a/SKILL.md'],
    ['a dotless i (U+0131) in lib', 'l\u0131b/x.ts'],
    ['an unrelated non-ASCII directory', 'docs\u00e9/x.md'],
    // NTFS 8.3 short names alias a long directory name, so a tilde fails closed too.
    ['an 8.3 short name of extensions', 'EXTENS~1/x.ts'],
    ['a lowercase 8.3 short name of extensions', 'exten~1/x.ts'],
  ] as const) {
    it(`needs a release for a top-level directory with ${label}`, () => {
      const problems = gate(path);
      assert.equal(problems.length, 1, JSON.stringify(problems));
      assert.match(problems[0], SHIPPED_PROBLEM);
    });
  }

  it('passes a tilde in a name below an unshipped directory', () => {
    assert.deepEqual(gate('docs/a~b.md'), []);
  });

  it('passes a non-ASCII name below an unshipped ASCII directory', () => {
    assert.deepEqual(gate('docs/\u00e9.md'), []);
  });
});
