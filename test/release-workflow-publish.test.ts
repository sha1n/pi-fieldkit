import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { RAW_CONTROL, type ReleaseSandbox, releaseSandbox } from './helpers/release-sandbox.ts';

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
const sandboxes: ReleaseSandbox[] = [];
after(() => {
  for (const sandbox of sandboxes) sandbox.cleanup();
});

const CHANGELOG = `# Changelog\n\n## [${VERSION}] - 2026-01-01\n\n- A change.\n`;

/** How the stub `gh release view` answers: stdout, stderr, exit status. */
const LOOKUPS = {
  draft: ['true\n', '', '0'],
  published: ['false\n', '', '0'],
  // gh 2.106.1 prints exactly this, exit 1, when neither a release nor a draft has the tag.
  missing: ['', 'release not found\n', '1'],
  'server error': ['', 'HTTP 500: Internal Server Error (https://api.github.com/repos/o/r/releases/tags/v1.2.3)\n', '1'],
  'permission error': [
    '',
    'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/o/r/releases/tags/v1.2.3)\n',
    '1',
  ],
  unauthenticated: ['', 'non-200 OK status code: 401 Unauthorized body: "{\\"message\\": \\"Bad credentials\\"}"\n', '1'],
  'repository not found': ['', 'HTTP 404: Not Found (https://api.github.com/repos/o/r/releases)\n', '1'],
  'network failure': ['', 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host\n', '1'],
  'not-found text inside another error': ['', 'HTTP 502: Bad Gateway: release not found upstream\n', '1'],
  'an unexpected answer': ['null\n', '', '0'],
  'an empty answer': ['', '', '0'],
  'control characters in the error': ['', 'HTTP 500: \u001b]52;c;ZXZpbA==\u0007\u001b[2J\u009b31m\r\nrelease not found\n', '1'],
} as const;
type Lookup = keyof typeof LOOKUPS;

interface StepRun {
  status: number | null;
  stderr: string;
  outputs: string;
  ghCalls: string[];
}

/**
 * Runs the step in a checkout holding the real release scripts, against a stub gh that answers the lookup as
 * `lookup` says. `prepare` may replace package.json or CHANGELOG.md first.
 */
function runStep(lookup: Lookup, prepare: (root: string) => void = () => {}): StepRun {
  const sandbox = releaseSandbox('release-workflow-publish-');
  sandboxes.push(sandbox);
  writeFileSync(join(sandbox.root, 'package.json'), JSON.stringify({ version: VERSION }));
  writeFileSync(join(sandbox.root, 'CHANGELOG.md'), CHANGELOG);
  prepare(sandbox.root);
  const output = join(sandbox.root, '.github-output');
  writeFileSync(output, '');
  const [out, err, status] = LOOKUPS[lookup];
  const result = spawnSync('bash', ['-c', script], {
    cwd: sandbox.root,
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      PATH: `${sandbox.bin}${delimiter}${process.env.PATH ?? ''}`,
      GITHUB_OUTPUT: output,
      GH_STUB_LOG: sandbox.ghLog,
      GH_STUB_VIEW_OUT: out,
      GH_STUB_VIEW_ERR: err,
      GH_STUB_VIEW_STATUS: status,
    },
  });
  return { status: result.status, stderr: result.stderr, outputs: readFileSync(output, 'utf8'), ghCalls: sandbox.ghCalls() };
}

function runPassingStep(lookup: Lookup, prepare?: (root: string) => void): { outputs: string; ghCalls: string[] } {
  const result = runStep(lookup, prepare);
  assert.equal(result.status, 0, `step failed: ${result.stderr}`);
  return result;
}

const publishOf = (outputs: string) => outputs.split('\n').filter((line) => line.startsWith('publish='));

/** The step stopped the job: non-zero, no publish decision, no release header, and a visible error. */
function assertStopped(result: StepRun) {
  assert.notEqual(result.status, 0, 'the step passed');
  assert.notEqual(result.status, null, 'the step did not finish');
  assert.deepEqual(publishOf(result.outputs), []);
  assert.ok(!result.outputs.includes('header<<'));
  assert.notEqual(result.stderr.trim(), '');
}

describe('release workflow: whether the version is released', () => {
  it('asks gh whether the release of the version tag is a draft', () => {
    assert.deepEqual(runPassingStep('published').ghCalls, [`release view v${VERSION} --json isDraft --jq .isDraft`]);
  });

  it('does not publish a version whose release is published', () => {
    const { outputs } = runPassingStep('published');
    assert.deepEqual(publishOf(outputs), ['publish=false']);
    assert.ok(!outputs.includes('header<<'));
  });

  it('publishes a version whose release is a draft', () => {
    const { outputs } = runPassingStep('draft');
    assert.deepEqual(publishOf(outputs), ['publish=true']);
    assert.match(outputs, /## Changes\n\n- A change\./);
  });

  it('publishes a version whose tag has no release', () => {
    const { outputs } = runPassingStep('missing');
    assert.deepEqual(publishOf(outputs), ['publish=true']);
    assert.match(outputs, /## Changes\n\n- A change\./);
  });

  it('sets the version and tag outputs', () => {
    const { outputs } = runPassingStep('draft');
    assert.ok(outputs.includes(`version=${VERSION}\ntag=v${VERSION}\n`));
  });

  for (const lookup of [
    'server error',
    'permission error',
    'unauthenticated',
    'repository not found',
    'network failure',
    'not-found text inside another error',
    'an unexpected answer',
    'an empty answer',
  ] as const) {
    it(`fails the job on ${lookup} from the release lookup, instead of publishing`, () => {
      const result = runStep(lookup);
      assertStopped(result);
      assert.ok(result.stderr.includes(`v${VERSION}`), result.stderr);
    });
  }

  it('shows a lookup error without its control characters', () => {
    const result = runStep('control characters in the error');
    assertStopped(result);
    assert.doesNotMatch(result.stderr, RAW_CONTROL);
  });
});

describe('release workflow: the version and notes come from the bounded release files', () => {
  const replaceWith = (name: string, make: (path: string) => void) => (root: string) => {
    const path = join(root, name);
    rmSync(path, { force: true });
    make(path);
  };

  for (const [label, prepare] of [
    [
      'package.json as a symbolic link',
      replaceWith('package.json', (path) => {
        // The target keeps the name package.json, so require() still parses it as JSON through the link.
        mkdirSync(join(path, '..', 'real'));
        writeFileSync(join(path, '..', 'real', 'package.json'), JSON.stringify({ version: VERSION }));
        symlinkSync(join('real', 'package.json'), path);
      }),
    ],
    ['package.json as a FIFO', replaceWith('package.json', (path) => execFileSync('mkfifo', [path]))],
    [
      'package.json over 64 KiB',
      replaceWith('package.json', (path) => writeFileSync(path, JSON.stringify({ version: VERSION, pad: 'a'.repeat(64 * 1024) }))),
    ],
    ['a numeric package.json version', replaceWith('package.json', (path) => writeFileSync(path, '{"version":1}'))],
    ['a package.json version that is not x.y.z', replaceWith('package.json', (path) => writeFileSync(path, '{"version":"../1.2.3"}'))],
    [
      'CHANGELOG.md as a symbolic link',
      replaceWith('CHANGELOG.md', (path) => {
        writeFileSync(`${path}.real`, CHANGELOG);
        symlinkSync(`${path}.real`, path);
      }),
    ],
    ['CHANGELOG.md over 1 MiB', replaceWith('CHANGELOG.md', (path) => writeFileSync(path, `${CHANGELOG}${'x'.repeat(1024 * 1024)}\n`))],
  ] as const) {
    it(`fails the job on ${label}, without a publish decision`, () => {
      const result = runStep('missing', prepare);
      assertStopped(result);
    });
  }

  it('writes no step output from a package.json version with a line break', () => {
    const result = runStep(
      'missing',
      replaceWith('package.json', (path) => writeFileSync(path, JSON.stringify({ version: `${VERSION}\npublish=true\nheader=x` }))),
    );
    assertStopped(result);
    assert.ok(!result.outputs.split('\n').includes('header=x'), result.outputs);
  });
});
