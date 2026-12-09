import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import {
  exemptionProblems,
  type Finding,
  RULES,
  type Rule,
  SITE_EXEMPTIONS,
  type SiteExemption,
  scanSources,
} from './helpers/security-policy.ts';
import { shippedSources } from './helpers/sources.ts';

/** The rules each named source breaks, with one parse for all of them. */
function rulesByCase(sources: Record<string, string>): Record<string, Rule[]> {
  const names = Object.keys(sources);
  const files = Object.fromEntries(names.map((name, index) => [`case-${index}.ts`, sources[name]]));
  const found = scanSources(files);
  return Object.fromEntries(
    names.map((name, index) => [
      name,
      [...new Set(found.filter((finding) => finding.file === `case-${index}.ts`).map((finding) => finding.rule))].sort(),
    ]),
  );
}

function assertCases(cases: Record<string, [source: string, rules: Rule[]]>): void {
  const sources = Object.fromEntries(Object.entries(cases).map(([name, [source]]) => [name, source]));
  const expected = Object.fromEntries(Object.entries(cases).map(([name, [, rules]]) => [name, [...rules].sort()]));
  assert.deepEqual(rulesByCase(sources), expected);
}

const sitesOf = (findings: Finding[], rule: Rule) =>
  findings.filter((finding) => finding.rule === rule).map(({ file, line, site }) => `${file}:${line} ${site}`);

const exemption = (rule: Rule, file: string, site: string, count: number): SiteExemption => ({
  rule,
  file,
  site,
  count,
  reason: 'reviewed in this test',
});

const sorted = (items: string[]) => [...items].sort();

describe('the security policy checker: call sites', () => {
  // A function expression or arrow without its own name takes the name of the variable, property or class field it initializes; any other one (a callback) is not a site.
  it('names the site of a finding after the function that contains it, or <module> at the top level', () => {
    const findings = scanSources({
      'sites.ts': [
        "export function named() { return fetch('a'); }",
        "export const arrow = () => fetch('b');",
        'export class C {',
        "  constructor() { void fetch('c'); }",
        "  method() { return fetch('d'); }",
        "  get prop() { return fetch('e'); }",
        "  field = () => fetch('f');",
        '}',
        "export const o = { key: () => fetch('g'), other() { return fetch('h'); } };",
        "export const top = fetch('i');",
        "export function outer() { return ['j'].map((u) => fetch(u)); }",
        "export const expression = function inner() { return fetch('k'); };",
        "export default function () { return fetch('l'); }",
        '',
      ].join('\n'),
    });
    assert.deepEqual(sitesOf(findings, 'global fetch'), [
      'sites.ts:1 named',
      'sites.ts:2 arrow',
      'sites.ts:4 constructor',
      'sites.ts:5 method',
      'sites.ts:6 prop',
      'sites.ts:7 field',
      'sites.ts:9 key',
      'sites.ts:9 other',
      'sites.ts:10 <module>',
      'sites.ts:11 outer',
      'sites.ts:12 inner',
      'sites.ts:13 default',
    ]);
  });

  it('names a top-level statement outside any declaration <module>', () => {
    const findings = scanSources({ 'top.ts': "void fetch('a');\n" });
    assert.deepEqual(sitesOf(findings, 'global fetch'), ['top.ts:1 <module>']);
  });

  it('reports each use of a binding imported from node:child_process at its own site', () => {
    const findings = scanSources({
      'spawn.ts': [
        "import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';",
        "export function first(): ChildProcess { return nodeSpawn('a', []); }",
        "export function second() { return nodeSpawn('b', []); }",
        'export const passed = { spawn: nodeSpawn };',
        '',
      ].join('\n'),
      'reexport.ts': "import { spawn } from 'child_process';\nexport { spawn };\n",
    });
    assert.deepEqual(sitesOf(findings, 'child_process use'), [
      'spawn.ts:2 first',
      'spawn.ts:3 second',
      'spawn.ts:4 <module>',
      'reexport.ts:2 <module>',
    ]);
  });

  it('enumerates every pi.exec site, in every form, and not the exec of a regular expression', () => {
    const findings = scanSources({
      'exec.ts': [
        'declare const pi: { exec(c: string, a: string[]): Promise<unknown> };',
        "export function call() { return pi.exec('git', []); }",
        'export function bound() { return pi.exec.bind(pi); }',
        "export function element() { return pi['exec']; }",
        "export function optional() { return pi?.exec('gh', []); }",
        'export function destructured() { const { exec } = pi; return exec; }',
        'export function renamed() { const { exec: run } = pi; return run; }',
        "export function member(ctx: { pi: typeof pi }) { return ctx.pi.exec('git', []); }",
        'export function chained() {',
        '  return pi',
        "    .exec('git', []);",
        '}',
        "export function regex() { const R = /a/; return [/b/.exec('b'), R.exec('a')]; }",
        "export function injected(exec: (c: string) => void) { exec('git'); }",
        '',
      ].join('\n'),
    });
    assert.deepEqual(sitesOf(findings, 'pi.exec'), [
      'exec.ts:2 call',
      'exec.ts:3 bound',
      'exec.ts:4 element',
      'exec.ts:5 optional',
      'exec.ts:6 destructured',
      'exec.ts:7 renamed',
      'exec.ts:8 member',
      'exec.ts:10 chained',
    ]);
  });
});

describe('the security policy checker: site-scoped exemptions', () => {
  const fetchIn = (body: string) => scanSources({ 'a.ts': body });

  it('reports a site the exemption does not name, in a file another site of which is exempt', () => {
    const findings = fetchIn('export function acquire() { return fetch; }\nexport function other() { return fetch; }\n');
    assert.deepEqual(exemptionProblems(findings, ['global fetch'], [exemption('global fetch', 'a.ts', 'acquire', 1)]), [
      'a.ts:2: global fetch: fetch (in other)',
    ]);
  });

  it('reports an exempt site with more uses than the exemption counts', () => {
    const findings = fetchIn('export function acquire() { return [fetch, fetch]; }\n');
    assert.deepEqual(exemptionProblems(findings, ['global fetch'], [exemption('global fetch', 'a.ts', 'acquire', 1)]), [
      'a.ts: global fetch in acquire: 2 sites, exemption allows 1',
    ]);
  });

  it('reports an exemption whose site no longer has the use', () => {
    const findings = fetchIn('export function acquire() { return 1; }\n');
    assert.deepEqual(exemptionProblems(findings, ['global fetch'], [exemption('global fetch', 'a.ts', 'acquire', 1)]), [
      'a.ts: global fetch in acquire: 0 sites, exemption allows 1',
    ]);
  });

  it('accepts exactly the counted uses at the named site', () => {
    const findings = fetchIn('export function acquire() { return [fetch, fetch]; }\n');
    assert.deepEqual(exemptionProblems(findings, ['global fetch'], [exemption('global fetch', 'a.ts', 'acquire', 2)]), []);
  });

  it('scopes an exemption to its file and its rule', () => {
    const findings = scanSources({
      'a.ts': 'export function acquire() { return fetch; }\n',
      'b.ts': 'export function acquire() { return fetch; }\n',
    });
    assert.deepEqual(
      sorted(
        exemptionProblems(
          findings,
          ['global fetch', 'process.stderr'],
          [exemption('global fetch', 'a.ts', 'acquire', 1), exemption('process.stderr', 'b.ts', 'acquire', 1)],
        ),
      ),
      sorted(['b.ts:1: global fetch: fetch (in acquire)', 'b.ts: process.stderr in acquire: 0 sites, exemption allows 1']),
    );
  });

  it('reports a second process started through an exempt child_process import', () => {
    const findings = scanSources({
      'spawn.ts': [
        "import { spawn } from 'node:child_process';",
        "export function start() { return spawn('a', []); }",
        "export function another() { return spawn('b', []); }",
        '',
      ].join('\n'),
    });
    assert.deepEqual(
      exemptionProblems(
        findings,
        ['child_process module', 'child_process use'],
        [exemption('child_process module', 'spawn.ts', '<module>', 1), exemption('child_process use', 'spawn.ts', 'start', 1)],
      ),
      ['spawn.ts:3: child_process use: spawn (in another)'],
    );
  });

  it('reports a pi.exec site the exemptions do not name', () => {
    const findings = scanSources({
      'exec.ts': [
        'declare const pi: { exec(c: string, a: string[]): Promise<unknown> };',
        "export function reviewed() { return pi.exec('git', []); }",
        "export function added() { return pi.exec('sh', []); }",
        '',
      ].join('\n'),
    });
    const problems = exemptionProblems(findings, ['pi.exec'], [exemption('pi.exec', 'exec.ts', 'reviewed', 1)]);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.ok(problems[0].startsWith('exec.ts:3: pi.exec: '), problems[0]);
    assert.ok(problems[0].endsWith(' (in added)'), problems[0]);
  });
});

describe('the security policy checker: the global object', () => {
  it('reports the global object bound to a name, passed on, spread, or indexed by a computed key', () => {
    assertCases({
      alias: ['const g = globalThis;\nexport const t = g.setTimeout;\n', ['global object']],
      'alias under a type assertion': ['const g = globalThis as Record<symbol, unknown>;\nexport { g };\n', ['global object']],
      'alias assigned later': ['let g: unknown;\ng = globalThis;\nexport { g };\n', ['global object']],
      'alias of global': ['const g = global;\nexport { g };\n', ['global object']],
      'alias of self': ['const g = self;\nexport { g };\n', ['global object']],
      'alias of window': ['const g = window;\nexport { g };\n', ['global object']],
      'alias of a nested global object': ['const g = globalThis.self;\nexport { g };\n', ['global object']],
      returned: ['export const get = () => globalThis;\n', ['global object']],
      'as an argument': ["export const r = Reflect.get(globalThis, 'fetch');\n", ['global object']],
      spread: ['export const copy = { ...globalThis };\n', ['global object']],
      'concatenated key': ["export const r = globalThis['fe' + 'tch']('https://example.com');\n", ['global object']],
      'variable key': ["const name = 'fetch';\nexport const r = globalThis[name];\n", ['global object']],
      'computed key on global': ["const name = 'eval';\nexport const r = global[name];\n", ['global object']],
    });
  });

  it('follows an alias of the global object to the guarded globals read through it', () => {
    assertCases({
      'fetch through an alias': [
        "const g = globalThis;\nexport const r = g.fetch('https://example.com');\n",
        ['global fetch', 'global object'],
      ],
      'eval through an asserted alias': ["const g = (globalThis as any)!;\nexport const r = g['eval']('1');\n", ['eval', 'global object']],
      'Function through an alias': [
        "const g = globalThis;\nexport const f = new g.Function('return 1');\n",
        ['Function value', 'global object'],
      ],
      'stdout through an alias': ["const g = globalThis;\ng.process.stdout.write('x');\n", ['global object', 'process.stdout']],
      'console through an alias of self': ["const g = self;\ng.console.log('x');\n", ['console', 'global object']],
      'WebSocket through an alias': [
        "const g = globalThis;\nexport const s = new g.WebSocket('wss://example.com');\n",
        ['global object', 'network global'],
      ],
      'an alias destructured': [
        "const g = globalThis;\nconst { fetch: request } = g;\nexport const r = request('https://example.com');\n",
        ['global object', 'globalThis destructuring'],
      ],
      'computed key through an alias': ["const g = globalThis;\nconst name = 'eval';\nexport const r = g[name];\n", ['global object']],
    });
  });

  it('treats global, self and window as the global object', () => {
    assertCases({
      'global fetch': ["export const r = global.fetch('https://example.com');\n", ['global fetch']],
      'self fetch': ["export const r = self.fetch('https://example.com');\n", ['global fetch']],
      'window eval': ["export const r = window.eval('1');\n", ['eval']],
      'nested global object': ["export const r = globalThis.self.fetch('https://example.com');\n", ['global fetch']],
      'global console': ["global.console.log('x');\n", ['console']],
      'self Function': ["export const f = new self.Function('return 1');\n", ['Function value']],
      'window element WebSocket': ["export const S = window['WebSocket'];\n", ['network global']],
      'global stderr': ["global.process.stderr.write('x');\n", ['process.stderr']],
      'self destructured': ["const { fetch } = self;\nexport const r = fetch('https://example.com');\n", ['globalThis destructuring']],
      'window destructured': ["const { eval: run } = window;\nrun('1');\n", ['globalThis destructuring']],
    });
  });

  it('allows named members of the global object, local names and types', () => {
    assertCases({
      'named members': ["export const t = globalThis.setTimeout;\nexport const c = globalThis['structuredClone'];\n", []],
      'local names': [
        'export function f(window: number, self: { fetch(): void }) {\n  self.fetch();\n  return window;\n}\nconst global = { fetch() {} };\nglobal.fetch();\n',
        [],
      ],
      type: ['export type G = typeof globalThis;\n', []],
    });
  });
});

describe('the security policy checker: module loading', () => {
  it('reports module loading by a computed specifier and the module-loading APIs', () => {
    assertCases({
      'import of a variable': ['declare const name: string;\nexport const m = import(name);\n', ['module loading']],
      'import of a concatenation': ["export const m = import('node:' + 'child_process');\n", ['module loading']],
      'require of a variable': ['declare const name: string;\nexport const m = require(name);\n', ['module loading']],
      'require as a value': ["const load = require;\nexport const m = load('node:child_process');\n", ['module loading']],
      'require member': ["export const m = require.call(undefined, 'node:child_process');\n", ['module loading']],
      'createRequire import': [
        "import { createRequire } from 'node:module';\nexport const r = createRequire(import.meta.url);\n",
        ['module loading'],
      ],
      'module namespace import': ["import * as Module from 'module';\nexport const load = Module.prototype.require;\n", ['module loading']],
      'module default import': ["import Module from 'node:module';\nexport const load = Module._load;\n", ['module loading']],
      'module re-export': ["export { createRequire } from 'node:module';\n", ['module loading']],
      'module dynamic import': ["export const m = import('node:module');\n", ['module loading']],
      'module require': ["export const m = require('module');\n", ['module loading']],
      'the CommonJS module object': ['export const r = module.createRequire(import.meta.url);\n', ['module loading']],
      'process.binding': ["export const b = process.binding('spawn_sync');\n", ['module loading']],
      'process._linkedBinding': ["export const b = process._linkedBinding('x');\n", ['module loading']],
      'process.dlopen': ["process.dlopen({ exports: {} }, 'addon.node');\n", ['module loading']],
      'process.getBuiltinModule': ["export const cp = process.getBuiltinModule('node:child_process');\n", ['module loading']],
      'process element getBuiltinModule': ["export const cp = process['getBuiltinModule']('child_process');\n", ['module loading']],
      'getBuiltinModule destructured': [
        "const { getBuiltinModule } = process;\nexport const cp = getBuiltinModule('child_process');\n",
        ['module loading'],
      ],
      'getBuiltinModule through globalThis': [
        "export const cp = globalThis.process.getBuiltinModule('child_process');\n",
        ['module loading'],
      ],
      'process.mainModule': ["export const cp = process.mainModule?.require('child_process');\n", ['module loading']],
      'worker_threads import': [
        "import { Worker } from 'node:worker_threads';\nexport const w = new Worker('1', { eval: true });\n",
        ['module loading'],
      ],
    });
  });

  it('allows a literal relative or package import and members of other objects', () => {
    assertCases({
      'literal dynamic import': [
        "export const m = import('./local.ts');\nexport const p = import('@earendil-works/pi-coding-agent');\n",
        [],
      ],
      'other objects': [
        'declare const deps: { binding(): void; getBuiltinModule(): void };\ndeps.binding();\ndeps.getBuiltinModule();\nconst module = { a: 1 };\nexport const a = module.a;\n',
        [],
      ],
      'process members': ['export const env = process.env;\nexport const url = import.meta.url;\n', []],
    });
  });
});

// `process` and `pi` are held to the rule of the global object: a binding to a name, or a computed key, is a finding of its own ('process object', 'pi object'), and the guarded members read through an alias are still found.
describe('the security policy checker: process reached other than by name', () => {
  it('reports process loaders taken by a parameter default, a destructuring assignment, an alias or a computed key', () => {
    assertCases({
      'getBuiltinModule from a parameter default': [
        "export function f({ getBuiltinModule: g } = process) {\n  return g('node:child_process');\n}\n",
        ['module loading'],
      ],
      'getBuiltinModule by destructuring assignment': [
        "let g: any;\n({ getBuiltinModule: g } = process);\nexport const cp = g('node:child_process');\n",
        ['module loading'],
      ],
      'getBuiltinModule through an alias': [
        "const p = process;\nexport const cp = p.getBuiltinModule('node:child_process');\n",
        ['module loading', 'process object'],
      ],
      'getBuiltinModule by a computed key': [
        "const k = 'getBuiltin' + 'Module';\nexport const cp = (process as any)[k]('node:child_process');\n",
        ['process object'],
      ],
      'binding from a parameter default': [
        "export function f({ binding: b } = process) {\n  return b('spawn_sync');\n}\n",
        ['module loading'],
      ],
      'binding by destructuring assignment': [
        "let b: any;\n({ binding: b } = process);\nexport const s = b('spawn_sync');\n",
        ['module loading'],
      ],
      'binding through an asserted alias': [
        "const p = (process as any)!;\nexport const s = p.binding('spawn_sync');\n",
        ['module loading', 'process object'],
      ],
      'binding by a computed key': ["declare const k: string;\nexport const s = process[k]('spawn_sync');\n", ['process object']],
      'dlopen from a parameter default': [
        "export function f({ dlopen } = process) {\n  dlopen({ exports: {} }, 'addon.node');\n}\n",
        ['module loading'],
      ],
      'dlopen by destructuring assignment': [
        "let d: any;\n({ dlopen: d } = process);\nd({ exports: {} }, 'addon.node');\n",
        ['module loading'],
      ],
      'dlopen through an alias': [
        "const p = process;\np['dlopen']({ exports: {} }, 'addon.node');\n",
        ['module loading', 'process object'],
      ],
      'loader destructured from an alias': [
        "const p = process;\nconst { getBuiltinModule: g } = p;\nexport const cp = g('child_process');\n",
        ['module loading', 'process object'],
      ],
    });
  });

  it('reports stdout and stderr taken by a parameter default, a destructuring assignment or an alias', () => {
    assertCases({
      'stdout from a parameter default': ["export function w({ stdout } = process) {\n  stdout.write('x');\n}\n", ['process.stdout']],
      'stderr by destructuring assignment': ["let e: any;\n({ stderr: e } = process);\ne.write('x');\n", ['process.stderr']],
      'stdout through an alias': ["const p = process;\np.stdout.write('x');\n", ['process object', 'process.stdout']],
      'stderr through an alias': ["const p = process;\np['stderr'].write('x');\n", ['process object', 'process.stderr']],
    });
  });

  it('reports process bound to a name', () => {
    assertCases({
      alias: ['const p = process;\nexport { p };\n', ['process object']],
      'alias under a type annotation': ['const p: object = process;\nexport { p };\n', ['process object']],
      'alias of globalThis.process': ['const p = globalThis.process;\nexport { p };\n', ['process object']],
      'alias assigned later': ['let p: unknown;\np = process;\nexport { p };\n', ['process object']],
      'alias as a parameter default': ['export function f(p = process) {\n  return p;\n}\n', ['process object']],
    });
  });

  it('allows named members of process and its computed environment lookups', () => {
    assertCases({
      members: [
        "declare const name: string;\nexport const v = process.env[name];\nexport const a = process.argv.slice(2);\nprocess.on('exit', () => {});\nexport const tty = process.stdout.isTTY;\nexport const pid = process.pid;\n",
        [],
      ],
      'local process': [
        'export function f(process: { getBuiltinModule(): void }) {\n  const p = process;\n  return p.getBuiltinModule();\n}\n',
        [],
      ],
    });
  });
});

describe('the security policy checker: pi reached other than by name', () => {
  it('reports pi bound to a name or indexed by a computed key, and follows the alias to its exec', () => {
    assertCases({
      'computed key': ["declare const pi: any;\ndeclare const k: string;\nexport const r = pi[k]('git', []);\n", ['pi object']],
      alias: ["declare const pi: any;\nconst p = pi;\nexport const r = p.exec('git', []);\n", ['pi object', 'pi.exec']],
      'alias under a type annotation': ['declare const pi: any;\nconst api: object = pi;\nexport { api };\n', ['pi object']],
      'alias assigned later': ['declare const pi: any;\nlet p: unknown;\np = pi;\nexport { p };\n', ['pi object']],
      'alias as a parameter default': ['declare const pi: any;\nexport function f(p = pi) {\n  return p;\n}\n', ['pi object']],
      'alias of ctx.pi': ["declare const ctx: any;\nconst p = ctx.pi;\nexport const r = p.exec('git', []);\n", ['pi object', 'pi.exec']],
      'exec destructured from an alias': [
        'declare const pi: any;\nconst p = pi;\nconst { exec } = p;\nexport { exec };\n',
        ['pi object', 'pi.exec'],
      ],
    });
  });

  it('reports exec taken by a destructuring assignment or a parameter default', () => {
    assertCases({
      'destructuring assignment': ['declare const pi: any;\nlet exec: any;\n({ exec } = pi);\nexport { exec };\n', ['pi.exec']],
      'renamed by destructuring assignment': [
        'declare const pi: any;\nlet run: any;\n({ exec: run } = pi);\nexport { run };\n',
        ['pi.exec'],
      ],
      'parameter default': ["declare const pi: any;\nexport function f({ exec } = pi) {\n  return exec('git', []);\n}\n", ['pi.exec']],
    });
  });

  it('allows named members of pi and pi passed as an argument', () => {
    assertCases({
      members: [
        "declare const pi: any;\ndeclare const register: (api: unknown) => void;\npi.on('session_start', () => {});\npi.registerTool({});\nregister(pi);\n",
        [],
      ],
    });
  });

  it('exempts a reviewed pi binding by its site', () => {
    const findings = scanSources({
      'usage.ts':
        'declare const pi: any;\nexport function record() {\n  const api: any = pi;\n  return api.on;\n}\nexport function other() {\n  const api: any = pi;\n  return api.on;\n}\n',
    });
    assert.deepEqual(exemptionProblems(findings, ['pi object'], [exemption('pi object', 'usage.ts', 'record', 1)]).length, 1);
    assert.ok(
      exemptionProblems(findings, ['pi object'], [exemption('pi object', 'usage.ts', 'record', 1)])[0].startsWith(
        'usage.ts:7: pi object: ',
      ),
    );
  });
});

// One invariant, as for the global object: every read of `process` or `pi` is a finding except a named member read and the source of an object destructuring (followed to the stream, loader and exec rules); `pi`, not `process`, may also be a call argument.
describe('the security policy checker: process and pi only by named member', () => {
  const escapes: Record<string, [source: string, rules: Rule[]]> = {
    'process in ||': ['export const p = process || 0;\n', ['process object']],
    'process in ??': ['export const p = process ?? 0;\n', ['process object']],
    'process in a conditional': ['declare const c: boolean;\nexport const p = c ? process : 0;\n', ['process object']],
    'process after a comma': ['export const p = (0, process);\n', ['process object']],
    'process in a class field': ['export class A {\n  s = process;\n}\n', ['process object']],
    'process as a shorthand property': ['export const box = { process };\n', ['process object']],
    'process as a property value': ['export const box = { p: process };\n', ['process object']],
    'process in an array': ['export const list = [process];\n', ['process object']],
    'process through array destructuring': ['const [p] = [process];\nexport { p };\n', ['process object']],
    'process spread': ['export const copy = { ...process };\n', ['process object']],
    'process returned by an arrow': ['export const get = () => process;\n', ['process object']],
    'process returned': ['export function get() {\n  return process;\n}\n', ['process object']],
    'process in a nested destructuring source': [
      'const { a: { getBuiltinModule: g } } = { a: process };\nexport { g };\n',
      ['process object'],
    ],
    'stdout of a class field': ["export class A {\n  s = process;\n}\nnew A().s.stdout.write('x');\n", ['process object']],
    'stderr of a parameter default object': ['export function f(o = { p: process }) {\n  return o.p.stderr;\n}\n', ['process object']],
    'process as a call argument': ['declare const use: (p: unknown) => void;\nuse(process);\n', ['process object']],
    'globalThis.process in ||': ['export const p = globalThis.process || 0;\n', ['process object']],
    'pi in ||': ['declare const pi: any;\nexport const api = pi || null;\n', ['pi object']],
    'pi in an array': ['declare const pi: any;\nexport const list = [pi];\n', ['pi object']],
    'pi returned by an arrow': ['declare const pi: any;\nexport const get = () => pi;\n', ['pi object']],
    'pi destructured from ctx under another name': [
      "declare const ctx: any;\nconst { pi: api } = ctx;\napi.exec('git', []);\n",
      ['pi object', 'pi.exec'],
    ],
    'pi destructured from ctx': ["declare const ctx: any;\nconst { pi } = ctx;\npi.exec('git', []);\n", ['pi object', 'pi.exec']],
  };

  for (const [name, [source, rules]] of Object.entries(escapes)) {
    it(`reports ${name}`, () => {
      const found = rulesByCase({ [name]: source })[name];
      const missing = rules.filter((rule) => !found.includes(rule));
      assert.deepEqual(missing, [], `found: ${found.join(', ')}`);
    });
  }

  it('allows named members of process and pi, pi as a call argument, and keeps the stream rule for a destructured stream', () => {
    assertCases({
      'process members': ['export const x = process.env.X;\nexport const os = process.platform;\nprocess.exitCode = 1;\n', []],
      'pi members and argument': [
        'declare const pi: any;\ndeclare const ctx: any;\ndeclare const someFn: (api: unknown) => void;\npi.registerTool({});\nsomeFn(pi);\nsomeFn(ctx.pi);\n',
        [],
      ],
      'stdout destructured': ["const { stdout } = process;\nstdout.write('x');\n", ['process.stdout']],
    });
  });
});

// A destructuring of process or pi is followed only through elements it names; a rest element copies the object under a new name, and a non-literal key names no member, so both are findings of the object itself.
describe('the security policy checker: rest and computed-key destructuring of process and pi', () => {
  const escapes: Record<string, [source: string, rule: Rule]> = {
    'rest of process in a declaration': ["const { ...rest } = process;\nrest.getBuiltinModule('node:child_process');\n", 'process object'],
    'rest of process by assignment': ['let rest: any;\n({ ...rest } = process);\nexport { rest };\n', 'process object'],
    'rest of process in a parameter default': ['export function f({ ...rest } = process) {\n  return rest;\n}\n', 'process object'],
    'rest of process in a nested pattern': [
      'declare const o: any;\nconst { a: { ...rest } = process } = o;\nexport { rest };\n',
      'process object',
    ],
    'rest of process reaching stderr': ["const { ...o } = process;\no.stderr.write('x');\n", 'process object'],
    'computed key of process in a declaration': [
      "declare const k: 'getBuiltinModule';\nconst { [k]: g } = process;\ng('node:child_process');\n",
      'process object',
    ],
    'computed key of process by assignment': [
      'declare const k: string;\nlet g: any;\n({ [k]: g } = process);\nexport { g };\n',
      'process object',
    ],
    'computed key of process in a parameter default': [
      'declare const k: string;\nexport function f({ [k]: g } = process) {\n  return g;\n}\n',
      'process object',
    ],
    'rest of pi': ["declare const pi: any;\nconst { ...rest } = pi;\nrest.exec('git', []);\n", 'pi object'],
    'rest of pi in a parameter default': [
      'declare const pi: any;\nexport function f({ ...rest } = pi) {\n  return rest;\n}\n',
      'pi object',
    ],
    'computed key of pi': ["declare const pi: any;\ndeclare const k: 'exec';\nconst { [k]: run } = pi;\nrun('git', []);\n", 'pi object'],
    'computed key of pi by assignment': [
      'declare const pi: any;\ndeclare const k: string;\nlet run: any;\n({ [k]: run } = pi);\nexport { run };\n',
      'pi object',
    ],
  };

  for (const [name, [source, rule]] of Object.entries(escapes)) {
    it(`reports ${name}`, () => {
      const found = rulesByCase({ [name]: source })[name];
      assert.ok(found.includes(rule), `${rule} expected; found: ${found.join(', ')}`);
    });
  }

  it('keeps following named and literal computed keys to the stream, loader and exec rules', () => {
    assertCases({
      'stdout destructured': ["const { stdout } = process;\nstdout.write('x');\n", ['process.stdout']],
      'exec destructured': ["declare const pi: any;\nconst { exec } = pi;\nexec('git', []);\n", ['pi.exec']],
      'literal computed loader': ["const { ['getBuiltinModule']: g } = process;\ng('node:child_process');\n", ['module loading']],
      'literal computed exec': ["declare const pi: any;\nconst { ['exec']: run } = pi;\nrun('git', []);\n", ['pi.exec']],
    });
  });
});

const EXEMPTIBLE: readonly Rule[] = [
  'child_process module',
  'child_process use',
  'process.stderr',
  'global fetch',
  'pi.exec',
  'global object',
  'pi object',
];

describe('the shipped code against the site-scoped policy', () => {
  let findings: Finding[];

  before(async () => {
    findings = scanSources(await shippedSources());
  });

  it('checks the new rules', () => {
    for (const rule of ['child_process use', 'pi.exec', 'global object', 'module loading', 'process object', 'pi object'] as const) {
      assert.ok(RULES.includes(rule), `RULES includes ${rule}`);
    }
  });

  it('exempts only reviewed sites, each with a reason and an exact count, and only for rules that allow exemptions', () => {
    const offenders = SITE_EXEMPTIONS.filter(
      (entry) =>
        !EXEMPTIBLE.includes(entry.rule) ||
        typeof entry.site !== 'string' ||
        entry.site === '' ||
        !Number.isInteger(entry.count) ||
        entry.count < 1 ||
        entry.reason.trim() === '',
    ).map((entry) => `${entry.file}: ${entry.rule} in ${entry.site}`);
    assert.deepEqual(offenders, []);
  });

  it('has no finding outside SITE_EXEMPTIONS and no exemption with a different count', () => {
    assert.deepEqual(exemptionProblems(findings, RULES, SITE_EXEMPTIONS), []);
  });
});
