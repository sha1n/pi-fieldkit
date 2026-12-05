import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, it } from 'node:test';

const WORKFLOW = join(import.meta.dirname, '..', '.github', 'workflows', 'release.yml');
const VERSION = '1.2.3';

/** The `run:` block scalar of the step with `id: <id>`, dedented. */
function stepScript(workflow: string, id: string): string {
  const lines = workflow.split('\n');
  const idLine = lines.findIndex((line) => line.trim() === `id: ${id}`);
  assert.ok(idLine >= 0, `no step with id: ${id}`);
  const stepIndent = lines[idLine].search(/\S/);
  let runLine = -1;
  for (let i = idLine + 1; i < lines.length; i++) {
    const indent = lines[i].search(/\S/);
    if (indent >= 0 && indent < stepIndent) break;
    if (indent === stepIndent && lines[i].trim().startsWith('- ')) break;
    if (indent === stepIndent && lines[i].trim() === 'run: |') {
      runLine = i;
      break;
    }
  }
  assert.ok(runLine >= 0, `step ${id} has no "run: |" block`);
  const body: string[] = [];
  for (const line of lines.slice(runLine + 1)) {
    if (line.trim() !== '' && line.search(/\S/) <= stepIndent) break;
    body.push(line);
  }
  const indent = Math.min(...body.filter((line) => line.trim() !== '').map((line) => line.search(/\S/)));
  return body.map((line) => line.slice(indent)).join('\n');
}

const script = stepScript(readFileSync(WORKFLOW, 'utf8'), 'version');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'release-workflow-publish-')));
after(() => rmSync(root, { recursive: true, force: true }));

const GH_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_STUB_LOG"
case "$GH_STUB_RELEASE" in
  draft) echo true ;;
  published) echo false ;;
  *) echo "release not found" >&2; exit 1 ;;
esac
`;

type Release = 'draft' | 'published' | 'missing';

/** Runs the step against a stub gh that reports the release state, and returns the step outputs. */
function runStep(release: Release): { outputs: string; ghCalls: string[] } {
  const dir = mkdtempSync(join(root, `${release}-`));
  const bin = join(dir, 'bin');
  const work = join(dir, 'work');
  mkdirSync(bin);
  mkdirSync(join(work, 'scripts'), { recursive: true });
  writeFileSync(join(bin, 'gh'), GH_STUB);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(work, 'package.json'), JSON.stringify({ version: VERSION }));
  writeFileSync(join(work, 'scripts', 'release-notes.ts'), "console.log('- A change.');\n");
  const output = join(dir, 'github-output');
  const log = join(dir, 'gh-calls');
  writeFileSync(output, '');
  writeFileSync(log, '');
  const result = spawnSync('bash', ['-c', script], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      GITHUB_OUTPUT: output,
      GH_STUB_LOG: log,
      GH_STUB_RELEASE: release,
    },
  });
  assert.equal(result.status, 0, `step failed: ${result.stderr}`);
  return { outputs: readFileSync(output, 'utf8'), ghCalls: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

const publishOf = (outputs: string) => outputs.split('\n').filter((line) => line.startsWith('publish='));

describe('release workflow: whether the version is released', () => {
  it('asks gh whether the release of the version tag is a draft', () => {
    assert.deepEqual(runStep('published').ghCalls, [`release view v${VERSION} --json isDraft --jq .isDraft`]);
  });

  it('does not publish a version whose release is published', () => {
    const { outputs } = runStep('published');
    assert.deepEqual(publishOf(outputs), ['publish=false']);
    assert.ok(!outputs.includes('header<<'));
  });

  it('publishes a version whose release is a draft', () => {
    const { outputs } = runStep('draft');
    assert.deepEqual(publishOf(outputs), ['publish=true']);
    assert.match(outputs, /## Changes\n\n- A change\./);
  });

  it('publishes a version whose tag has no release', () => {
    const { outputs } = runStep('missing');
    assert.deepEqual(publishOf(outputs), ['publish=true']);
    assert.match(outputs, /## Changes\n\n- A change\./);
  });

  it('sets the version and tag outputs', () => {
    const { outputs } = runStep('draft');
    assert.ok(outputs.includes(`version=${VERSION}\ntag=v${VERSION}\n`));
  });
});
