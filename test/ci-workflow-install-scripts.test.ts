import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const WORKFLOWS = join(import.meta.dirname, '..', '.github', 'workflows');
const workflowFiles = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name));
const read = (name: string) => readFileSync(join(WORKFLOWS, name), 'utf8');

// npm 11 commands, with their aliases, that install packages and so run dependency lifecycle scripts by default.
const INSTALLING_COMMANDS = new Set([
  'ci',
  'clean-install',
  'ic',
  'install-clean',
  'isntall-clean',
  'install',
  'add',
  'i',
  'in',
  'ins',
  'inst',
  'insta',
  'instal',
  'isnt',
  'isnta',
  'isntal',
  'isntall',
  'install-test',
  'it',
  'install-ci-test',
  'cit',
  'clean-install-test',
  'sit',
  'rebuild',
  'rb',
  'update',
  'up',
  'upgrade',
  'udpate',
  'dedupe',
  'ddp',
  'link',
  'ln',
]);

/** Each `npm` invocation in `text` as its words, up to a shell separator or the end of the line. */
function npmInvocations(text: string): string[][] {
  const invocations: string[][] = [];
  for (const line of text.split('\n')) {
    for (const match of line.matchAll(/(?:^|[\s;&|(`$'"])npm\s+([^;&|\n)`]*)/g)) {
      invocations.push(match[1].trim().split(/\s+/).filter(Boolean));
    }
  }
  return invocations;
}

/** The npm command in `words`: the first word that is not an option. */
const commandOf = (words: string[]) => words.find((word) => !word.startsWith('-'));

/** Problems with one invocation: an installing command must disable lifecycle scripts, and nothing may re-enable them. */
// Any non-option word counts as the command, since an option such as `--prefix <dir>` can come before it.
function installProblems(words: string[]): string[] {
  const command = words.find((word) => !word.startsWith('-') && INSTALLING_COMMANDS.has(word));
  if (command === undefined) return [];
  const problems: string[] = [];
  if (command === 'rebuild' || command === 'rb') problems.push('runs lifecycle scripts by design; no dependency needs one');
  if (!words.includes('--ignore-scripts')) problems.push('lacks --ignore-scripts');
  const overrides = words.filter((word) => word !== '--ignore-scripts' && /ignore-scripts/i.test(word));
  if (overrides.length > 0) problems.push(`overrides it with ${overrides.join(' ')}`);
  return problems.map((problem) => `npm ${words.join(' ')}: ${problem}`);
}

describe('npmInvocations and installProblems', () => {
  for (const line of [
    'run: npm ci',
    'run: npm install',
    'run: npm i',
    'run: npm --prefix ci/pi-floor ci',
    'run: npm clean-install',
    'run: npm install-ci-test',
    'run: npm cit',
    'run: npm rebuild protobufjs',
    'run: npm ci --ignore-scripts --no-ignore-scripts',
    'run: npm ci --ignore-scripts --ignore-scripts=false',
    'run: echo ok && npm ci',
    'run: cd ci && npm install --ignore-scripts=false',
  ]) {
    it(`reports ${line}`, () => {
      const problems = npmInvocations(line).flatMap(installProblems);
      assert.ok(problems.length > 0, line);
    });
  }

  for (const line of [
    'run: npm ci --ignore-scripts',
    'run: npm audit --audit-level=high',
    'run: npm run typecheck',
    'run: npm test',
    'run: npm ls typebox --all --parseable',
  ]) {
    it(`accepts ${line}`, () => {
      assert.deepEqual(npmInvocations(line).flatMap(installProblems), []);
    });
  }
});

describe('CI installs dependencies with their lifecycle scripts disabled', () => {
  for (const name of workflowFiles) {
    it(`${name} installs packages only with --ignore-scripts`, () => {
      assert.deepEqual(npmInvocations(read(name)).flatMap(installProblems), []);
    });
  }

  /** The text of each job under `jobs:` in a workflow, by job id. */
  function jobs(workflow: string): Map<string, string> {
    const result = new Map<string, string>();
    const lines = workflow.split('\n');
    const start = lines.indexOf('jobs:');
    assert.ok(start >= 0, 'no top-level jobs:');
    let current: string | undefined;
    for (const line of lines.slice(start + 1)) {
      if (/^\S/.test(line)) break;
      const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1];
      if (id) {
        current = id;
        result.set(id, '');
      } else if (current) result.set(current, `${result.get(current)}${line}\n`);
    }
    return result;
  }

  it('ci.yml installs with npm ci --ignore-scripts in each job that sets up Node, before any other npm command', () => {
    const ci = jobs(read('ci.yml'));
    const nodeJobs = [...ci].filter(([, text]) => text.includes('actions/setup-node@')).map(([id]) => id);
    assert.deepEqual(nodeJobs, ['test', 'test-pi-floor', 'deps']);
    for (const id of nodeJobs) {
      const invocations = npmInvocations(ci.get(id) ?? '');
      assert.deepEqual(invocations[0], ['ci', '--ignore-scripts'], `${id}: first npm command`);
      assert.equal(invocations.filter((words) => commandOf(words) === 'ci').length, 1, `${id}: one install`);
    }
  });
});
