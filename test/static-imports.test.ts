import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Node, SourceFile } from 'typescript/unstable/ast';
import {
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isNamedImports,
  isNamespaceImport,
  isPropertyAccessExpression,
} from 'typescript/unstable/ast/is';
import { SyntaxKind } from 'typescript/unstable/ast';
import { isRelative, literalText, parseSources, shippedSources } from './helpers/sources.ts';

const NODE_MODULE_SPECIFIERS = new Set(['node:module', 'module']);

/** The local names `createRequire` and the `node:module` namespace are bound to by the file's imports. */
function createRequireBindings(sourceFile: SourceFile): { functions: Set<string>; namespaces: Set<string> } {
  const functions = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!isImportDeclaration(statement)) continue;
    const from = literalText(statement.moduleSpecifier);
    const clause = statement.importClause;
    if (from === undefined || !NODE_MODULE_SPECIFIERS.has(from) || !clause) continue;
    if (clause.name) namespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).text === 'createRequire') functions.add(element.name.text);
      }
    }
  }
  return { functions, namespaces };
}

function violationsIn(sourceFile: SourceFile): Array<{ line: number; reason: string }> {
  const found: Array<{ line: number; reason: string }> = [];
  const report = (node: Node, reason: string) => {
    found.push({ line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1, reason });
  };
  const { functions, namespaces } = createRequireBindings(sourceFile);
  const visit = (node: Node): void => {
    if (isCallExpression(node)) {
      const specifier = literalText(node.arguments[0]);
      if (node.expression.kind === SyntaxKind.ImportKeyword) {
        if (specifier === undefined) report(node, 'import() of a computed path');
        else if (isRelative(specifier)) report(node, `import('${specifier}')`);
      } else if (isIdentifier(node.expression) && node.expression.text === 'require') {
        if (specifier === undefined) report(node, 'require() of a computed path');
        else if (isRelative(specifier)) report(node, `require('${specifier}')`);
      }
    }
    if (isImportSpecifier(node) && functions.has(node.name.text)) {
      report(node, 'createRequire');
      return;
    }
    if (isIdentifier(node) && functions.has(node.text)) report(node, 'createRequire');
    if (
      isPropertyAccessExpression(node) &&
      isIdentifier(node.expression) &&
      namespaces.has(node.expression.text) &&
      node.name.text === 'createRequire'
    ) {
      report(node, 'createRequire');
      return;
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * Parses `files` (name → TypeScript source) with the TypeScript compiler and returns every
 * dynamic `import()` or `require()` of a relative or computed path, and use of `createRequire`
 * bound by a static import of `node:module` or `module`, as `name:line: reason`; other ways of obtaining it are not detected.
 */
function findCallTimeLoads(files: Record<string, string>): string[] {
  return parseSources(files, (name, sourceFile) => violationsIn(sourceFile).map(({ line, reason }) => `${name}:${line}: ${reason}`));
}

/**
 * pi can update this package in place while a session runs. A module loaded at call time then
 * comes from the new files while its dependencies are the old, cached ones, and their exports
 * may no longer match. Static imports load the whole graph from one version at startup.
 */
describe('local module imports', () => {
  it('recognizes relative, computed, and createRequire-based loads, and allows package loads, unrelated createRequire, comments, strings, and types', () => {
    const flagged: Record<string, string> = {
      'multiline.ts': "export const m = import(\n  './a.ts'\n);\n",
      'template.ts': 'export const m = import(`./a.ts`);\n',
      'computed.ts': 'declare const path: string;\nexport const m = import(path);\n',
      'require.ts': "declare const require: (id: string) => unknown;\nexport const m = require('../b');\n",
      'create-require.ts': "import { createRequire } from 'node:module';\nexport const load = createRequire(import.meta.url);\n",
      'require-computed.ts':
        'declare const require: (id: string) => unknown;\ndeclare const name: string;\nexport const m = require(name);\n',
      'create-require-import.ts': "import { createRequire } from 'node:module';\nexport {};\n",
      'create-require-namespace.ts': "import * as m from 'module';\ndeclare const x: string;\nexport const load = m.createRequire(x);\n",
    };
    const allowed: Record<string, string> = {
      'comment.ts': "// import('./x.ts')\n/* require('./y') */\nexport {};\n",
      'string.ts': 'export const s = "import(\'./x.ts\')";\n',
      'type.ts': "export type T = import('./x.ts').T;\n",
      'package.ts': "export const m = import('@scope/pkg');\nexport const n = import('node:fs');\n",
      'static.ts': "import { x } from './x.ts';\nexport { x };\n",
      'require-package.ts': "declare const require: (id: string) => unknown;\nexport const m = require('pkg');\n",
      'local-create-require.ts': 'function createRequire() {}\ncreateRequire();\nexport {};\n',
    };
    const offenders = findCallTimeLoads({ ...flagged, ...allowed });
    assert.deepEqual(
      offenders.filter((offender) => Object.keys(allowed).some((name) => offender.startsWith(`${name}:`))),
      [],
    );
    assert.deepEqual(offenders, [
      "multiline.ts:1: import('./a.ts')",
      "template.ts:1: import('./a.ts')",
      'computed.ts:2: import() of a computed path',
      "require.ts:2: require('../b')",
      'create-require.ts:1: createRequire',
      'create-require.ts:2: createRequire',
      'require-computed.ts:3: require() of a computed path',
      'create-require-import.ts:1: createRequire',
      'create-require-namespace.ts:3: createRequire',
    ]);
  });

  it('are static: no dynamic import() or require() of a relative or computed path, nor createRequire statically imported from node:module or module, under extensions/ or lib/', async () => {
    const offenders = findCallTimeLoads(await shippedSources());
    assert.deepEqual(offenders, [], `local modules loaded at call time:\n${offenders.join('\n')}`);
  });
});
