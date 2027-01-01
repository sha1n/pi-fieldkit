import type { Identifier, Node, SourceFile } from 'typescript/ast';
import { SyntaxKind } from 'typescript/ast';
import {
  isArrowFunction,
  isAsExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isComputedPropertyName,
  isConstructorDeclaration,
  isElementAccessExpression,
  isExportDeclaration,
  isExportSpecifier,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isImportTypeNode,
  isMethodDeclaration,
  isNamedImports,
  isNamespaceImport,
  isNonNullExpression,
  isNumericLiteral,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isSatisfiesExpression,
  isSetAccessorDeclaration,
  isSpreadAssignment,
  isTypeAssertion,
  isVariableDeclaration,
} from 'typescript/ast/is';
import { declarationOf, declaringScope, isValueReference, lineOf, literalText, moduleReferences, parseSources } from './sources.ts';

export type Rule =
  | 'child_process module'
  | 'child_process import'
  | 'child_process use'
  | 'shell option'
  | 'console'
  | 'console module'
  | 'process.stdout'
  | 'process.stderr'
  | 'network module'
  | 'network global'
  | 'global fetch'
  | 'globalThis destructuring'
  | 'eval'
  | 'Function value'
  | 'vm module'
  | 'pi.exec'
  | 'global object'
  | 'module loading'
  | 'process object'
  | 'pi object';

export const RULES: readonly Rule[] = [
  'child_process module',
  'child_process import',
  'child_process use',
  'shell option',
  'console',
  'console module',
  'process.stdout',
  'process.stderr',
  'network module',
  'network global',
  'global fetch',
  'globalThis destructuring',
  'eval',
  'Function value',
  'vm module',
  'pi.exec',
  'global object',
  'module loading',
  'process object',
  'pi object',
];

export interface Finding {
  rule: Rule;
  file: string;
  line: number;
  /** The innermost enclosing named function, or `<module>`; see siteOf. */
  site: string;
  what: string;
}

/** A reviewed use: `count` findings of `rule` at `site` in `file`, no more and no fewer. */
export interface SiteExemption {
  rule: Rule;
  file: string;
  site: string;
  count: number;
  reason: string;
}

// A new entry needs a security review of the use at that site; see docs/engineering-standards.md, sections "Processes", "Terminal" and "Network".
export const SITE_EXEMPTIONS: readonly SiteExemption[] = [
  {
    rule: 'child_process module',
    file: 'extensions/subagents/index.ts',
    site: '<module>',
    count: 1,
    reason: 'imports node spawn by name to supply it as the default `spawn` dependency',
  },
  {
    rule: 'child_process use',
    file: 'extensions/subagents/index.ts',
    site: 'subagents',
    count: 1,
    reason: 'hands node spawn to rpc-child.ts as the default `spawn` dependency; starts nothing itself',
  },
  {
    rule: 'child_process module',
    file: 'extensions/subagents/rpc-child.ts',
    site: '<module>',
    count: 1,
    reason: 'imports node spawn by name to start the child pi process',
  },
  {
    rule: 'child_process use',
    file: 'extensions/subagents/rpc-child.ts',
    site: 'startRpcChild',
    count: 1,
    reason: 'starts the child pi process from an argv array, with the injected `spawn` or node spawn when none is injected',
  },
  {
    rule: 'process.stderr',
    file: 'extensions/subagents/warning.ts',
    site: 'deliverWarning',
    count: 1,
    reason: 'the fallback that keeps a warning from being dropped when no session UI exists to show it',
  },
  {
    rule: 'global fetch',
    file: 'extensions/web-search/route.ts',
    site: 'routedSearch',
    count: 1,
    reason: 'acquires the global and injects it into the native provider search it routes to; sends nothing itself',
  },
  {
    rule: 'global fetch',
    file: 'extensions/web-search/search.ts',
    site: 'webSearch',
    count: 1,
    reason: 'acquires the global as the default when no `fetch` is injected, and sends the OpenAI Responses request with it',
  },
  {
    rule: 'pi.exec',
    file: 'extensions/footer/index.ts',
    site: 'default',
    count: 1,
    reason: 'runs git with a fixed argv, a timeout, an abort signal and an output cap to read the branch state',
  },
  {
    rule: 'pi.exec',
    file: 'extensions/pr-status/index.ts',
    site: 'detect',
    count: 1,
    reason: 'binds pi.exec and injects it into remote detection (repo.ts), which runs git and gh with fixed argv arrays',
  },
  {
    rule: 'pi.exec',
    file: 'extensions/pr-status/index.ts',
    site: 'fetchView',
    count: 1,
    reason: 'runs gh pr view with a fixed argv',
  },
  {
    rule: 'pi.exec',
    file: 'extensions/worker-notice/orca.ts',
    site: 'peek',
    count: 1,
    reason: 'peeks at a local Orca Run with validated IDs, fixed flags, a timeout, an abort signal and an output cap',
  },
  {
    rule: 'pi object',
    file: 'extensions/subagents/index.ts',
    site: 'recordBackgroundUsage',
    count: 1,
    reason: 'binds pi to a type that declares appendUsage as optional, since Pi 1.7.0 lacks it; only that method is called through it',
  },
  {
    rule: 'global object',
    file: 'extensions/subagents/prompt-cleanup.ts',
    site: 'owned',
    count: 3,
    reason: 'keeps the process-wide cleanup registry under a private symbol key on the global object',
  },
  {
    rule: 'global object',
    file: 'extensions/subagents/lingering.ts',
    site: 'broker',
    count: 3,
    reason: 'keeps the process-wide lingering-run broker under a private symbol key on the global object',
  },
];

const CHILD_PROCESS_SPECIFIERS = new Set(['node:child_process', 'child_process']);
const NETWORK_MODULES = ['http', 'https', 'net', 'tls', 'dgram', 'http2'];
export const NETWORK_SPECIFIERS = new Set(NETWORK_MODULES.flatMap((name) => [name, `node:${name}`]));
const VM_SPECIFIERS = new Set(['node:vm', 'vm']);
const CONSOLE_SPECIFIERS = new Set(['node:console', 'console']);
const MODULE_LOADING_SPECIFIERS = new Set(['module', 'node:module', 'worker_threads', 'node:worker_threads']);
export const NETWORK_GLOBALS = new Set(['WebSocket', 'EventSource']);
const TERMINAL_STREAMS = new Set(['stdout', 'stderr']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window']);
const PROCESS_LOADERS = new Set(['binding', '_linkedBinding', 'dlopen', 'getBuiltinModule', 'mainModule']);
// Bounds the alias chain a self-referencing declaration (`const g = g`) would otherwise follow forever.
const MAX_ALIAS_DEPTH = 8;

/** `node` without the parentheses, `as`, `satisfies`, `!` and type assertions around it, which do not change the value. */
function unwrap(node: Node): Node {
  let inner = node;
  while (
    isParenthesizedExpression(inner) ||
    isAsExpression(inner) ||
    isSatisfiesExpression(inner) ||
    isNonNullExpression(inner) ||
    isTypeAssertion(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** The outermost of the parentheses, `as`, `satisfies`, `!` and type assertions wrapped around `node`, or `node`. */
function outermostWrapper(node: Node): Node {
  let outer = node;
  for (let parent = outer.parent; parent && unwrapsTo(parent, outer); parent = outer.parent) outer = parent;
  return outer;
}

function unwrapsTo(wrapper: Node, inner: Node): boolean {
  return (
    (isParenthesizedExpression(wrapper) ||
      isAsExpression(wrapper) ||
      isSatisfiesExpression(wrapper) ||
      isNonNullExpression(wrapper) ||
      isTypeAssertion(wrapper)) &&
    wrapper.expression === inner
  );
}

/**
 * Whether `node` evaluates to the global object: `globalThis`, `global`, `self` or `window` where no enclosing scope
 * declares the name, a member of a global object named after one of them, or a variable initialized with one.
 */
function isGlobalObject(node: Node, depth = 0): boolean {
  const inner = unwrap(node);
  if (isIdentifier(inner)) {
    if (!isValueReference(inner)) return false;
    if (GLOBAL_OBJECTS.has(inner.text) && declaringScope(inner) === undefined) return true;
    const declaration = declarationOf(inner);
    return (
      depth < MAX_ALIAS_DEPTH &&
      declaration !== undefined &&
      isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined &&
      isGlobalObject(declaration.initializer, depth + 1)
    );
  }
  const member = memberRead(inner);
  return member !== undefined && GLOBAL_OBJECTS.has(member.name) && depth < MAX_ALIAS_DEPTH && isGlobalObject(member.object, depth + 1);
}

/** The global `node` reads: a bare identifier no enclosing scope declares, or that global as a named member of the global object. */
function globalRead(node: Node): string | undefined {
  if (isIdentifier(node)) {
    if (!isValueReference(node)) return undefined;
    return declaringScope(node) === undefined ? node.text : undefined;
  }
  const member = memberRead(node);
  return member && isGlobalObject(member.object) ? member.name : undefined;
}

/** `object.name` or `object['name']`. */
export function memberRead(node: Node): { object: Node; name: string } | undefined {
  if (isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text };
  if (isElementAccessExpression(node)) {
    const name = literalText(node.argumentExpression);
    return name === undefined ? undefined : { object: node.expression, name };
  }
  return undefined;
}

export function propertyNameText(name: Node | undefined): string | undefined {
  if (!name) return undefined;
  if (isIdentifier(name)) return name.text;
  return literalText(isComputedPropertyName(name) ? name.expression : name);
}

/** Whether `node` takes `source` apart into bindings with an object pattern: `const { a } = source`, a parameter default, or an assignment. */
function destructures(node: Node, isSource: (initializer: Node) => boolean): boolean {
  if (isVariableDeclaration(node) || isParameterDeclaration(node) || isBindingElement(node)) {
    return node.name !== undefined && isObjectBindingPattern(node.name) && node.initializer !== undefined && isSource(node.initializer);
  }
  return (
    isBinaryExpression(node) &&
    node.operatorToken.kind === SyntaxKind.EqualsToken &&
    isObjectLiteralExpression(node.left) &&
    isSource(node.right)
  );
}

/**
 * Whether the global object read at `node` is used only by naming a member of it (`globalThis.setTimeout`,
 * `globalThis['structuredClone']`), or as the source of a destructuring, which 'globalThis destructuring' reports.
 */
function isNamedUse(node: Node): boolean {
  const outer = outermostWrapper(node);
  const parent = outer.parent;
  if (!parent) return false;
  if (isPropertyAccessExpression(parent) && parent.expression === outer) return true;
  if (isElementAccessExpression(parent) && parent.expression === outer) return literalText(parent.argumentExpression) !== undefined;
  return destructures(parent, (source) => source === outer);
}

/** Whether `node` is a variable whose initializer `matches`, which makes it an alias of what the initializer is. */
function isAliasOf(identifier: Node, matches: (initializer: Node, depth: number) => boolean, depth: number): boolean {
  if (!isIdentifier(identifier) || depth >= MAX_ALIAS_DEPTH) return false;
  const declaration = declarationOf(identifier);
  return (
    declaration !== undefined &&
    isVariableDeclaration(declaration) &&
    declaration.initializer !== undefined &&
    matches(declaration.initializer, depth + 1)
  );
}

/** Whether `node` is the global `process`, `process` as a named member of the global object, or a variable initialized with one. */
function isProcess(node: Node, depth = 0): boolean {
  const inner = unwrap(node);
  if (isIdentifier(inner)) {
    if (!isValueReference(inner)) return false;
    if (inner.text === 'process' && declaringScope(inner) === undefined) return true;
    return isAliasOf(inner, isProcess, depth);
  }
  const member = memberRead(inner);
  return member?.name === 'process' && isGlobalObject(member.object);
}

/** Whether `node` is `pi`, a member named `pi` (`ctx.pi`, `this.pi`), or a variable that holds one: the object pi.exec is matched on. */
function isPi(node: Node, depth = 0): boolean {
  const inner = unwrap(node);
  if (isIdentifier(inner)) {
    if (!isValueReference(inner)) return false;
    return inner.text === 'pi' || isAliasOf(inner, isPi, depth) || isDestructuredPi(inner);
  }
  return memberRead(inner)?.name === 'pi';
}

/** Whether `node` is a binding element that takes a member named `pi` (`const { pi: api } = ctx`). */
function takesPi(node: Node): boolean {
  return isBindingElement(node) && propertyNameText(node.propertyName ?? node.name) === 'pi';
}

/** Whether `identifier` reads a binding destructured from a member named `pi`. */
function isDestructuredPi(identifier: Identifier): boolean {
  const scope = declaringScope(identifier);
  // A variable, parameter, import or function declares the name directly; only a destructured binding leaves the scope as its declaration.
  if (scope === undefined || declarationOf(identifier) !== scope) return false;
  let found = false;
  const visit = (node: Node): void => {
    if (found) return;
    if (
      isBindingElement(node) &&
      node.name !== undefined &&
      isIdentifier(node.name) &&
      node.name.text === identifier.text &&
      declaringScope(node.name) === scope
    ) {
      found = takesPi(node);
      if (found) return;
    }
    node.forEachChild(visit);
  };
  scope.forEachChild(visit);
  return found;
}

/**
 * Whether the read of `process` or `pi` at `node` escapes the named-member rules: any use other than a named
 * member read, the source of an object destructuring, or, where `asArgument` allows it, an argument of a call.
 */
function escapes(node: Node, asArgument: boolean): boolean {
  const outer = outermostWrapper(node);
  const parent = outer.parent;
  if (!parent) return false;
  if (isPropertyAccessExpression(parent) && parent.expression === outer) return false;
  if (isElementAccessExpression(parent) && parent.expression === outer && literalText(parent.argumentExpression) !== undefined)
    return false;
  if (destructures(parent, (source) => source === outer)) return false;
  if (asArgument && isCallExpression(parent) && parent.arguments.some((argument) => argument === outer)) return false;
  return true;
}

/**
 * The property names, with the node naming each, that the destructuring `node` takes (see destructures). The name is
 * `undefined` for an element that names no member: a rest element, or a key that is not a literal.
 */
function destructuredNames(node: Node): { name: string | undefined; node: Node }[] {
  if (isVariableDeclaration(node) || isParameterDeclaration(node) || isBindingElement(node)) {
    const pattern = node.name;
    if (!pattern || !isObjectBindingPattern(pattern)) return [];
    return pattern.elements.map((element) => ({
      name: element.dotDotDotToken ? undefined : memberKeyText(element.propertyName ?? element.name),
      node: element,
    }));
  }
  if (isBinaryExpression(node) && isObjectLiteralExpression(node.left)) {
    return node.left.properties.map((property) => ({
      name: isSpreadAssignment(property) ? undefined : memberKeyText(property.name),
      node: property,
    }));
  }
  return [];
}

/** The member a destructuring key names: an identifier, a string or numeric literal, or a computed key holding one. */
function memberKeyText(name: Node | undefined): string | undefined {
  if (name === undefined) return undefined;
  const key = isComputedPropertyName(name) ? name.expression : name;
  if (isNumericLiteral(key)) return key.text;
  if (isIdentifier(key)) return key === name ? key.text : undefined;
  return literalText(key);
}

/**
 * The name of the innermost function around `node` that has one: its own, a method's or accessor's property name,
 * `constructor`, `default` for an unnamed default-exported function, or the variable, property or class field an
 * unnamed function initializes. Any other unnamed function (a callback) is passed over; `<module>` at the top level.
 */
function siteOf(node: Node): string {
  for (let scope: Node | undefined = node; scope; scope = scope.parent) {
    const name = functionName(scope);
    if (name !== undefined) return name;
  }
  return '<module>';
}

function functionName(node: Node): string | undefined {
  if (isFunctionDeclaration(node)) return node.name?.text ?? 'default';
  if (isConstructorDeclaration(node)) return 'constructor';
  if (isMethodDeclaration(node) || isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node)) return propertyNameText(node.name);
  if (isFunctionExpression(node) && node.name) return node.name.text;
  if (!isFunctionExpression(node) && !isArrowFunction(node)) return undefined;
  const outer = outermostWrapper(node);
  const holder = outer.parent;
  if (!holder) return undefined;
  if (isVariableDeclaration(holder) && holder.initializer === outer && isIdentifier(holder.name)) return holder.name.text;
  if ((isPropertyAssignment(holder) || isPropertyDeclaration(holder)) && holder.initializer === outer) return propertyNameText(holder.name);
  return undefined;
}

function childProcessImportProblems(node: Node): string[] {
  // A type cannot start a process.
  if (isImportTypeNode(node)) return [];
  if (!isImportDeclaration(node)) return ['is not a static import declaration, so the names it uses cannot be checked'];
  const clause = node.importClause;
  if (!clause || clause.phaseModifier === SyntaxKind.TypeKeyword) return [];
  const problems: string[] = [];
  if (clause.name) problems.push(`default import ${clause.name.text} exposes every function of the module`);
  const bindings = clause.namedBindings;
  if (bindings && isNamespaceImport(bindings)) problems.push(`namespace import ${bindings.name.text} exposes every function of the module`);
  if (bindings && isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (!element.isTypeOnly && imported !== 'spawn') problems.push(`imports ${imported}`);
    }
  }
  return problems;
}

/** The value bindings `node` imports by name from node:child_process. */
function childProcessBindings(node: Node): Node[] {
  if (!isImportDeclaration(node)) return [];
  const clause = node.importClause;
  if (!clause || clause.phaseModifier === SyntaxKind.TypeKeyword) return [];
  const bindings = clause.namedBindings;
  return bindings && isNamedImports(bindings) ? bindings.elements.filter((element) => !element.isTypeOnly) : [];
}

/** The local name `identifier` exports in `export { identifier }` or `export { identifier as other }`, without a module specifier. */
function isLocalExport(identifier: Node): boolean {
  const specifier = identifier.parent;
  if (!isExportSpecifier(specifier) || specifier.isTypeOnly || (specifier.propertyName ?? specifier.name) !== identifier) return false;
  const declaration = specifier.parent.parent;
  return isExportDeclaration(declaration) && !declaration.isTypeOnly && declaration.moduleSpecifier === undefined;
}

function findingsIn(file: string, sourceFile: SourceFile): Finding[] {
  const found: Finding[] = [];
  const report = (rule: Rule, node: Node, what: string) =>
    found.push({ rule, file, line: lineOf(sourceFile, node), site: siteOf(node), what });

  const childProcessImports = new Set<Node>();
  for (const { specifier, node } of moduleReferences(sourceFile)) {
    if (CHILD_PROCESS_SPECIFIERS.has(specifier)) {
      report('child_process module', node, specifier);
      for (const problem of childProcessImportProblems(node)) report('child_process import', node, problem);
      for (const binding of childProcessBindings(node)) childProcessImports.add(binding);
    }
    if (NETWORK_SPECIFIERS.has(specifier)) report('network module', node, specifier);
    if (VM_SPECIFIERS.has(specifier)) report('vm module', node, specifier);
    if (CONSOLE_SPECIFIERS.has(specifier)) report('console module', node, specifier);
    if (MODULE_LOADING_SPECIFIERS.has(specifier)) report('module loading', node, specifier);
  }

  const visit = (node: Node): void => {
    const read = globalRead(node);
    const parent = node.parent;
    if (read === 'console') report('console', node, 'console');
    if (read === 'fetch') report('global fetch', node, 'fetch');
    if (read === 'eval') report('eval', node, 'eval');
    if (read !== undefined && NETWORK_GLOBALS.has(read)) report('network global', node, read);
    // `x instanceof Function` only tests x; every other read yields a value that can be called to compile code.
    const isInstanceofTarget =
      parent !== undefined &&
      isBinaryExpression(parent) &&
      parent.operatorToken.kind === SyntaxKind.InstanceOfKeyword &&
      parent.right === node;
    if (read === 'Function' && !isInstanceofTarget) report('Function value', node, 'Function');
    if (destructures(node, (source) => isGlobalObject(source))) {
      report('globalThis destructuring', node, 'globalThis destructured into bindings');
    }
    if ((isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node)) && isGlobalObject(node)) {
      if (!isNamedUse(node)) report('global object', node, 'the global object as a value');
    }

    // A literal specifier is checked by name above; a require that is not called with one could load any module.
    const isLiteralRequire =
      parent !== undefined && isCallExpression(parent) && parent.expression === node && literalText(parent.arguments[0]) !== undefined;
    if (read === 'require' && !isLiteralRequire) report('module loading', node, 'require');
    if (read === 'module') report('module loading', node, 'module');
    if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword && literalText(node.arguments[0]) === undefined) {
      report('module loading', node, 'import() of a computed specifier');
    }

    if (isIdentifier(node) && (isValueReference(node) || isLocalExport(node))) {
      const declaration = childProcessImports.size > 0 ? declarationOf(node) : undefined;
      if (declaration !== undefined && isImportSpecifier(declaration) && childProcessImports.has(declaration)) {
        report('child_process use', node, node.text);
      }
    }

    const member = memberRead(node);
    if (member?.name === 'exec' && isPi(member.object)) report('pi.exec', node, 'pi.exec');
    if (destructures(node, (source) => isPi(source))) {
      for (const taken of destructuredNames(node)) {
        if (taken.name === 'exec') report('pi.exec', taken.node, 'exec destructured from pi');
        if (taken.name === undefined) report('pi object', taken.node, 'pi destructured by a rest element or a computed key');
      }
    }
    if (isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      if (isProcess(node) && escapes(node, false)) report('process object', node, 'process read other than by a named member');
      if (isPi(node) && escapes(node, true)) report('pi object', node, 'pi read other than by a named member');
    }
    if (takesPi(node)) {
      report('pi object', node, 'pi destructured from a member named pi');
    }

    if (member && isProcess(member.object)) {
      if (TERMINAL_STREAMS.has(member.name)) {
        // Asking whether stdout is a terminal writes nothing to it.
        const probesTty =
          member.name === 'stdout' && isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === 'isTTY';
        if (!probesTty) report(member.name === 'stdout' ? 'process.stdout' : 'process.stderr', node, `process.${member.name}`);
      }
      if (PROCESS_LOADERS.has(member.name)) report('module loading', node, `process.${member.name}`);
    }
    if (destructures(node, (source) => isProcess(source))) {
      for (const { name, node: element } of destructuredNames(node)) {
        if (name === 'stdout') report('process.stdout', element, 'stdout destructured from process');
        if (name === 'stderr') report('process.stderr', element, 'stderr destructured from process');
        if (name !== undefined && PROCESS_LOADERS.has(name)) report('module loading', element, `${name} destructured from process`);
        if (name === undefined) report('process object', element, 'process destructured by a rest element or a computed key');
      }
    }

    if (isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (!isSpreadAssignment(property) && propertyNameText(property.name) === 'shell')
          report('shell option', property, 'a shell property in an object literal');
      }
    }
    if (
      member?.name === 'shell' &&
      isBinaryExpression(parent) &&
      parent.left === node &&
      parent.operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      report('shell option', node, 'an assignment to a shell property');
    }

    node.forEachChild(visit);
  };
  visit(sourceFile);
  return found;
}

/** Every finding in `files` (name → TypeScript source). */
export function scanSources(files: Record<string, string>): Finding[] {
  return parseSources(files, findingsIn);
}

/**
 * The findings of `rules` that no exemption names by rule, file and site, and the exemptions of `rules` whose site
 * has a different number of findings than they allow, one problem per line.
 */
export function exemptionProblems(findings: readonly Finding[], rules: readonly Rule[], exemptions: readonly SiteExemption[]): string[] {
  const relevant = findings.filter((finding) => rules.includes(finding.rule));
  const applicable = exemptions.filter((entry) => rules.includes(entry.rule));
  const matches = (entry: SiteExemption, finding: Finding) =>
    entry.rule === finding.rule && entry.file === finding.file && entry.site === finding.site;
  const problems = relevant
    .filter((finding) => !applicable.some((entry) => matches(entry, finding)))
    .map((finding) => `${finding.file}:${finding.line}: ${finding.rule}: ${finding.what} (in ${finding.site})`);
  for (const entry of applicable) {
    const n = relevant.filter((finding) => matches(entry, finding)).length;
    if (n !== entry.count) problems.push(`${entry.file}: ${entry.rule} in ${entry.site}: ${n} sites, exemption allows ${entry.count}`);
  }
  return problems;
}
