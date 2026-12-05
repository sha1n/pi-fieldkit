import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { computedCalls } from './helpers/api-access.ts';
import { environmentReads } from './helpers/environment.ts';
import { extensionEntryPoints, registrationsAtStartup, registrationsUnder, runChild, STARTUP_CONDITIONS } from './helpers/extensions.ts';
import { readFileBelow } from './helpers/scan.ts';
import { shippedSources } from './helpers/sources.ts';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'public-interface-checks-')));
let root: string;
let n = 0;

after(() => {
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  n++;
  root = join(base, `root-${n}`);
  mkdirSync(join(root, 'extensions'), { recursive: true });
  mkdirSync(join(root, 'lib'), { recursive: true });
});

function file(path: string, text = 'export default () => {};\n'): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
}

const shippedSourcesWithin = shippedSources;

describe('the shipped sources scan', () => {
  it('fails when the files together exceed the total byte budget, though each is under the per-file cap', async () => {
    for (const path of ['extensions/a.ts', 'extensions/b/index.ts', 'lib/c.ts']) file(path, `${'x'.repeat(99)}\n`);
    await assert.rejects(shippedSourcesWithin(root, 250), /total/i);
    assert.deepEqual(Object.keys(await shippedSourcesWithin(root, 300)).sort(), ['extensions/a.ts', 'extensions/b/index.ts', 'lib/c.ts']);
  });

  for (const path of ['extensions/plain.js', 'extensions/tool/index.mjs', 'lib/helper.cjs']) {
    it(`fails on JavaScript in the shipped directories: ${path}`, async () => {
      file('extensions/ok.ts');
      file(path);
      await assert.rejects(shippedSources(root), (error: Error) => error.message.includes(path) && /JavaScript/.test(error.message));
    });
  }

  // What the loader does with each entry: loads it (pi loads `.ts` and `.js` files, and a directory's `index.ts` or
  // `index.js`), ignores it as pi does, or rejects it with an error matching the expression.
  const loaderOutcomes: Record<string, 'loaded' | 'ignored' | RegExp> = {
    'entry.ts': 'loaded',
    'entry.js': /JavaScript/,
    'entry.mjs': 'ignored',
    'entry.cjs': 'ignored',
    'entry.mts': 'ignored',
    'entry.tsx': 'ignored',
    // pi loads it, as its name ends in `.ts`, but the source checks reject declaration files.
    'entry.d.ts': /declaration/,
    'tool/index.ts': 'loaded',
    'tool/index.js': /JavaScript/,
    'tool/index.mts': 'ignored',
  };
  for (const [path, outcome] of Object.entries(loaderOutcomes)) {
    it(`covers with the source checks every entry the loader would load: ${path} (${outcome})`, async () => {
      file(`extensions/${path}`);
      const load = () => extensionEntryPoints(join(root, 'extensions'));
      if (outcome instanceof RegExp) {
        assert.throws(load, outcome);
        return;
      }
      const entries = load();
      assert.deepEqual(entries, outcome === 'loaded' ? [path] : []);
      for (const entry of entries) {
        assert.ok(
          `extensions/${entry}` in (await shippedSources(root)),
          `the loader loads extensions/${entry} but the source checks do not read it`,
        );
      }
    });
  }

  it('fails on a TypeScript module other than .ts that a .ts entry imports', async () => {
    file('extensions/a.ts', "import { OPTIONS } from '../lib/options.mts';\nexport default () => OPTIONS;\n");
    file('lib/options.mts', "export const OPTIONS = { key: 'value' };\n");
    await assert.rejects(
      shippedSources(root),
      (error: Error) => error.message.includes('lib/options.mts') && /\.ts only/.test(error.message),
    );
  });

  for (const path of [
    'lib/options.mts',
    'lib/options.cts',
    'extensions/view.tsx',
    'lib/types.d.ts',
    'lib/types.d.mts',
    'lib/types.d.cts',
  ]) {
    it(`rejects by name, before reading it, a module other than .ts: ${path}`, async () => {
      file('extensions/ok.ts');
      file(path);
      chmodSync(join(root, path), 0o000);
      await assert.rejects(shippedSources(root), (error: Error) => error.message.includes(path) && /\.ts only/.test(error.message));
    });
  }
});

describe('the startup registrations, given extensions whose module-scope code reads PI_SUBAGENT_DEPTH', () => {
  const forms: Record<string, string> = {
    plain: 'const set = Boolean(process.env.PI_SUBAGENT_DEPTH);',
    iife: 'const set = (() => Boolean(process.env.PI_SUBAGENT_DEPTH))();',
    'static-block':
      'class Depth { static set = false; static { Depth.set = Boolean(process.env.PI_SUBAGENT_DEPTH); } }\nconst set = Depth.set;',
  };
  const writeExtensions = () => {
    for (const [name, read] of Object.entries(forms)) {
      file(
        `extensions/${name}.ts`,
        `${read}\nexport default function (pi: any) {\n  pi.registerCommand(set ? '${name}-set' : '${name}-unset', { description: '${name}' });\n}\n`,
      );
    }
  };
  const unset = STARTUP_CONDITIONS.find((condition) => condition.subagentDepth === undefined);
  const set = STARTUP_CONDITIONS.find((condition) => condition.subagentDepth !== undefined);
  const names = (suffix: string) => Object.keys(forms).map((name) => `${name}-${suffix}`);

  it('computes each condition in a fresh module graph, whichever condition ran before', async ({ signal }) => {
    assert.ok(unset && set);
    writeExtensions();
    const first = await registrationsUnder(root, unset, { signal });
    const second = await registrationsUnder(root, set, { signal });
    assert.deepEqual([...first.commands.keys()].sort(), names('unset').sort(), 'outside a subagent');
    assert.deepEqual([...second.commands.keys()].sort(), names('set').sort(), 'inside a subagent, after a startup outside one');
  });

  it('computes in a fresh module graph each of many conditions, however they share child processes', async ({ signal }) => {
    assert.ok(unset && set);
    writeExtensions();
    file('lib/depth.ts', 'export const set = Boolean(process.env.PI_SUBAGENT_DEPTH);\n');
    file(
      'extensions/imported.ts',
      "import { set } from '../lib/depth.ts';\nexport default function (pi: any) {\n  pi.registerCommand(set ? 'imported-set' : 'imported-unset', { description: 'imported' });\n}\n",
    );
    // More conditions than child processes, alternating, so some child runs a condition inside a subagent after one outside.
    const conditions = Array.from({ length: 16 }, (_, index) => (index % 2 === 0 ? unset : set));
    const { commands } = await registrationsAtStartup(conditions, root, { signal });
    const expected = [...names('set'), ...names('unset'), 'imported-set', 'imported-unset'];
    assert.deepEqual([...commands.keys()].sort(), expected.sort());
  });

  it('holds in the union the commands registered only inside, and only outside, a subagent', async ({ signal }) => {
    writeExtensions();
    const conditions = STARTUP_CONDITIONS.filter(
      ({ mode, trusted, settings, reason }) => mode === 'tui' && !trusted && Object.keys(settings).length === 0 && reason === 'startup',
    );
    const { commands } = await registrationsAtStartup(conditions, root, { signal });
    assert.deepEqual([...commands.keys()].sort(), [...names('set'), ...names('unset')].sort());
  });
});

describe('the calls through a computed member name', () => {
  it('reports each call through a member whose name is not a string constant, except on a lookup table', () => {
    const files = {
      'extensions/a/index.ts': [
        'const NATIVE = { a: () => 1 };',
        'export default function (pi: any, name: string) {',
        "  pi['get' + 'Settings']();",
        '  pi[name]();',
        '  pi?.[name]?.();',
        '  (pi[name])();',
        '  pi[name].call(pi);',
        '  pi[`get` + name]();',
        '  const api = pi;',
        '  api[name]();',
        '  NATIVE[name]();',
        '  const role = { x: (s: string) => s };',
        "  role[name]('');",
        "  pi['getSettings']();",
        "  const KEY = 'getSettings';",
        '  pi[KEY]();',
        '}',
      ].join('\n'),
    };
    assert.deepEqual(
      computedCalls(files).map((problem) => problem.split(':').slice(0, 2).join(':')),
      [3, 4, 5, 6, 7, 8, 10].map((line) => `extensions/a/index.ts:${line}`),
    );
  });

  it('reports such a call through a type assertion or a bracketed call, apply or bind', () => {
    const files = {
      'extensions/a/index.ts': [
        'export default function (pi: any, name: string) {',
        "  (pi['get' + 'Settings'] as () => unknown)();",
        '  (<() => unknown>pi[name])();',
        '  (pi[name] satisfies unknown as () => void)();',
        "  pi[name]['call'](pi);",
        "  pi[name]['apply'](pi, []);",
        "  const BIND = 'bind';",
        '  pi[name][BIND](pi)();',
        '  (pi[name] as any).call(pi);',
        '}',
      ].join('\n'),
    };
    assert.deepEqual(
      computedCalls(files).map((problem) => problem.split(':').slice(0, 2).join(':')),
      [2, 3, 4, 5, 6, 8, 9].map((line) => `extensions/a/index.ts:${line}`),
    );
  });

  it('finds none in shipped code', async () => {
    assert.deepEqual(computedCalls(await shippedSources()), []);
  });
});

describe('the environment inventory', () => {
  it('reports an imported mutable binding used as a variable name, instead of resolving its initial value', () => {
    const files = {
      'extensions/a/names.ts': ["export let KEY = 'OLD';", "KEY = 'NEW';"].join('\n'),
      'extensions/a/index.ts': ["import { KEY } from './names.ts';", 'export default () => process.env[KEY];'].join('\n'),
    };
    assert.deepEqual(environmentReads(files), {
      names: [],
      problems: ['extensions/a/index.ts:2: an environment variable whose name is not a string constant'],
    });
  });

  const aliases: Record<string, string[]> = {
    'a default import of node:process': ["import p from 'node:process';", "export default () => p['env'].MISSING;"],
    'a namespace import of node:process': ["import * as p from 'node:process';", "export default () => p['env'].MISSING;"],
    'a default import of process': ["import p from 'process';", "export default () => p['env'].MISSING;"],
    'a renamed env import': ["import { env as e } from 'node:process';", 'export default () => e.MISSING;'],
    'a renamed env import, read by element': ["import { env as e } from 'node:process';", "export default () => e['MISSING'];"],
  };
  for (const [what, lines] of Object.entries(aliases)) {
    it(`inventories or reports an environment read through ${what}`, () => {
      const { names, problems } = environmentReads({ 'extensions/a/index.ts': lines.join('\n') });
      assert.ok(
        names.includes('MISSING') || problems.some((problem) => problem.startsWith('extensions/a/index.ts:')),
        `silently missed: ${JSON.stringify({ names, problems })}`,
      );
    });
  }

  it('reports an environment read at module scope, which runs once however many startup conditions load the module', () => {
    const files = {
      'extensions/a/index.ts': [
        'const isChild = Boolean(process.env.PI_SUBAGENT_DEPTH);',
        'if (process.env.TOP_LEVEL) {}',
        'const later = () => process.env.DEFERRED;',
        'export default function (pi: any) {',
        '  if (!isChild && later() && process.env.INSIDE) pi.registerCommand("x", {});',
        '}',
      ].join('\n'),
    };
    const { problems } = environmentReads(files);
    const moduleScope = problems.filter((problem) => /module scope/i.test(problem));
    assert.deepEqual(
      moduleScope.map((problem) => problem.split(':').slice(0, 2).join(':')),
      ['extensions/a/index.ts:1', 'extensions/a/index.ts:2'],
      `module-scope reads not reported as such: ${JSON.stringify(problems)}`,
    );
  });
});

describe('the extension entry points the startup harness loads, given JavaScript', () => {
  for (const path of ['plain.js', 'js-dir/index.js']) {
    it(`refuse ${path}, which the source checks do not read`, () => {
      file(`extensions/${path}`);
      assert.throws(() => extensionEntryPoints(join(root, 'extensions')), /JavaScript/);
    });
  }
});

describe('the startup child process', () => {
  const STUBBORN = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n";

  it('is killed at its deadline even when it ignores SIGTERM', async () => {
    file('stubborn.ts', STUBBORN);
    const started = Date.now();
    await assert.rejects(runChild([join(root, 'stubborn.ts')], process.env, root, { deadlineMs: 300 }), /deadline/);
    assert.ok(Date.now() - started < 5000, 'the child outlived its deadline');
  });

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  const childPid = async () => {
    const text = await readFileBelow(root, 'pid', 32);
    assert.match(text, /^[1-9][0-9]*$/, 'the child wrote no pid');
    const pid = Number(text);
    assert.ok(pid <= 2 ** 31 - 1, `not a pid: ${text}`);
    return pid;
  };
  const exitedOnItsOwn = () => lstatSync(join(root, 'exited'), { throwIfNoEntry: false })?.isFile() === true;
  // A descendant that inherits the child's stdout and stderr holds the pipes open after the child itself is gone; it
  // is unref'd so the child can exit before it. The 'exited' marker is written only by a child that exits on its own,
  // as SIGKILL runs no exit handler.
  const withDescendant = (child: string) =>
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('pid', String(process.pid), { flag: 'wx' });",
      "process.on('exit', () => writeFileSync('exited', '', { flag: 'wx' }));",
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit' }).unref();",
      child,
    ].join('\n');

  for (const [what, child, exitsFirst] of [
    ['while the child runs', STUBBORN, false],
    ['after the child exited', 'process.exitCode = 0;\n', true],
  ] as const) {
    it(`settles at its deadline when a descendant holds the output pipes ${what}, with the child gone`, async () => {
      file('holder.ts', withDescendant(child));
      const started = Date.now();
      await assert.rejects(runChild([join(root, 'holder.ts')], process.env, root, { deadlineMs: 500 }), /deadline/);
      assert.ok(Date.now() - started < 2000, `settled after ${Date.now() - started} ms`);
      assert.equal(exitedOnItsOwn(), exitsFirst, exitsFirst ? 'the child did not exit before its deadline' : 'the child exited on its own');
      assert.equal(isAlive(await childPid()), false, 'the child outlived the settled promise');
    });
  }

  it('settles on cancellation when a descendant holds the output pipes, with the child gone', async () => {
    file('holder.ts', withDescendant(STUBBORN));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const started = Date.now();
    await assert.rejects(runChild([join(root, 'holder.ts')], process.env, root, { signal: controller.signal }), /abort/i);
    assert.ok(Date.now() - started < 2000, `settled after ${Date.now() - started} ms`);
    assert.equal(isAlive(await childPid()), false, 'the child outlived the settled promise');
  });

  it('is killed when the calling test cancels it, and settles only after the child closed', async () => {
    file('stubborn.ts', STUBBORN);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const started = Date.now();
    await assert.rejects(runChild([join(root, 'stubborn.ts')], process.env, root, { signal: controller.signal }), /abort/i);
    assert.ok(Date.now() - started < 5000, 'the child outlived its cancellation');
  });

  it('is not started for a condition when the calling test has already cancelled', async () => {
    file('extensions/a.ts', "export default (pi: any) => pi.registerCommand('a', { description: 'a', handler: async () => {} });\n");
    await assert.rejects(registrationsAtStartup(STARTUP_CONDITIONS, root, { signal: AbortSignal.abort() }), /abort/i);
    await assert.rejects(registrationsUnder(root, STARTUP_CONDITIONS[0], { signal: AbortSignal.abort() }), /abort/i);
  });
});
