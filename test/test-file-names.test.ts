import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Node, SourceFile } from 'typescript/unstable/ast';
import {
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isStringLiteral,
  isTemplateExpression,
} from 'typescript/unstable/ast/is';
import { scanFiles } from './helpers/scan.ts';
import { lineOf, parseSources } from './helpers/sources.ts';

const TEST_ROOT = import.meta.dirname;
const MAX_PARSED_SOURCE_BYTES = 32 * 1024 * 1024;
const REVIEW_ROUND_NAME = /(^|[^a-z])review([^a-z]|$)|phase[-_ ]?\d/i;
// Narrower than REVIEW_ROUND_NAME: suite names may name pull-request reviews as behaviour (pr-status).
const REVIEW_ROUND_TAG = /\([^)]*\breview\b[^)]*\)|\breview \d|\bfinding \d|\bphase ?\d/i;
const SUITE_FUNCTIONS = new Set(['describe', 'it', 'test']);
const SUITE_MODIFIERS = new Set(['only', 'skip', 'todo']);

/** Whether `callee` is `describe`, `it` or `test`, with or without `.only`, `.skip` or `.todo`. */
function isSuiteFunction(callee: Node): boolean {
  if (isIdentifier(callee)) return SUITE_FUNCTIONS.has(callee.text);
  return (
    isPropertyAccessExpression(callee) &&
    isIdentifier(callee.expression) &&
    SUITE_FUNCTIONS.has(callee.expression.text) &&
    isIdentifier(callee.name) &&
    SUITE_MODIFIERS.has(callee.name.text)
  );
}

/** The literal text of a name argument, with `${…}` for each substitution of a template. */
function literalName(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => `\${…}${span.literal.text}`).join('');
  return undefined;
}

function sourceOffenders(path: string, sourceFile: SourceFile): string[] {
  const offenders: string[] = [];
  const visit = (node: Node): void => {
    if (isCallExpression(node) && isSuiteFunction(node.expression)) {
      const name = literalName(node.arguments[0]);
      if (name !== undefined && REVIEW_ROUND_TAG.test(name)) offenders.push(`${path}:${lineOf(sourceFile, node)}: ${name}`);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return offenders;
}

/** Every `describe`, `it` or `test` call in `files` (path → source) whose literal first argument carries a review-round tag. */
function suiteNameOffenders(files: Record<string, string>): string[] {
  return parseSources(files, sourceOffenders);
}

/**
 * Reads every `.test.ts` file below `root` for one parse, reporting a problem and reading no further once adding a file
 * would take the total past `maxTotalBytes`.
 */
async function collectTestSources(
  root: string,
  maxTotalBytes = MAX_PARSED_SOURCE_BYTES,
): Promise<{ problems: string[]; files: Record<string, string> }> {
  const problems: string[] = [];
  const files: Record<string, string> = {};
  let totalBytes = 0;
  for await (const item of scanFiles(root, ['.'], (name) => name.endsWith('.test.ts'))) {
    if (item.kind === 'problem') problems.push(item.problem);
    if (item.kind !== 'file') continue;
    totalBytes += Buffer.byteLength(item.text);
    if (totalBytes > maxTotalBytes) {
      problems.push(`${item.path}: test sources exceed ${maxTotalBytes} bytes in total`);
      break;
    }
    files[item.path] = item.text;
  }
  return { problems, files };
}

describe('test file names', () => {
  for (const name of ['preview.test.ts', 'pr-status-reviews.test.ts', 'viewer-history-anchor.test.ts']) {
    it(`the name pattern accepts ${name}`, () => {
      assert.doesNotMatch(name, REVIEW_ROUND_NAME);
    });
  }

  for (const name of ['tools-review.test.ts', 'index-phase-4.test.ts', 'index-phase_4.test.ts', 'phase4.test.ts', 'review.test.ts']) {
    it(`the name pattern rejects ${name}`, () => {
      assert.match(name, REVIEW_ROUND_NAME);
    });
  }

  it('the suite-name check finds a tagged name on the line after the opening parenthesis', () => {
    const text = ['describe', "(\n  'suite (", 'review 3)', "', () => {});\n"].join('');
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), ['sample.test.ts:1: suite (review 3)']);
  });

  it('the suite-name check reports the line of the call and ignores untagged names', () => {
    const text = ["it('reviews the pull request', () => {});\n", 'it', "('finding ", "2', () => {});\n"].join('');
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), ['sample.test.ts:2: finding 2']);
  });

  it('the suite-name check ignores a tagged call inside a comment, a string, a template or a regular expression', () => {
    const text = [
      "// Renamed from describe('review 3', ...).",
      "/* it('finding 2', () => {}); */",
      'const note = "describe(\'review 3\', () => {})";',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: test source text that the name scanner reads.
      "const quoted = `it('finding 2') ${note.length} test('phase 4')`;",
      "const pattern = /describe\\('review 3'/;",
      "describe('reviews the pull request', () => {});",
    ].join('\n');
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), []);
  });

  it('the suite-name check finds a call with a space before the parenthesis', () => {
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': "describe ('review 3', () => {});" }), ['sample.test.ts:1: review 3']);
  });

  it('the suite-name check finds .skip, .only, .todo and template-named calls and ignores a method of another object', () => {
    const text = [
      "describe.skip('review 3', () => {});",
      "it.only('finding 2', () => {});",
      'test.todo(`phase 4`);',
      "suite.describe('review 5', () => {});",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: test source text that the name scanner reads.
      'it(`finding ${`${2}`} of review 3 for ${input}`, () => {});',
    ].join('\n');
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), [
      'sample.test.ts:1: review 3',
      'sample.test.ts:2: finding 2',
      'sample.test.ts:3: phase 4',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: test source text that the name scanner reads.
      'sample.test.ts:5: finding ${…} of review 3 for ${…}',
    ]);
  });

  it('the suite-name check finds a tagged call that spans several lines', () => {
    const text = "const ratio = total / 2;\nit(\n  // the name\n  'finding 2',\n  () => {},\n);\n";
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), ['sample.test.ts:2: finding 2']);
  });

  it('the suite-name check ignores a tagged call inside a regular expression after a control condition', () => {
    const text = "if (true) /describe('review 3')/.test(input);";
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), []);
  });

  it('the suite-name check finds a tagged call after a division by a non-null assertion', () => {
    const text = "const ratio = total! / 2; describe('review 3', () => {});";
    assert.deepEqual(suiteNameOffenders({ 'sample.test.ts': text }), ['sample.test.ts:1: review 3']);
  });

  it('the source collector accepts test sources exactly at the total byte cap and rejects one byte more', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'test-file-names-')));
    try {
      writeFileSync(join(root, 'a.test.ts'), 'x'.repeat(6));
      writeFileSync(join(root, 'b.test.ts'), 'y'.repeat(4));
      const atCap = await collectTestSources(root, 10);
      assert.deepEqual(atCap.problems, []);
      assert.deepEqual(Object.keys(atCap.files).sort(), ['a.test.ts', 'b.test.ts']);
      const overCap = await collectTestSources(root, 9);
      assert.equal(overCap.problems.length, 1);
      assert.match(overCap.problems[0], /: test sources exceed 9 bytes in total$/);
      assert.equal(Object.keys(overCap.files).length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('name the behaviour they cover, not a review round or phase', async () => {
    const offenders: string[] = [];
    for await (const { path } of scanFiles(TEST_ROOT, ['.'], () => false)) {
      if (REVIEW_ROUND_NAME.test(path)) offenders.push(path);
    }
    assert.deepEqual(offenders.sort(), []);
  });

  it('describe and it names carry no review-round tag', async () => {
    const { problems, files } = await collectTestSources(TEST_ROOT);
    assert.deepEqual(problems, []);
    assert.ok(Object.keys(files).length > 0, 'the scan finds test files');
    assert.deepEqual(suiteNameOffenders(files).sort(), []);
  });
});
