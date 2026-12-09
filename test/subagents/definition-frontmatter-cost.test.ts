import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { MAX_DEFINITION_BYTES, discoverDefinitions, type DiscoveryResult } from '../../extensions/subagents/definitions.ts';

// Frontmatter lines are split on LF and CRLF only, so a lone CR, U+2028 and U+2029 stay inside a line, where a
// regular expression's `.` does not match them. Parsing must stay linear in the line length for such lines.

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definition-cost-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes one user agent file with the given frontmatter lines and returns the discovery base directory. */
function fixture(frontmatter: string[]): string {
  const base = join(root, String(counter++));
  const userAgentsDir = join(base, 'user');
  mkdirSync(userAgentsDir, { recursive: true });
  const content = `---\n${frontmatter.join('\n')}\n---\n\nYou are a test agent.\n`;
  assert.ok(Buffer.byteLength(content, 'utf8') <= MAX_DEFINITION_BYTES, 'the fixture exceeds the definition file cap');
  writeFileSync(join(userAgentsDir, 'agent.md'), content);
  return base;
}

async function discover(frontmatter: string[]): Promise<DiscoveryResult> {
  const base = fixture(frontmatter);
  return discoverDefinitions({
    projectRoot: base,
    projectAgentsDir: join(base, 'project'),
    userAgentsDir: join(base, 'user'),
    projectTrusted: true,
  });
}

const HEAD = ['name: tester', 'description: Test agent.'];
// Room below the cap for the head, the delimiters, the body and multi-byte characters in the run.
const RUN = MAX_DEFINITION_BYTES - 1024;
const LIST_ITEM_REASON = 'invalid frontmatter: expected a list item for "tools": -';
// The quoted line is cut to this many UTF-8 bytes and holds no line break, line separator or control character.
const ECHO_BYTES = 256;
const ECHO_START_BYTES = Buffer.byteLength('invalid frontmatter: expected a list item for "tools": ', 'utf8');
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Repeats `unit` to `bytes` UTF-8 bytes or fewer. */
function run(unit: string, bytes: number): string {
  return unit.repeat(Math.floor(bytes / Buffer.byteLength(unit, 'utf8')));
}

interface Case {
  label: string;
  frontmatter: string[];
  expect: { loaded: false; reasonPrefix: string; reason?: string } | { loaded: true; tools: string[] | undefined };
}

const MANY_SHORT_ITEM = `- ${' '.repeat(64)}a\u2028b`;
const MANY_SHORT_ITEMS = Array.from({ length: Math.floor(RUN / (Buffer.byteLength(MANY_SHORT_ITEM, 'utf8') + 1)) }, () => MANY_SHORT_ITEM);

const CASES: Case[] = [
  {
    label: 'a space run before a scalar holding U+2028',
    frontmatter: [...HEAD, 'tools:', `- ${run(' ', RUN)}a\u2028b`],
    expect: { loaded: false, reasonPrefix: LIST_ITEM_REASON, reason: `${LIST_ITEM_REASON} a b` },
  },
  {
    label: 'a tab run before a scalar holding U+2029',
    frontmatter: [...HEAD, 'tools:', `-\t${run('\t', RUN)}a\u2029b`],
    expect: { loaded: false, reasonPrefix: LIST_ITEM_REASON },
  },
  {
    label: 'a space run before a scalar holding a lone CR',
    frontmatter: [...HEAD, 'tools:', `- ${run(' ', RUN)}a\rb`],
    expect: { loaded: false, reasonPrefix: LIST_ITEM_REASON },
  },
  {
    label: 'an indentation run and a separator run around the dash',
    frontmatter: [...HEAD, 'tools:', `${run(' ', RUN / 2)}- ${run(' ', RUN / 2)}a\u2028b`],
    expect: { loaded: false, reasonPrefix: LIST_ITEM_REASON },
  },
  {
    label: 'a run of mixed whitespace including no-break spaces',
    frontmatter: [...HEAD, 'tools:', `- ${run(' \t\u00a0\u3000', RUN)}a\u2028b`],
    expect: { loaded: false, reasonPrefix: LIST_ITEM_REASON },
  },
  {
    label: 'many short malformed items under a known key',
    frontmatter: [...HEAD, 'tools:', ...MANY_SHORT_ITEMS],
    expect: { loaded: false, reasonPrefix: LIST_ITEM_REASON },
  },
  {
    label: 'many short malformed items under an unknown key',
    frontmatter: [...HEAD, 'metadata:', ...MANY_SHORT_ITEMS],
    expect: { loaded: true, tools: undefined },
  },
  {
    label: 'a key line with a space run before a scalar holding U+2028',
    frontmatter: ['name: tester', `description: ${run(' ', RUN)}a\u2028b`],
    expect: { loaded: false, reasonPrefix: 'invalid frontmatter: cannot parse line 2' },
  },
];

describe('definition frontmatter parsing within a deadline', () => {
  const DEADLINE_MS = 10_000;
  const PARSE_BOUND_MS = 500;

  it('parses malformed lines near the definition file cap in bounded time', async () => {
    const cases = CASES.map((c) => ({ label: c.label, base: fixture(c.frontmatter) }));
    const worker = new Worker(new URL('./fixtures/definition-parse-worker.ts', import.meta.url), { workerData: { cases } });
    const results = new Map<string, { ms: number; loaded: boolean; tools: string[] | undefined; reasons: string[] }>();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          worker.on(
            'message',
            (message: { done?: true; label: string; ms: number; loaded: boolean; tools: string[] | undefined; reasons: string[] }) => {
              if (message.done) resolve();
              else results.set(message.label, message);
            },
          );
          worker.once('error', reject);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `discovery did not finish within ${DEADLINE_MS} ms; finished: ${JSON.stringify([...results.keys()])}; pending: ${JSON.stringify(CASES.map((c) => c.label).filter((l) => !results.has(l)))}`,
                ),
              ),
            DEADLINE_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
    for (const c of CASES) {
      const result = results.get(c.label);
      assert.ok(result, `${c.label}: no result`);
      assert.ok(result.ms < PARSE_BOUND_MS, `${c.label}: parsed in ${Math.round(result.ms)} ms`);
      assert.equal(result.loaded, c.expect.loaded, c.label);
      if (c.expect.loaded) {
        assert.deepEqual(result.reasons, [], c.label);
        assert.deepEqual(result.tools, c.expect.tools, c.label);
      } else {
        assert.equal(result.reasons.length, 1, c.label);
        assert.ok(result.reasons[0].startsWith(c.expect.reasonPrefix), `${c.label}: ${result.reasons[0].slice(0, 80)}`);
        assert.doesNotMatch(result.reasons[0], FORBIDDEN, c.label);
        assert.ok(
          Buffer.byteLength(result.reasons[0], 'utf8') <= ECHO_START_BYTES + ECHO_BYTES,
          `${c.label}: ${Buffer.byteLength(result.reasons[0], 'utf8')} bytes`,
        );
        if (c.expect.reason !== undefined) assert.equal(result.reasons[0], c.expect.reason, c.label);
      }
    }
  });
});

describe('definition frontmatter list forms keep parsing', () => {
  const cases: Array<{ label: string; lines: string[]; tools: string[] }> = [
    { label: 'indented block list', lines: ['tools:', '  - read', '  - grep'], tools: ['read', 'grep'] },
    { label: 'unindented block list', lines: ['tools:', '- read', '- grep'], tools: ['read', 'grep'] },
    { label: 'tab separator', lines: ['tools:', '-\tread', '-\t\tgrep'], tools: ['read', 'grep'] },
    { label: 'long separator runs', lines: ['tools:', `-${' '.repeat(4096)}read`, `-${'\t'.repeat(4096)}grep`], tools: ['read', 'grep'] },
    { label: 'no-break space separator', lines: ['tools:', '-\u00a0read'], tools: ['read'] },
    { label: 'trailing whitespace and comments', lines: ['tools:', '- read   ', '- grep # search', '  # note'], tools: ['read', 'grep'] },
    { label: 'quoted items', lines: ['tools:', '- "read"', "- 'grep' # c"], tools: ['read', 'grep'] },
    { label: 'blank lines between items', lines: ['tools:', '- read', '', '   ', '- grep'], tools: ['read', 'grep'] },
    { label: 'flow list', lines: ['tools: [read, grep]'], tools: ['read', 'grep'] },
    { label: 'comma-separated scalar', lines: ['tools: read, grep'], tools: ['read', 'grep'] },
  ];
  for (const c of cases) {
    it(`parses a ${c.label}`, async () => {
      const result = await discover([...HEAD, ...c.lines]);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(result.definitions.find((d) => d.name === 'tester')?.tools, c.tools);
    });
  }

  const malformed: Array<{ label: string; lines: string[]; reason: string }> = [
    {
      label: 'an item without a separator',
      lines: ['tools:', '  -read'],
      reason: 'invalid frontmatter: expected a list item for "tools": -read',
    },
    { label: 'an unindented item without a separator', lines: ['tools:', '-read'], reason: 'invalid frontmatter: cannot parse line 4' },
    { label: 'an empty item', lines: ['tools:', '- read', '-'], reason: 'invalid frontmatter: empty list item for "tools"' },
    {
      label: 'an item of only whitespace',
      lines: ['tools:', `-${' '.repeat(64)}`],
      reason: 'invalid frontmatter: empty list item for "tools"',
    },
  ];
  for (const c of malformed) {
    it(`rejects ${c.label}`, async () => {
      const result = await discover([...HEAD, ...c.lines]);
      assert.equal(
        result.definitions.find((d) => d.name === 'tester'),
        undefined,
      );
      assert.deepEqual(
        result.warnings.map((w) => w.reason),
        [c.reason],
      );
    });
  }
});
