import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { discoverDefinitions } from '../../extensions/subagents/definitions.ts';

// A definition warning that quotes file content quotes it as `fitSingleLine` from output.ts renders it: whitespace
// runs (CR, U+2028, U+2029 and tabs included) become one space, control characters are removed, and the text is cut
// to ECHO_BYTES UTF-8 bytes, ending in " […]" when cut. No definition-warning cap existed before; the warnings were
// only passed through `singleLine` where they are drawn.

const ECHO_BYTES = 256;
const ELLIPSIS = ' […]';
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LONG = 'x'.repeat(1000);
// Controls that a key line can hold: `.` in its pattern does not match CR, U+2028 or U+2029.
const INLINE_CONTROLS = 'a\u0007b\u001b[31mc\u0085d\u007fe\ti';
const INLINE_CONTROLS_ECHO = 'ab[31mcde i';
// A block line may also hold a lone CR and the JavaScript line separators.
const LINE_CONTROLS = 'a\u0007b\u001b[31mc\u0085d\u007fe\rf\u2028g\u2029h\ti';
const LINE_CONTROLS_ECHO = 'ab[31mcde f g h i';

/** The echo of `head` followed by LONG: `head` and as many `x` as fit before the ellipsis in ECHO_BYTES. */
function cutLong(head: string): string {
  return head + 'x'.repeat(ECHO_BYTES - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(ELLIPSIS, 'utf8')) + ELLIPSIS;
}

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definition-echo-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function reasonOf(frontmatter: string[]): Promise<string> {
  const base = join(root, String(counter++));
  const userAgentsDir = join(base, 'user');
  mkdirSync(userAgentsDir, { recursive: true });
  writeFileSync(join(userAgentsDir, 'agent.md'), `---\n${frontmatter.join('\n')}\n---\n\nBody.\n`);
  const result = await discoverDefinitions({
    projectRoot: base,
    projectAgentsDir: join(base, 'project'),
    userAgentsDir,
    projectTrusted: true,
  });
  assert.equal(result.definitions.length, result.definitions.filter((d) => d.source === 'built-in').length, 'the file was loaded');
  assert.equal(result.warnings.length, 1);
  return result.warnings[0].reason;
}

const HEAD = ['name: tester', 'description: Test agent.'];
const LIST_ITEM = 'invalid frontmatter: expected a list item for "tools": ';
const BLOCK_INDENT = 'invalid frontmatter: bad block scalar indentation: ';
const UNTERMINATED_LIST = 'invalid frontmatter: unterminated list: ';
const TEXT_AFTER_QUOTE = 'invalid frontmatter: unexpected text after quoted value: ';
const INVALID_ESCAPE = 'invalid frontmatter: invalid escape in quoted value: ';
const UNTERMINATED_QUOTE = 'invalid frontmatter: unterminated quoted value: ';
const NAME_SUFFIX = '": use lowercase letters, digits, and hyphens';
const ENTRY_SUFFIX = '": expected a tool name without control characters, commas, whitespace, or a leading + or -';

const CASES: Array<{ label: string; frontmatter: string[]; reason: string }> = [
  { label: 'a long list item', frontmatter: [...HEAD, 'tools:', `  -${LONG}`], reason: LIST_ITEM + cutLong('-') },
  {
    label: 'a list item with controls',
    frontmatter: [...HEAD, 'tools:', `  -${LINE_CONTROLS}`],
    reason: `${LIST_ITEM}-${LINE_CONTROLS_ECHO}`,
  },
  {
    label: 'a long badly indented block scalar line',
    frontmatter: ['name: tester', 'description: |', '    first', `  ${LONG}`],
    reason: BLOCK_INDENT + cutLong(''),
  },
  {
    label: 'a badly indented block scalar line with controls',
    frontmatter: ['name: tester', 'description: |', '    first', `  ${LINE_CONTROLS}`],
    reason: BLOCK_INDENT + LINE_CONTROLS_ECHO,
  },
  { label: 'a long unterminated flow list', frontmatter: [...HEAD, `tools: [${LONG}`], reason: UNTERMINATED_LIST + cutLong('[') },
  {
    label: 'an unterminated flow list with controls',
    frontmatter: [...HEAD, `tools: [${INLINE_CONTROLS}`],
    reason: `${UNTERMINATED_LIST}[${INLINE_CONTROLS_ECHO}`,
  },
  { label: 'long text after a quoted value', frontmatter: [...HEAD, `model: "a" ${LONG}`], reason: TEXT_AFTER_QUOTE + cutLong('"a" ') },
  {
    label: 'text with controls after a quoted value',
    frontmatter: [...HEAD, `model: "a" ${INLINE_CONTROLS}`],
    reason: `${TEXT_AFTER_QUOTE}"a" ${INLINE_CONTROLS_ECHO}`,
  },
  { label: 'a long value with an invalid escape', frontmatter: [...HEAD, `model: "\\q${LONG}"`], reason: INVALID_ESCAPE + cutLong('"\\q') },
  {
    label: 'a value with an invalid escape and controls',
    frontmatter: [...HEAD, `model: "\\q${INLINE_CONTROLS}"`],
    reason: `${INVALID_ESCAPE}"\\q${INLINE_CONTROLS_ECHO}"`,
  },
  {
    label: 'a long unterminated double-quoted value',
    frontmatter: [...HEAD, `model: "${LONG}`],
    reason: UNTERMINATED_QUOTE + cutLong('"'),
  },
  {
    label: 'an unterminated double-quoted value with controls',
    frontmatter: [...HEAD, `model: "${INLINE_CONTROLS}`],
    reason: `${UNTERMINATED_QUOTE}"${INLINE_CONTROLS_ECHO}`,
  },
  {
    label: 'a long unterminated single-quoted value',
    frontmatter: [...HEAD, `model: '${LONG}`],
    reason: UNTERMINATED_QUOTE + cutLong("'"),
  },
  {
    label: 'an unterminated single-quoted value with controls',
    frontmatter: [...HEAD, `model: '${INLINE_CONTROLS}`],
    reason: `${UNTERMINATED_QUOTE}'${INLINE_CONTROLS_ECHO}`,
  },
  {
    label: 'a long invalid name',
    frontmatter: [`name: "X${LONG}"`, 'description: Test agent.'],
    reason: `invalid name "${cutLong('X')}${NAME_SUFFIX}`,
  },
  {
    label: 'an invalid name with controls',
    frontmatter: ['name: "A\\u0007b\\u001b[31mc\\u0085d\\u007fe\\u2028f"', 'description: Test agent.'],
    reason: `invalid name "Ab[31mcde f${NAME_SUFFIX}`,
  },
  {
    label: 'a long invalid tool entry',
    frontmatter: [...HEAD, `tools: ["+${LONG}"]`],
    reason: `invalid "tools" entry "${cutLong('+')}${ENTRY_SUFFIX}`,
  },
  {
    label: 'an invalid tool entry with controls',
    frontmatter: [...HEAD, 'tools: ["+a\\u0007b\\u001b[31mc\\u0085d\\u007fe\\u2028f"]'],
    reason: `invalid "tools" entry "+ab[31mcde f${ENTRY_SUFFIX}`,
  },
];

describe('definition warnings that quote file content', () => {
  for (const c of CASES) {
    it(`quote ${c.label} on one bounded line`, async () => {
      const reason = await reasonOf(c.frontmatter);
      assert.doesNotMatch(reason, FORBIDDEN);
      assert.equal(reason, c.reason);
    });
  }
});
