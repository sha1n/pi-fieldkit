import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { Node, SourceFile } from 'typescript/unstable/ast';
import { SyntaxKind } from 'typescript/unstable/ast';
import {
  isBinaryExpression,
  isBindingElement,
  isComputedPropertyName,
  isElementAccessExpression,
  isIdentifier,
  isImportDeclaration,
  isImportTypeNode,
  isNamedImports,
  isNamespaceImport,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isSpreadAssignment,
  isVariableDeclaration,
} from 'typescript/unstable/ast/is';
import { isValueReference, lineOf, literalText, moduleReferences, parseSources, scopeDeclares, shippedSources } from './helpers/sources.ts';
import { registrationsAtStartup } from './helpers/extensions.ts';

/** Repository-relative module path → why the module needs the exemption. */
type Allowlist = Record<string, string>;
const DOCUMENTED = 'The rule is in docs/engineering-standards.md, section "Security rules".';

// A new entry needs a security review of how the module builds the command line; see docs/engineering-standards.md, section "Security rules".
const CHILD_PROCESS_MODULES: Allowlist = {
  'extensions/subagents/index.ts':
    'supplies node spawn as the default `spawn` dependency of the extension, which hands it to rpc-child.ts; starts nothing itself',
  'extensions/subagents/rpc-child.ts': 'starts the child pi process, with the injected `spawn` or node spawn when none is injected',
};
// A new entry needs a security review, and a reason pi's UI (`notify`, `setStatus`) cannot carry the text; see docs/engineering-standards.md, section "Security rules".
const STDERR_MODULES: Allowlist = {
  'extensions/subagents/warning.ts': 'the fallback that keeps a warning from being dropped when no session UI exists to show it',
};
// A new entry needs a security review of where the request goes and what credential it carries; see docs/engineering-standards.md, section "Security rules".
const GLOBAL_FETCH_MODULES: Allowlist = {
  'extensions/web-search/route.ts': 'acquires the global and injects it into the native provider search it routes to; sends nothing itself',
  'extensions/web-search/search.ts':
    'acquires the global as the default when no `fetch` is injected, and sends the OpenAI Responses request with it',
};

const CHILD_PROCESS_SPECIFIERS = new Set(['node:child_process', 'child_process']);
const NETWORK_MODULES = ['http', 'https', 'net', 'tls', 'dgram', 'http2'];
const NETWORK_SPECIFIERS = new Set(NETWORK_MODULES.flatMap((name) => [name, `node:${name}`]));
const VM_SPECIFIERS = new Set(['node:vm', 'vm']);
const CONSOLE_SPECIFIERS = new Set(['node:console', 'console']);
const NETWORK_GLOBALS = new Set(['WebSocket', 'EventSource']);
const TERMINAL_STREAMS = new Set(['stdout', 'stderr']);

type Rule =
  | 'child_process module'
  | 'child_process import'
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
  | 'vm module';

interface Finding {
  rule: Rule;
  file: string;
  line: number;
  what: string;
}

/** The global `node` reads: a bare identifier no enclosing scope declares, or that global as a member of `globalThis`. */
function globalRead(node: Node): string | undefined {
  if (isIdentifier(node)) {
    if (!isValueReference(node)) return undefined;
    for (let scope: Node | undefined = node.parent; scope; scope = scope.parent) {
      if (scopeDeclares(scope, node.text)) return undefined;
    }
    return node.text;
  }
  const member = memberRead(node);
  return member && globalRead(member.object) === 'globalThis' ? member.name : undefined;
}

/** `object.name` or `object['name']`. */
function memberRead(node: Node): { object: Node; name: string } | undefined {
  if (isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text };
  if (isElementAccessExpression(node)) {
    const name = literalText(node.argumentExpression);
    return name === undefined ? undefined : { object: node.expression, name };
  }
  return undefined;
}

function propertyNameText(name: Node | undefined): string | undefined {
  if (!name) return undefined;
  if (isIdentifier(name)) return name.text;
  return literalText(isComputedPropertyName(name) ? name.expression : name);
}

/** Whether `node` takes the global object apart into bindings, which would give its members names no rule follows. */
function destructuresGlobalThis(node: Node): boolean {
  if (isVariableDeclaration(node) || isParameterDeclaration(node) || isBindingElement(node)) {
    return (
      node.name !== undefined &&
      isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      globalRead(node.initializer) === 'globalThis'
    );
  }
  return (
    isBinaryExpression(node) &&
    node.operatorToken.kind === SyntaxKind.EqualsToken &&
    isObjectLiteralExpression(node.left) &&
    globalRead(node.right) === 'globalThis'
  );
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

function findingsIn(file: string, sourceFile: SourceFile): Finding[] {
  const found: Finding[] = [];
  const report = (rule: Rule, node: Node, what: string) => found.push({ rule, file, line: lineOf(sourceFile, node), what });

  for (const { specifier, node } of moduleReferences(sourceFile)) {
    if (CHILD_PROCESS_SPECIFIERS.has(specifier)) {
      report('child_process module', node, specifier);
      for (const problem of childProcessImportProblems(node)) report('child_process import', node, problem);
    }
    if (NETWORK_SPECIFIERS.has(specifier)) report('network module', node, specifier);
    if (VM_SPECIFIERS.has(specifier)) report('vm module', node, specifier);
    if (CONSOLE_SPECIFIERS.has(specifier)) report('console module', node, specifier);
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
    if (destructuresGlobalThis(node)) report('globalThis destructuring', node, 'globalThis destructured into bindings');

    const member = memberRead(node);
    if (member && TERMINAL_STREAMS.has(member.name) && globalRead(member.object) === 'process') {
      // Asking whether stdout is a terminal writes nothing to it.
      const probesTty =
        member.name === 'stdout' && isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === 'isTTY';
      if (!probesTty) report(member.name === 'stdout' ? 'process.stdout' : 'process.stderr', node, `process.${member.name}`);
    }
    if (
      isVariableDeclaration(node) &&
      isObjectBindingPattern(node.name) &&
      node.initializer &&
      globalRead(node.initializer) === 'process'
    ) {
      for (const element of node.name.elements) {
        const stream = propertyNameText(element.propertyName ?? element.name);
        if (stream === 'stdout') report('process.stdout', element, 'stdout destructured from process');
        if (stream === 'stderr') report('process.stderr', element, 'stderr destructured from process');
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

function scan(files: Record<string, string>): Finding[] {
  return parseSources(files, findingsIn);
}

const describeFinding = (finding: Finding) => `${finding.file}:${finding.line}: ${finding.what}`;

/** The findings of `rules` outside `allowed` files, one per line. */
function violations(findings: Finding[], rules: Rule[], allowed: Allowlist = {}): string[] {
  return findings.filter((finding) => rules.includes(finding.rule) && !Object.hasOwn(allowed, finding.file)).map(describeFinding);
}

function filesWith(findings: Finding[], rule: Rule): string[] {
  return [...new Set(findings.filter((finding) => finding.rule === rule).map((finding) => finding.file))].sort();
}

function assertNone(offenders: string[], rule: string, documented = DOCUMENTED): void {
  assert.deepEqual(offenders, [], `${rule}\n${documented}\nFound:\n${offenders.join('\n')}`);
}

/** An allowlist that names a module which no longer needs the exemption would let the access return unreviewed. */
function assertAllowlistIsExact(findings: Finding[], rule: Rule, allowed: Allowlist, listName: string): void {
  const stale = Object.keys(allowed).filter((file) => !filesWith(findings, rule).includes(file));
  assert.deepEqual(
    stale,
    [],
    `${listName} in test/security-policy.test.ts lists modules that no longer need the exemption; remove them. ${DOCUMENTED}`,
  );
}

describe('the security policy scanner', () => {
  /** The rules each named source breaks, with one parse for all of them. */
  function rulesByCase(sources: Record<string, string>): Record<string, Rule[]> {
    const names = Object.keys(sources);
    const files = Object.fromEntries(names.map((name, index) => [`case-${index}.ts`, sources[name]]));
    const found = scan(files);
    return Object.fromEntries(
      names.map((name, index) => [
        name,
        [...new Set(found.filter((finding) => finding.file === `case-${index}.ts`).map((finding) => finding.rule))].sort(),
      ]),
    );
  }

  it('recognizes process, terminal, network and code-execution access in every form', () => {
    const flagged: Record<string, [source: string, rules: Rule[]]> = {
      'exec import': ["import { exec } from 'node:child_process';\nexport { exec };\n", ['child_process import', 'child_process module']],
      'aliased execFile import': [
        "import { execFile as run } from 'child_process';\nexport { run };\n",
        ['child_process import', 'child_process module'],
      ],
      'namespace import': ["import * as cp from 'node:child_process';\nexport { cp };\n", ['child_process import', 'child_process module']],
      'default import': ["import cp from 'node:child_process';\nexport { cp };\n", ['child_process import', 'child_process module']],
      'dynamic import': ["export const cp = import('node:child_process');\n", ['child_process import', 'child_process module']],
      'spawn import': [
        "import { spawn, type ChildProcess } from 'node:child_process';\nexport { spawn, type ChildProcess };\n",
        ['child_process module'],
      ],
      'type import': ["import type { exec } from 'node:child_process';\nexport type E = typeof exec;\n", ['child_process module']],
      'shell option': ['declare const run: (o: object) => void;\nrun({ cwd: "/", shell: true });\n', ['shell option']],
      'quoted shell option': ["export const o = { 'shell': '/bin/sh' };\n", ['shell option']],
      'shorthand shell option': ['const shell = true;\nexport const o = { shell };\n', ['shell option']],
      'assigned shell option': ['declare const o: { shell?: boolean };\no.shell = true;\n', ['shell option']],
      'console call': ["console.log('x');\n", ['console']],
      'console alias': ['export const log = console;\n', ['console']],
      'globalThis console': ["globalThis.console.error('x');\n", ['console']],
      'console module import': ["import { log } from 'node:console';\nlog('x');\n", ['console module']],
      'default console module import': ["import console from 'node:console';\nconsole.log('x');\n", ['console module']],
      'unprefixed console module import': ["import { error } from 'console';\nerror('x');\n", ['console module']],
      'unprefixed default console module import': ["import out from 'console';\nout.log('x');\n", ['console module']],
      'console module require': [
        "declare const require: (id: string) => unknown;\nexport const c = require('node:console');\n",
        ['console module'],
      ],
      'stdout write': ["process.stdout.write('x');\n", ['process.stdout']],
      'stdout alias': ['export const out = process.stdout;\n', ['process.stdout']],
      'stdout element access': ["process['stdout'].write('x');\n", ['process.stdout']],
      'stdout destructured': ['const { stdout: out } = process;\nexport { out };\n', ['process.stdout']],
      'stderr write': ["process.stderr.write('x');\n", ['process.stderr']],
      'network import': ["import { request } from 'node:https';\nexport { request };\n", ['network module']],
      'unprefixed network import': ["import net from 'net';\nexport { net };\n", ['network module']],
      'network require': ["declare const require: (id: string) => unknown;\nexport const m = require('http2');\n", ['network module']],
      'fetch call': ["export const r = fetch('https://example.com');\n", ['global fetch']],
      'fetch as a value': ['export const o = { fetch };\nexport const f = fetch;\n', ['global fetch']],
      'globalThis fetch': ["export const r = globalThis.fetch('https://example.com');\n", ['global fetch']],
      'fetch outside the scope that shadows it': [
        'function a(fetch: () => void) { fetch(); }\nexport const r = [a, fetch];\n',
        ['global fetch'],
      ],
      'new WebSocket': ["export const s = new WebSocket('wss://example.com');\n", ['network global']],
      'WebSocket call': ["declare const open: (s: unknown) => void;\nopen(WebSocket('wss://example.com'));\n", ['network global']],
      'WebSocket alias': ["const Socket = WebSocket;\nexport const s = new Socket('wss://example.com');\n", ['network global']],
      'globalThis WebSocket': ["export const s = new globalThis.WebSocket('wss://example.com');\n", ['network global']],
      'globalThis element WebSocket': ["export const Socket = globalThis['WebSocket'];\n", ['network global']],
      'new EventSource': ["export const s = new EventSource('https://example.com');\n", ['network global']],
      'EventSource alias': ['export const o = { EventSource };\n', ['network global']],
      'globalThis EventSource': ["export const s = new globalThis['EventSource']('https://example.com');\n", ['network global']],
      'fetch destructured from globalThis': [
        "const { fetch } = globalThis;\nexport const r = fetch('https://example.com');\n",
        ['globalThis destructuring'],
      ],
      'fetch destructured from globalThis under another name': [
        "const { fetch: request } = globalThis;\nexport const r = request('https://example.com');\n",
        ['globalThis destructuring'],
      ],
      'console destructured from globalThis': ["const { console } = globalThis;\nconsole.log('x');\n", ['globalThis destructuring']],
      'process destructured from globalThis': [
        "const { process } = globalThis;\nprocess.stdout.write('x');\n",
        ['globalThis destructuring'],
      ],
      'stdout destructured from globalThis': [
        "const { process: { stdout } } = globalThis;\nstdout.write('x');\n",
        ['globalThis destructuring'],
      ],
      'eval destructured from globalThis': ["const { eval: run } = globalThis;\nrun('1');\n", ['globalThis destructuring']],
      'Function destructured from globalThis': [
        "const { Function: F } = globalThis;\nexport const f = new F('return 1');\n",
        ['globalThis destructuring'],
      ],
      'WebSocket destructured from globalThis': [
        "const { WebSocket, EventSource } = globalThis;\nexport const s = [new WebSocket('wss://example.com'), EventSource];\n",
        ['globalThis destructuring'],
      ],
      'the rest of globalThis': ['const { ...everything } = globalThis;\nexport { everything };\n', ['globalThis destructuring']],
      'globalThis as a parameter default': [
        "export const get = ({ fetch } = globalThis) => fetch('https://example.com');\n",
        ['globalThis destructuring'],
      ],
      'globalThis destructured by assignment': [
        'let request: unknown;\n({ fetch: request } = globalThis);\nexport { request };\n',
        ['globalThis destructuring'],
      ],
      eval: ["eval('1');\n", ['eval']],
      'indirect eval': ["(0, eval)('1');\n", ['eval']],
      'eval alias': ["const e = eval;\nexport const r = e('1');\n", ['eval']],
      'globalThis eval': ["export const r = globalThis['eval']('1');\n", ['eval']],
      'new Function': ["export const f = new Function('return 1');\n", ['Function value']],
      'Function call': ["export const f = Function('return 1');\n", ['Function value']],
      'globalThis Function': ["export const f = new globalThis.Function('return 1');\n", ['Function value']],
      'Function alias': ["const F = Function;\nexport const f = new F('return 1');\n", ['Function value']],
      'Function in an array': ["export const f = [Function][0]('return 1');\n", ['Function value']],
      'globalThis Function alias': ["const F = globalThis.Function;\nexport const f = F('return 1');\n", ['Function value']],
      'Function member': ["export const f = Function.prototype.constructor('return 1');\n", ['Function value']],
      'vm import': ["import { runInNewContext } from 'node:vm';\nexport { runInNewContext };\n", ['vm module']],
    };
    const sources = Object.fromEntries(Object.entries(flagged).map(([name, [source]]) => [name, source]));
    const expected = Object.fromEntries(Object.entries(flagged).map(([name, [, rules]]) => [name, rules]));
    assert.deepEqual(rulesByCase(sources), expected);
  });

  it('ignores comments, strings, types, members of other objects and names a local scope declares', () => {
    const allowed: Record<string, string> = {
      comments: "// console.log(eval('x')); fetch(url); process.stdout.write('x')\n/* import 'node:net'; { shell: true } */\nexport {};\n",
      strings: "export const s = \"console.log(fetch('x'))\";\nexport const t = `eval(process.stdout) from 'node:vm' { shell: true }`;\n",
      types: 'export type F = typeof fetch;\nexport interface O { shell?: boolean; fetch: F; console: Function }\n',
      'injected fetch':
        'export async function get(call: { fetch: () => Promise<void> }, options: { fetch?: () => void }) {\n  options.fetch?.();\n  return call.fetch();\n}\n',
      'fetch parameter':
        'export const get = (fetch: () => void) => fetch();\nexport function other({ fetch }: { fetch: () => void }) { return () => fetch(); }\n',
      'fetch property': 'declare const real: () => void;\nexport const o = { fetch: real };\n',
      'local names':
        'function run(console: { log(): void }, process: { stdout: string }) {\n  console.log();\n  return process.stdout;\n}\nexport { run };\n',
      'child streams':
        "declare const child: { stdout: { on(e: string): void }; stderr: unknown };\nchild.stdout.on('data');\nexport const e = child.stderr;\n",
      'tty probe': 'export const tty = process.stdout.isTTY === true;\n',
      'process members': 'export const env = process.env;\nexport const argv = process.argv;\n',
      'regexp exec': "export const m = /a/.exec('a');\n",
      'Function type test':
        "declare const x: unknown;\nexport const isFunction = x instanceof Function || x instanceof globalThis.Function || typeof x === 'function';\n",
      'Function type': 'export function both(f: Function, g: unknown): Function[] {\n  return [f, g as Function];\n}\n',
      'local Function': 'export const make = (Function: new (body: string) => unknown) => new Function("x");\n',
      'local WebSocket':
        "import { WebSocket } from './socket.ts';\nexport const s = new WebSocket('wss://example.com');\nexport const open = (EventSource: new (url: string) => unknown) => new EventSource('x');\n",
      'WebSocket type':
        'export type Socket = WebSocket | typeof EventSource;\nexport function close(socket: WebSocket, source: EventSource): void {\n  void socket;\n  void source;\n}\n',
      'WebSocket member of another object':
        "declare const ws: { WebSocket: new (url: string) => unknown };\nexport const s = new ws.WebSocket('wss://example.com');\n",
      'relative console module': "import { log } from './console.ts';\nlog('x');\n",
      'destructuring another object':
        'declare const deps: { fetch: () => void; console: object; process: object };\nconst { fetch, console: log, process } = deps;\nexport const r = [fetch(), log, process];\n',
      'globalThis as a whole':
        'const registry = globalThis as Record<symbol, unknown>;\nexport const timer = globalThis.setTimeout;\nexport { registry };\n',
    };
    assert.deepEqual(rulesByCase(allowed), Object.fromEntries(Object.keys(allowed).map((name) => [name, []])));
  });
});

describe('the registerTool call-site counter', () => {
  it('counts calls, optional and element-access calls, aliases and destructured members, per file', () => {
    const sites = registerToolSites({
      'calls.ts':
        "declare const pi: { registerTool(t: object): void };\npi.registerTool({});\nif (pi) pi?.registerTool({});\npi['registerTool']({});\n",
      'alias.ts': 'declare const pi: { registerTool(t: object): void };\nconst register = pi.registerTool.bind(pi);\nregister({});\n',
      'destructured.ts': 'declare const pi: { registerTool(t: object): void };\nconst { registerTool: register } = pi;\nregister({});\n',
      'none.ts':
        "// pi.registerTool({})\ndeclare const pi: { registerToolRenderer(r: object): void };\npi.registerToolRenderer({});\nexport const s = 'pi.registerTool({})';\nexport function registerTools(): void {}\n",
    });
    assert.deepEqual(sites, { 'calls.ts': 3, 'alias.ts': 1, 'destructured.ts': 1 });
  });
});

describe('extension and library code', () => {
  let findings: Finding[];

  before(async () => {
    findings = scan(await shippedSources());
  });

  it('starts child processes without a shell, with spawn, and only from the reviewed modules', () => {
    assertNone(
      violations(findings, ['child_process module'], CHILD_PROCESS_MODULES),
      'Only the modules in CHILD_PROCESS_MODULES (test/security-policy.test.ts) may import node:child_process; others start a process through pi.exec or an injected spawn.',
    );
    assertAllowlistIsExact(findings, 'child_process module', CHILD_PROCESS_MODULES, 'CHILD_PROCESS_MODULES');
    assertNone(
      violations(findings, ['child_process import']),
      'The only value imported from node:child_process is spawn, by name: exec, execSync, execFile*, spawnSync and fork are not used, because exec runs a shell and the others have not been reviewed.',
    );
    assertNone(
      violations(findings, ['shell option']),
      'No object has a shell property: a process is started from an argv array, never through a shell (this covers the options of spawn and of pi.exec).',
    );
  });

  it('writes to the terminal only through pi: no console, no process.stdout, and process.stderr only in the reviewed modules', () => {
    assertNone(
      violations(findings, ['console']),
      'Extension code does not use console: output reaches the terminal only through pi (ctx.ui.notify, ctx.ui.setStatus, tool results).',
    );
    assertNone(
      violations(findings, ['console module']),
      'Extension code does not import node:console: its functions write to the terminal exactly as the global console does.',
    );
    assertNone(
      violations(findings, ['process.stdout']),
      'Extension code does not reference process.stdout, other than reading process.stdout.isTTY: stdout belongs to pi (the TUI, and the protocol in RPC and JSON mode).',
    );
    assertNone(
      violations(findings, ['process.stderr'], STDERR_MODULES),
      'Only the modules in STDERR_MODULES (test/security-policy.test.ts) may reference process.stderr.',
    );
    assertAllowlistIsExact(findings, 'process.stderr', STDERR_MODULES, 'STDERR_MODULES');
  });

  it('acquires the global fetch only in the reviewed modules, and has no other way to the network', () => {
    assertNone(
      violations(findings, ['network module']),
      `Extension code does not import ${NETWORK_MODULES.map((name) => `node:${name}`).join(', ')}: requests go through fetch.`,
    );
    assertNone(
      violations(findings, ['global fetch'], GLOBAL_FETCH_MODULES),
      'The rule governs where the global fetch is acquired: only the modules in GLOBAL_FETCH_MODULES (test/security-policy.test.ts) may read it. A module that sends requests receives fetch as a dependency, so it is not in the list (extensions/web-search/http.ts sends with an injected fetch).',
    );
    assertNone(
      violations(findings, ['network global']),
      `Extension code does not read the global ${[...NETWORK_GLOBALS].join(' or ')}: requests go through fetch.`,
    );
    assertAllowlistIsExact(findings, 'global fetch', GLOBAL_FETCH_MODULES, 'GLOBAL_FETCH_MODULES');
  });

  it('runs no code built at run time: no eval, no Function as a value, no node:vm', () => {
    assertNone(
      violations(findings, ['eval', 'Function value', 'vm module']),
      'Code runs only from files in the package: no eval or node:vm, and the global Function is not read as a value (it may be a type, or the right side of instanceof).',
    );
  });

  it('reads guarded globals by name, never by destructuring globalThis', () => {
    assertNone(
      violations(findings, ['globalThis destructuring']),
      'Extension code does not destructure globalThis: a binding taken from it (fetch, console, process, eval, Function, WebSocket, EventSource) would be a local name that the rules above do not follow.',
    );
  });
});

interface RegisteredTool {
  name: string;
  annotations?: Record<string, unknown>;
  promptSnippet?: string;
}

// A new call site must be reached under one of the startup conditions registrationsAtStartup (test/helpers/extensions.ts) runs, so the annotation test sees its tool; add the condition to STARTUP_CONDITIONS if it is not.
// The count cannot see an existing site that registers a different tool under another condition: that tool needs its own annotation test (docs/engineering-standards.md, section "Tools").
const REGISTER_TOOL_SITES: Record<string, number> = {
  'extensions/subagents/index.ts': 3,
  'extensions/web-search/index.ts': 1,
};

/** How many times each file refers to a `registerTool` member: called, passed on, or destructured. */
function registerToolSites(files: Record<string, string>): Record<string, number> {
  const sites: Record<string, number> = {};
  parseSources(files, (file, sourceFile) => {
    const visit = (node: Node): void => {
      const destructured = isBindingElement(node) && propertyNameText(node.propertyName ?? node.name) === 'registerTool';
      if (memberRead(node)?.name === 'registerTool' || destructured) sites[file] = (sites[file] ?? 0) + 1;
      node.forEachChild(visit);
    };
    visit(sourceFile);
    return [];
  });
  return sites;
}

const KNOWN_TOOLS = ['Agent', 'SendMessage', 'TaskStop', 'WebSearch'];
const ANNOTATION_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
describe('every tool an extension registers', () => {
  let tools: Map<string, RegisteredTool>;

  before(async ({ signal }) => {
    tools = (await registrationsAtStartup<{ tool: RegisteredTool }>(undefined, undefined, { signal })).tools;
  });

  it('is seen by this test, which loads every extension entry point', () => {
    const missing = KNOWN_TOOLS.filter((name) => !tools.has(name));
    assert.deepEqual(
      missing,
      [],
      `the test no longer sees these tools registered, so it cannot check their annotations (saw: ${[...tools.keys()].join(', ')})`,
    );
  });

  it('is registered at a call site this test is known to reach', async () => {
    const extensions = Object.fromEntries(Object.entries(await shippedSources()).filter(([file]) => file.startsWith('extensions/')));
    assert.deepEqual(
      registerToolSites(extensions),
      REGISTER_TOOL_SITES,
      'The registerTool call sites under extensions/ differ from REGISTER_TOOL_SITES (test/security-policy.test.ts). ' +
        'The annotation test runs one startup (print mode, untrusted project, no model) and checks only the tools registered during it. ' +
        'Before updating the expectation, confirm that startup reaches the new call site, and extend it (registrationsAtStartup in test/helpers/extensions.ts) if it does not.',
    );
  });

  it('declares annotations that say at least whether it is read-only, with boolean hints', () => {
    const offenders: string[] = [];
    for (const { name, annotations } of tools.values()) {
      if (annotations === null || typeof annotations !== 'object') {
        offenders.push(`${name}: no annotations`);
        continue;
      }
      if (typeof annotations.readOnlyHint !== 'boolean') offenders.push(`${name}: annotations.readOnlyHint is not a boolean`);
      for (const hint of ANNOTATION_HINTS) {
        if (hint in annotations && typeof annotations[hint] !== 'boolean') offenders.push(`${name}: annotations.${hint} is not a boolean`);
      }
    }
    assertNone(
      offenders,
      'Every tool declares annotations with a boolean readOnlyHint; without them a client assumes the MCP defaults (not read-only, possibly destructive).',
      'The rule is in docs/engineering-standards.md, section "Tools".',
    );
  });

  // Pi renders a snippet as `- <name>: <snippet>` in the system prompt's <tools> section.
  it('has a prompt snippet that does not repeat its own name as a prefix', () => {
    const offenders = [...tools.values()]
      .filter(({ name, promptSnippet }) => promptSnippet?.trimStart().startsWith(`${name}:`))
      .map(({ name, promptSnippet }) => `${name}: ${JSON.stringify(promptSnippet)}`);
    assert.deepEqual(offenders, [], 'pi prefixes each snippet with the tool name, so a snippet that starts with it renders the name twice');
  });
});
