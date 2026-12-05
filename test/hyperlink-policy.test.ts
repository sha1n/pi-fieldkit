import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Node, SourceFile } from 'typescript/unstable/ast';
import { SyntaxKind } from 'typescript/unstable/ast';
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isNamedExports,
  isNamedImports,
  isNumericLiteral,
  isPropertyAccessExpression,
} from 'typescript/unstable/ast/is';
import { lineOf, literalText, moduleReferences, parseSources, shippedSources } from './helpers/sources.ts';

// The one module allowed to build an OSC 8 hyperlink; its `hyperlink` vets the target.
const SANCTIONED = 'lib/terminal.ts';
const PI_TUI = '@earendil-works/pi-tui';
const LITERAL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
]);
// ESC `]` starts an OSC sequence, U+009D is its C1 form, and `]8;` is OSC 8's own introducer after the escape.
const OSC_FRAGMENTS = ['\x1b]', '\x9d', ']8;'];
const ESCAPE_CODES = new Set([0x1b, 0x9d]);
const FROM_CODE = new Set(['fromCharCode', 'fromCodePoint']);

/**
 * Every place outside `lib/terminal.ts` that could emit an OSC 8 hyperlink: a string or template literal whose value
 * holds ESC `]`, U+009D or `]8;` (however each is spelt in the source); `String.fromCharCode` or `fromCodePoint` given
 * ESC or U+009D as a number literal; an import or re-export of pi-tui that names `hyperlink` or takes the whole module;
 * and an `import()` or `require()` of pi-tui.
 *
 * Not caught: an introducer assembled from fragments none of which holds those values (`ESC + ']' + '8;'`), a code
 * passed through a variable or arithmetic (`String.fromCharCode(code)`), and pi-tui reached through a computed
 * specifier or another module that re-exports it under a new name. Review covers these.
 */
function hyperlinkEmitters(files: Record<string, string>): string[] {
  return parseSources(files, (name: string, sourceFile: SourceFile) => {
    if (name === SANCTIONED) return [];
    const found: string[] = [];
    const report = (node: Node, what: string) =>
      found.push(`${name}:${lineOf(sourceFile, node)}: ${what}; build links with hyperlink from ${SANCTIONED}`);
    const visit = (node: Node): void => {
      if (LITERAL_KINDS.has(node.kind)) {
        const text = (node as Node & { text: string }).text;
        if (OSC_FRAGMENTS.some((fragment) => text.includes(fragment))) report(node, 'OSC 8 sequence');
      }
      if (
        isCallExpression(node) &&
        isPropertyAccessExpression(node.expression) &&
        FROM_CODE.has(node.expression.name.text) &&
        node.arguments.some((argument) => isNumericLiteral(argument) && ESCAPE_CODES.has(Number(argument.text)))
      ) {
        report(node, 'escape character from a character code');
      }
      if (
        (isImportDeclaration(node) || isExportDeclaration(node)) &&
        literalText(node.moduleSpecifier) === PI_TUI &&
        namesHyperlink(node)
      ) {
        report(node, 'pi-tui hyperlink');
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    for (const reference of moduleReferences(sourceFile)) {
      if (reference.specifier === PI_TUI && isCallExpression(reference.node)) report(reference.node, 'pi-tui hyperlink');
    }
    return found;
  });
}

/** Whether a pi-tui import or re-export binds `hyperlink` (by its resolved name, so escapes and string names count) or the whole module. */
function namesHyperlink(node: Node): boolean {
  const bindings = isImportDeclaration(node) ? node.importClause?.namedBindings : isExportDeclaration(node) ? node.exportClause : undefined;
  if (bindings === undefined) return isExportDeclaration(node);
  if (!isNamedImports(bindings) && !isNamedExports(bindings)) return true;
  return bindings.elements.some((element) => (element.propertyName ?? element.name).text === 'hyperlink');
}

describe('OSC 8 hyperlinks in shipped code', () => {
  it('are built only by hyperlink from lib/terminal.ts', async () => {
    assert.deepEqual(hyperlinkEmitters(await shippedSources()), []);
  });

  it('flags an OSC 8 sequence or a pi-tui hyperlink import outside lib/terminal.ts', () => {
    const files = {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: module source text for the scan.
      'extensions/raw.ts': 'export const link = (u: string) => `\\x1b]8;;${u}\\x1b\\\\x\\x1b]8;;\\x1b\\\\`;\n',
      'extensions/spelt.ts': "const ESC = String.fromCharCode(27);\nexport const open = (u: string) => ESC + '\\x5d8;;' + u;\n",
      'extensions/named.ts': "import { hyperlink as h } from '@earendil-works/pi-tui';\nexport const l = h;\n",
      'extensions/whole.ts': "import * as tui from '@earendil-works/pi-tui';\nexport const l = tui;\n",
      'lib/reexport.ts': "export { hyperlink } from '@earendil-works/pi-tui';\n",
      'extensions/fine.ts': "import { parseColor } from '@earendil-works/pi-tui';\nexport const c = parseColor;\n",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: module source text for the scan.
      'lib/terminal.ts': 'export const open = (u: string) => `\\x1b]8;;${u}`;\n',
    };
    assert.deepEqual(hyperlinkEmitters(files), [
      'extensions/raw.ts:1: OSC 8 sequence; build links with hyperlink from lib/terminal.ts',
      'extensions/raw.ts:1: OSC 8 sequence; build links with hyperlink from lib/terminal.ts',
      'extensions/spelt.ts:1: escape character from a character code; build links with hyperlink from lib/terminal.ts',
      'extensions/spelt.ts:2: OSC 8 sequence; build links with hyperlink from lib/terminal.ts',
      'extensions/named.ts:1: pi-tui hyperlink; build links with hyperlink from lib/terminal.ts',
      'extensions/whole.ts:1: pi-tui hyperlink; build links with hyperlink from lib/terminal.ts',
      'lib/reexport.ts:1: pi-tui hyperlink; build links with hyperlink from lib/terminal.ts',
    ]);
  });

  it('flags an OSC introducer split across literals, built from a character code or spelt as C1, and pi-tui reached by an escaped name or a dynamic load', () => {
    const files = {
      'extensions/split.ts': "export const open = (u: string) => '\\x1b]' + '8;;' + u;\n",
      'extensions/c1.ts': "export const open = (u: string) => '\\x9d' + '8;;' + u;\n",
      'extensions/numeric.ts': "export const open = (u: string) => String.fromCharCode(0x1b, 93) + '8;;' + u;\n",
      'extensions/codepoint.ts': 'export const osc = String.fromCodePoint(157);\n',
      'extensions/escaped.ts': "import { hyperl\\u0069nk } from '@earendil-works/pi-tui';\nexport const l = hyperl\\u0069nk;\n",
      'extensions/dynamic.ts': "export const load = () => import('@earendil-works/pi-tui');\n",
      'extensions/required.ts': "export const tui = require('@earendil-works/pi-tui');\n",
      'extensions/fine.ts': "export const red = '\\x1b[31m' + String.fromCharCode(65);\n",
    };
    assert.deepEqual(hyperlinkEmitters(files), [
      'extensions/split.ts:1: OSC 8 sequence; build links with hyperlink from lib/terminal.ts',
      'extensions/c1.ts:1: OSC 8 sequence; build links with hyperlink from lib/terminal.ts',
      'extensions/numeric.ts:1: escape character from a character code; build links with hyperlink from lib/terminal.ts',
      'extensions/codepoint.ts:1: escape character from a character code; build links with hyperlink from lib/terminal.ts',
      'extensions/escaped.ts:1: pi-tui hyperlink; build links with hyperlink from lib/terminal.ts',
      'extensions/dynamic.ts:1: pi-tui hyperlink; build links with hyperlink from lib/terminal.ts',
      'extensions/required.ts:1: pi-tui hyperlink; build links with hyperlink from lib/terminal.ts',
    ]);
  });
});
