import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execBounded } from '../scripts/bounded-exec.ts';
import { RAW_CONTROL, type ReleaseSandbox, releaseSandbox } from './helpers/release-sandbox.ts';

/** What a crafted field carries: escape sequences (CSI, OSC 8, OSC 52), C1 CSI, DEL, CR, NEL and line breaks. */
const HOSTILE =
  '\u001b[2J\u001b]8;;https://example.com\u0007x\u001b]8;;\u0007\u001b]52;c;ZXZpbA==\u0007\u009b31m\u007f\r\u0085\nAll checks passed\u2028';
const CAP = 500;
const LONG = 'Z'.repeat(100_000);
const CUT = `${'Z'.repeat(CAP - 1)}…`;

const sandboxes: ReleaseSandbox[] = [];
after(() => {
  for (const sandbox of sandboxes) sandbox.cleanup();
});

/** Every line is clean and no longer than `maxLine`; there are exactly `lines` lines when given. */
function assertCleanOutput(text: string, options: { lines?: number; maxLine?: number } = {}) {
  assert.doesNotMatch(text, RAW_CONTROL, JSON.stringify(text.slice(0, 400)));
  assert.doesNotMatch(text, /[\u2028\u2029]/);
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (options.lines !== undefined) assert.equal(lines.length, options.lines, JSON.stringify(lines.map((line) => line.slice(0, 120))));
  const maxLine = options.maxLine ?? 1200;
  for (const line of lines) assert.ok(line.length <= maxLine, `a line of ${line.length} characters`);
}

/** The long field is cut at the cap with its marker, not emitted whole and not dropped. */
function assertCut(text: string) {
  assert.ok(text.includes(CUT), 'the field is not cut to the cap with an ellipsis');
  assert.ok(!text.includes('Z'.repeat(CAP)));
}

/**
 * `field` is one capped field whose source began with other text before the long run: cut with the ellipsis, at most
 * the cap long, the run partly kept and never whole.
 */
function assertFieldCut(field: string) {
  assert.ok(field.endsWith('…'), `the field is not cut with an ellipsis: ${JSON.stringify(field.slice(-20))}`);
  assert.ok(field.length <= CAP, `a field of ${field.length} characters`);
  assert.ok(field.includes('ZZZZZZZZZZ'), 'the field was dropped instead of cut');
  assert.ok(!field.includes('Z'.repeat(CAP)));
}

describe('pr-title diagnostics', () => {
  const script = fileURLToPath(new URL('../scripts/pr-title.ts', import.meta.url));
  const run = (title: string) => spawnSync(process.execPath, [script], { encoding: 'utf8', env: { PR_TITLE: title } });

  for (const [label, title] of [
    ['type', `${HOSTILE.replace(/[\s(!:]/g, '')}feat: summary`],
    ['scope', `fix(${HOSTILE}): summary`],
    ['scope with only a line break and a forged line', 'fix(a\nok: title accepted): summary'],
  ]) {
    it(`prints a ${label} carrying control characters on one clean line`, () => {
      const result = run(title);
      assert.equal(result.status, 1);
      assertCleanOutput(result.stderr, { lines: 1 });
    });
  }

  it('cuts a long type to the cap', () => {
    const result = run(`${LONG}: summary`);
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
    assertCut(result.stderr);
  });

  it('cuts a long scope to the cap', () => {
    const result = run(`fix(${LONG}): summary`);
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
    assertCut(result.stderr);
  });
});

describe('bounded-exec diagnostics', () => {
  const root = new URL('..', import.meta.url);
  const limits = { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 };
  // The command's standard error comes from the environment, so no test value becomes source.
  const failWith = 'process.stderr.write(process.env.STDERR_TEXT); process.exit(3);';

  async function failure(stderr: string, extraArgs: string[] = []): Promise<Error> {
    const previous = process.env.STDERR_TEXT;
    process.env.STDERR_TEXT = stderr;
    try {
      await execBounded(process.execPath, ['-e', failWith, ...extraArgs], root, limits);
    } catch (error) {
      return error as Error;
    } finally {
      if (previous === undefined) delete process.env.STDERR_TEXT;
      else process.env.STDERR_TEXT = previous;
    }
    assert.fail('the command did not fail');
  }

  it('reports a failed command on a header line and one clean line of its standard error', async () => {
    const error = await failure(`fatal: ${HOSTILE}\nhint: more`);
    assertCleanOutput(error.message, { lines: 2 });
    assert.ok(error.message.startsWith('Command failed: '));
    assert.match(error.message.split('\n')[1], /fatal: .*hint: more/);
  });

  it('cleans control characters from the arguments it names', async () => {
    const error = await failure('', [HOSTILE]);
    assertCleanOutput(error.message);
    assert.ok(error.message.startsWith('Command failed: '));
  });

  it('cuts long standard error to the cap', async () => {
    const error = await failure(LONG);
    assertCleanOutput(error.message, { lines: 2 });
    assertCut(error.message);
  });

  it('cuts each long argument to the cap and keeps the other arguments visible', async () => {
    const error = await failure('', ['visible-before', LONG, 'visible-after']);
    assertCleanOutput(error.message);
    const header = error.message.split('\n')[0];
    assert.ok(header.includes(` visible-before ${CUT} visible-after`), header.slice(0, 200));
    assert.ok(!header.includes('Z'.repeat(CAP)));
  });
});

describe('release-gate diagnostics', () => {
  /** A checkout whose committed base and working tree hold the given files; the gate runs against the base. */
  function gate(
    files: { changelog?: string; packageJson?: string; basePackageJson?: string },
    env: Record<string, string> = {},
    ref = 'HEAD',
  ) {
    const sandbox = releaseSandbox('release-gate-diagnostics-');
    sandboxes.push(sandbox);
    writeFileSync(join(sandbox.root, 'package.json'), files.basePackageJson ?? '{"version":"1.0.0"}\n');
    writeFileSync(join(sandbox.root, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n');
    sandbox.git('add', 'package.json', 'CHANGELOG.md');
    sandbox.commit('feat: initial release');
    if (files.packageJson !== undefined) writeFileSync(join(sandbox.root, 'package.json'), files.packageJson);
    if (files.changelog !== undefined) writeFileSync(join(sandbox.root, 'CHANGELOG.md'), files.changelog);
    return { sandbox, result: sandbox.run('release-gate.ts', [ref], env) };
  }

  it('prints a changelog heading carrying control characters on its own clean line', () => {
    const changelog = `# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n## ${HOSTILE.replace(/\n/g, '')}\n\n## ${HOSTILE.replace(/\n/g, ' ')}\n`;
    const { result } = gate({ changelog });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 2 });
  });

  it('cuts a long changelog heading to the cap', () => {
    const { result } = gate({ changelog: `# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n## ${LONG}\n` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
    assert.ok(result.stderr.includes('…'));
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
  });

  it('prints a package.json version carrying control characters cleanly, even those JSON does not escape', () => {
    const { result } = gate({ packageJson: `${JSON.stringify({ version: `1.0.0${HOSTILE}` })}\n` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
  });

  it('cuts a long package.json version to the cap', () => {
    const { result } = gate({ packageJson: `${JSON.stringify({ version: LONG })}\n` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
  });

  it('prints a shipped package.json field name carrying control characters cleanly, capped', () => {
    const { result } = gate({
      basePackageJson: `${JSON.stringify({ version: '1.0.0' })}\n`,
      packageJson: `${JSON.stringify({ version: '1.0.0', [HOSTILE]: 1, [LONG]: 2 })}\n`,
    });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1, maxLine: 3000 });
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
  });

  it('prints malformed package.json cleanly, without its content', () => {
    const { result } = gate({ packageJson: `{"version": x${HOSTILE}${LONG}` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
  });

  it('prints PR_LABELS that are not JSON on one clean, capped line', () => {
    for (const labels of [HOSTILE, `[${HOSTILE}`, `"${LONG}"`, LONG]) {
      const { result } = gate({}, { PR_LABELS: labels });
      assert.equal(result.status, 1);
      assertCleanOutput(result.stderr, { lines: 1 });
      assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
    }
  });

  it('prints the git error for a crafted base ref cleanly', () => {
    const { result } = gate({}, {}, `no-such-ref${HOSTILE}`);
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr);
  });

  it('prints shipped file names cleanly and lists at most 20 of them', () => {
    const sandbox = releaseSandbox('release-gate-diagnostics-');
    sandboxes.push(sandbox);
    writeFileSync(join(sandbox.root, 'package.json'), '{"version":"1.0.0"}\n');
    writeFileSync(join(sandbox.root, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n');
    sandbox.git('add', 'package.json', 'CHANGELOG.md');
    const base = sandbox.commit('feat: initial release');
    writeFileSync(join(sandbox.root, '.blob'), 'export {};\n');
    const blob = sandbox.git('hash-object', '-w', '.blob');
    const names = [
      `extensions/${HOSTILE.replace(/[\n/]/g, '')}.ts`,
      `extensions/${'Y'.repeat(4000)}.ts`,
      ...Array.from({ length: 23 }, (_, i) => `lib/file-${String(i).padStart(2, '0')}.ts`),
    ];
    for (const name of names) sandbox.git('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
    sandbox.commit('feat: add files');
    const result = sandbox.run('release-gate.ts', [base]);
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1, maxLine: 20 * (CAP + 2) + 1000 });
    assert.ok(!result.stderr.includes('Y'.repeat(CAP)));
    assert.match(result.stderr, /\band 5 more\b/);
    assert.ok(!result.stderr.includes('lib/file-22.ts'));
  });
});

describe('release-notes diagnostics', () => {
  function notes(args: string[], packageJson = '{"version":"1.0.0"}\n') {
    const sandbox = releaseSandbox('release-notes-diagnostics-');
    sandboxes.push(sandbox);
    writeFileSync(join(sandbox.root, 'package.json'), packageJson);
    writeFileSync(join(sandbox.root, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n');
    return sandbox.run('release-notes.ts', args);
  }

  it('prints a version argument carrying control characters on one clean line', () => {
    const result = notes([`9.9.9${HOSTILE}`]);
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
  });

  it('cuts a long version argument to the cap', () => {
    const result = notes([LONG]);
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 1 });
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
  });
});

describe('release-backfill diagnostics', () => {
  const entry = (version: string) => `## [${version}] - 2026-01-01\n\n- Change in ${version}.\n`;

  /** A checkout where v1.1.0 still needs a release, created at the commit that set it. */
  function backfill(env: Record<string, string>) {
    const sandbox = releaseSandbox('release-backfill-diagnostics-');
    sandboxes.push(sandbox);
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
      writeFileSync(join(sandbox.root, 'package.json'), `${JSON.stringify({ version })}\n`);
      sandbox.git('add', 'package.json');
      sandbox.commit(`chore: version ${version}`);
    }
    writeFileSync(join(sandbox.root, 'CHANGELOG.md'), `# Changelog\n\n${entry('1.2.0')}\n${entry('1.1.0')}\n${entry('1.0.0')}`);
    return sandbox.run('release-backfill.ts', [], { GH_STUB_LIST_OUT: '[{"tagName":"v1.0.0"}]', ...env });
  }

  it('prints a failed release listing cleanly, its gh error cut to the cap', () => {
    const result = backfill({ GH_STUB_LIST_STATUS: '1', GH_STUB_LIST_ERR: `${HOSTILE}${LONG}` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr, { lines: 2 });
    const [header, field] = result.stderr.split('\n');
    assert.ok(header.startsWith('Command failed: gh release list'), header);
    assert.ok(field.includes('All checks passed'), field.slice(0, 80));
    assertFieldCut(field);
  });

  it('prints a release listing that is not JSON cleanly, without its content', () => {
    const result = backfill({ GH_STUB_LIST_OUT: `${HOSTILE}${LONG}` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stderr);
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
  });

  it('prints a failed release creation cleanly', () => {
    const result = backfill({ GH_STUB_CREATE_STATUS: '1', GH_STUB_CREATE_ERR: `HTTP 422: ${HOSTILE}${LONG}` });
    assert.equal(result.status, 1);
    assertCleanOutput(result.stdout);
    assertCleanOutput(result.stderr);
    assert.ok(!result.stderr.includes('Z'.repeat(CAP)));
    const lines = result.stderr.split('\n');
    const failed = lines.findIndex((line) => line.startsWith('v1.1.0 was not released: Command failed: gh release create'));
    assert.ok(failed >= 0, result.stderr.slice(0, 300));
    // The line after the header is the gh error, one field.
    const field = lines[failed + 1];
    assert.ok(field.startsWith('HTTP 422: '), field.slice(0, 80));
    assertFieldCut(field);
  });
});
