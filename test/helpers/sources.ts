import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Identifier, Node, ParameterDeclaration, SourceFile } from 'typescript/unstable/ast';
import { SyntaxKind } from 'typescript/unstable/ast';
import {
  isArrayBindingPattern,
  isArrowFunction,
  isBindingElement,
  isBlock,
  isCallExpression,
  isCaseClause,
  isCatchClause,
  isClassDeclaration,
  isClassExpression,
  isConstructorDeclaration,
  isDefaultClause,
  isExportDeclaration,
  isForInStatement,
  isForOfStatement,
  isForStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isMethodDeclaration,
  isModuleBlock,
  isNamedImports,
  isNamespaceImport,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isSetAccessorDeclaration,
  isShorthandPropertyAssignment,
  isSourceFile,
  isStringLiteral,
  isVariableDeclarationList,
  isVariableStatement,
} from 'typescript/unstable/ast/is';
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { API } from 'typescript/unstable/sync';
import { scanFiles } from './scan.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const SHIPPED_DIRS = ['extensions', 'lib'];
const VIRTUAL_ROOT = '/sources';
const JAVASCRIPT = /\.[cm]?jsx?$/;
// TypeScript modules other than `.ts`, declaration files included, which these checks do not parse.
const OTHER_TYPESCRIPT = /(\.d\.[cm]?ts|\.[cm]ts|\.tsx)$/;
/** About seven times the shipped directories' size when it was set (about 540 KiB). */
export const MAX_SHIPPED_BYTES = 4 * 1024 * 1024;

/**
 * The TypeScript sources pi loads from this package (below `root`), as root-relative name → source. Every entry in
 * the shipped directories is read under the scan's per-file byte cap, and all of them together under
 * `maxTotalBytes`; fails on a link or any entry that is not a real directory or a regular file, so no source is
 * skipped or read from outside the package, and, by name before reading it, on a JavaScript file or a TypeScript
 * module other than `.ts` (`.mts`, `.cts`, `.tsx`, a declaration file), which these checks do not parse.
 */
export async function shippedSources(root = ROOT, maxTotalBytes = MAX_SHIPPED_BYTES): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let totalBytes = 0;
  const unparsed = (name: string) => JAVASCRIPT.test(name) || OTHER_TYPESCRIPT.test(name);
  for await (const item of scanFiles(root, SHIPPED_DIRS, (name) => !unparsed(name))) {
    if (item.kind === 'problem') assert.fail(`shipped sources: ${item.problem}`);
    if (item.kind === 'entry') {
      if (JAVASCRIPT.test(item.path)) assert.fail(`shipped sources: ${item.path}: JavaScript; shipped code is TypeScript only`);
      assert.fail(`shipped sources: ${item.path}: not a .ts module; shipped code is .ts only`);
    }
    totalBytes += Buffer.byteLength(item.text);
    if (totalBytes > maxTotalBytes) assert.fail(`shipped sources: larger than ${maxTotalBytes} bytes in total`);
    if (item.path.endsWith('.ts')) files[item.path] = item.text;
  }
  return files;
}

export const isRelative = (specifier: string) => specifier.startsWith('./') || specifier.startsWith('../');

export function literalText(node: Node | undefined): string | undefined {
  if (node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))) return node.text;
  return undefined;
}

export interface ModuleReference {
  specifier: string;
  /** The import or export declaration, `import()` type, or `import()` / `require()` call that names the module. */
  node: Node;
}

/** Every module `sourceFile` names with a literal specifier: static imports, re-exports, `import()` types, and `import()` and `require()` calls. */
export function moduleReferences(sourceFile: SourceFile): ModuleReference[] {
  const found: ModuleReference[] = [];
  const visit = (node: Node): void => {
    let specifier: string | undefined;
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      specifier = literalText(node.moduleSpecifier);
    } else if (isImportTypeNode(node)) {
      if (isLiteralTypeNode(node.argument)) specifier = literalText(node.argument.literal);
    } else if (isCallExpression(node)) {
      const isLoad =
        node.expression.kind === SyntaxKind.ImportKeyword || (isIdentifier(node.expression) && node.expression.text === 'require');
      if (isLoad) specifier = literalText(node.arguments[0]);
    }
    if (specifier !== undefined) found.push({ specifier, node });
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return found;
}

/** The 1-based line `node` starts on. */
export function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/** Parses `files` (name → TypeScript source) with the TypeScript compiler, without resolving imports, and returns what `inspect` finds in each. */
export function parseSources<T>(files: Record<string, string>, inspect: (name: string, sourceFile: SourceFile) => T[]): T[] {
  const names = Object.keys(files);
  const virtualFiles: Record<string, string> = {
    [`${VIRTUAL_ROOT}/tsconfig.json`]: JSON.stringify({ compilerOptions: { noEmit: true, types: [], noResolve: true }, files: names }),
  };
  for (const name of names) virtualFiles[`${VIRTUAL_ROOT}/${name}`] = files[name];
  const api = new API({ cwd: VIRTUAL_ROOT, fs: createVirtualFileSystem(virtualFiles) });
  try {
    const project = api.updateSnapshot({ openProjects: [`${VIRTUAL_ROOT}/tsconfig.json`] }).getProject(`${VIRTUAL_ROOT}/tsconfig.json`);
    assert.ok(project, 'the virtual project loads');
    return names.flatMap((name) => {
      const sourceFile = project.program.getSourceFile(`${VIRTUAL_ROOT}/${name}`);
      assert.ok(sourceFile, `${name} parses`);
      return inspect(name, sourceFile);
    });
  } finally {
    api.close();
  }
}

type FunctionLike = Node & { parameters: readonly ParameterDeclaration[]; name?: Node };

export function isFunctionLike(node: Node): node is FunctionLike {
  return (
    isFunctionDeclaration(node) ||
    isFunctionExpression(node) ||
    isArrowFunction(node) ||
    isMethodDeclaration(node) ||
    isConstructorDeclaration(node) ||
    isGetAccessorDeclaration(node) ||
    isSetAccessorDeclaration(node)
  );
}

/** Whether the binding name or pattern `name` binds `identifier`. */
export function binds(name: Node | undefined, identifier: string): boolean {
  if (!name) return false;
  if (isIdentifier(name)) return name.text === identifier;
  if (isObjectBindingPattern(name) || isArrayBindingPattern(name)) {
    return name.elements.some((element) => isBindingElement(element) && binds(element.name, identifier));
  }
  return false;
}

export function statementDeclares(statement: Node, identifier: string): boolean {
  if (isVariableStatement(statement)) {
    return statement.declarationList.declarations.some((declaration) => binds(declaration.name, identifier));
  }
  if (isFunctionDeclaration(statement) || isClassDeclaration(statement)) return statement.name?.text === identifier;
  if (isImportDeclaration(statement)) {
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return (
      clause?.name?.text === identifier ||
      (bindings !== undefined && isNamespaceImport(bindings) && bindings.name.text === identifier) ||
      (bindings !== undefined && isNamedImports(bindings) && bindings.elements.some((element) => element.name.text === identifier))
    );
  }
  return false;
}

/** Whether `scope` itself declares `identifier`: as a parameter, its own name, a catch or loop variable, or a statement directly in it. */
export function scopeDeclares(scope: Node, identifier: string): boolean {
  if (isFunctionLike(scope)) {
    if (scope.parameters.some((parameter) => binds(parameter.name, identifier))) return true;
    return isFunctionExpression(scope) && scope.name?.text === identifier;
  }
  if (isClassExpression(scope)) return scope.name?.text === identifier;
  if (isCatchClause(scope)) return binds(scope.variableDeclaration?.name, identifier);
  if (isForStatement(scope) || isForOfStatement(scope) || isForInStatement(scope)) {
    const initializer = scope.initializer;
    return (
      initializer !== undefined &&
      isVariableDeclarationList(initializer) &&
      initializer.declarations.some((declaration) => binds(declaration.name, identifier))
    );
  }
  if (isBlock(scope) || isSourceFile(scope) || isModuleBlock(scope) || isCaseClause(scope) || isDefaultClause(scope)) {
    return scope.statements.some((statement) => statementDeclares(statement, identifier));
  }
  return false;
}

/** Whether `identifier` reads a value, as opposed to naming a declaration, a member, a property or a type. */
export function isValueReference(identifier: Node): boolean {
  const parent = identifier.parent;
  if (isShorthandPropertyAssignment(parent)) return true;
  if (parent.kind === SyntaxKind.TypeReference || parent.kind === SyntaxKind.TypeQuery || parent.kind === SyntaxKind.QualifiedName) {
    return false;
  }
  const named = parent as { name?: Node; propertyName?: Node };
  return named.name !== identifier && named.propertyName !== identifier;
}

/** The scope nearest `identifier` that declares its name, or `undefined` when no enclosing scope does (a global). */
export function declaringScope(identifier: Identifier): Node | undefined {
  for (let scope: Node | undefined = identifier.parent; scope; scope = scope.parent) {
    if (scopeDeclares(scope, identifier.text)) return scope;
  }
  return undefined;
}

/**
 * The declaration `identifier` reads, as written in its declaring scope: a variable declaration, a function
 * declaration, an import specifier, a parameter, or the scope itself for any other kind (a catch or loop variable,
 * a destructured binding, a class). `undefined` for a global.
 */
export function declarationOf(identifier: Identifier): Node | undefined {
  const scope = declaringScope(identifier);
  if (scope === undefined) return undefined;
  const name = identifier.text;
  const named = (node: Node | undefined) => node !== undefined && isIdentifier(node) && node.text === name;
  if (isFunctionLike(scope)) return scope.parameters.find((parameter) => named(parameter.name)) ?? scope;
  if (isBlock(scope) || isSourceFile(scope) || isModuleBlock(scope) || isCaseClause(scope) || isDefaultClause(scope)) {
    for (const statement of scope.statements) {
      if (isVariableStatement(statement)) {
        const found = statement.declarationList.declarations.find((declaration) => named(declaration.name));
        if (found) return found;
      }
      if (isFunctionDeclaration(statement) && named(statement.name)) return statement;
      const bindings = isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
      if (bindings !== undefined && isNamedImports(bindings)) {
        const found = bindings.elements.find((element) => named(element.name));
        if (found) return found;
      }
    }
  }
  return scope;
}
