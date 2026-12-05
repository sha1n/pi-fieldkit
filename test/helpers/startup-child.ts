import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { type LoadFnOutput, registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { stopCoverage } from 'node:v8';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { extensionEntryPoints, type StartupCondition } from './extensions.ts';
import { captureRegistrations, fakeEvents, fakePi, type EventName } from './fake-pi.ts';
import { stub } from './stub.ts';

// Run by registrationsUnder (./extensions.ts) as `node startup-child.ts <root> <base dir> <conditions JSON>`; prints,
// as a JSON array, the registrations of every extension of `<root>/extensions/` under each condition, in order.

const CONDITION_PARAM = 'startup-condition';

/** A UI on which every member is a function that does nothing, so code behind `hasUI` runs without a terminal. */
function inertUI(): object {
  const noop = () => undefined;
  return new Proxy({}, { get: (_target, prop) => (prop === 'then' ? undefined : noop) });
}

type Pairs = [string, unknown][];

async function startExtension(root: string, entryPoint: string, dir: string, condition: StartupCondition, tag: string) {
  const registered = captureRegistrations();
  const ignore = () => {};
  const { pi, handlers, emit } = fakePi(
    {
      ...registered.members,
      registerFlag: ignore,
      registerEntryRenderer: ignore,
      registerToolRenderer: ignore,
      events: fakeEvents(),
      getSettings: () => structuredClone(condition.settings),
      getActiveTools: () => [],
      setActiveTools: ignore,
      getThinkingLevel: () => 'medium',
      sendMessage: ignore,
      appendEntry: ignore,
      exec: async () => ({ stdout: '', stderr: '', code: 1, killed: false, truncated: false }),
    },
    { name: `pi (${entryPoint})` },
  );
  const url = new URL(pathToFileURL(join(root, 'extensions', entryPoint)));
  url.searchParams.set(CONDITION_PARAM, tag);
  const extension: { default?: (pi: ExtensionAPI) => void | Promise<void> } = await import(url.href);
  assert.equal(typeof extension.default, 'function', `extensions/${entryPoint} has no default export for pi to call`);
  await extension.default?.(pi);

  const ctx = stub<object>(`ctx (${entryPoint})`, {
    cwd: dir,
    mode: condition.mode,
    hasUI: condition.mode === 'tui' || condition.mode === 'rpc',
    model: undefined,
    ui: inertUI(),
    isProjectTrusted: () => condition.trusted,
    isIdle: () => true,
    getContextUsage: () => undefined,
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => 'extensions-startup',
      getSessionDir: () => dir,
      getCwd: () => dir,
      getEntries: () => [],
      getBranch: () => [],
      getLeafId: () => null,
    },
  });
  const started = (name: EventName) => handlers.has(name);
  if (started('session_start')) await emit('session_start', { reason: condition.reason }, ctx);
  if (started('session_shutdown')) await emit('session_shutdown', { reason: 'quit' }, ctx);
  return registered;
}

const [rootArg, base, conditionsJson] = process.argv.slice(2);
assert.ok(rootArg && base && conditionsJson, 'usage: startup-child.ts <root> <base dir> <conditions JSON>');
// Resolved module URLs are real paths; the root must be one too for the hooks to recognize its modules.
const root = realpathSync(rootArg);
const conditions: StartupCondition[] = JSON.parse(conditionsJson);

// Node's coverage report would take each copy below, under a URL that differs only in its query, for the whole file,
// and spawn() passes NODE_V8_COVERAGE on even when the environment drops it; so this child records none.
stopCoverage();

// Each condition imports the entry points with its own tag in the URL, and the hook carries the tag to every module
// of `root` they reach, outside node_modules, so each condition evaluates the repository's modules afresh, under its
// own environment, while pi's packages load once.
const rootPrefix = pathToFileURL(join(root, '/')).href;
const stripped = new Map<string, LoadFnOutput>();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const tag = context.parentURL?.startsWith('file:') ? new URL(context.parentURL).searchParams.get(CONDITION_PARAM) : null;
    if (tag === null || !resolved.url.startsWith(rootPrefix)) return resolved;
    const url = new URL(resolved.url);
    if (url.pathname.split('/').includes('node_modules')) return resolved;
    url.searchParams.set(CONDITION_PARAM, tag);
    return { ...resolved, url: url.href };
  },
  // Every condition loads the same files: strip each once, and hand every copy the stripped source.
  load(url, context, nextLoad) {
    if (!url.startsWith(rootPrefix) || !new URL(url).searchParams.has(CONDITION_PARAM)) return nextLoad(url, context);
    const path = fileURLToPath(url);
    let loaded = stripped.get(path);
    if (loaded === undefined) {
      loaded = nextLoad(url, context);
      if (loaded.format === 'module-typescript') {
        loaded = { format: 'module', source: stripTypeScriptTypes(String(loaded.source)) };
      }
      stripped.set(path, loaded);
    }
    return { ...loaded, shortCircuit: true };
  },
});

const environment = { ...process.env };
const results: { tools: Pairs; commands: Pairs; shortcuts: Pairs }[] = [];
for (const [index, condition] of conditions.entries()) {
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(environment, name)) delete process.env[name];
  Object.assign(process.env, environment);
  // Read by pi's getAgentDir(), and by the subagents extension to detect that it runs inside a subagent (where it registers nothing).
  const dir = join(base, String(index));
  mkdirSync(dir);
  process.env.PI_CODING_AGENT_DIR = dir;
  if (condition.subagentDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
  else process.env.PI_SUBAGENT_DEPTH = condition.subagentDepth;
  const result: { tools: Pairs; commands: Pairs; shortcuts: Pairs } = { tools: [], commands: [], shortcuts: [] };
  for (const entryPoint of extensionEntryPoints(join(root, 'extensions'))) {
    const registered = await startExtension(root, entryPoint, dir, condition, String(index));
    result.tools.push(...registered.tools);
    result.commands.push(...registered.commands);
    result.shortcuts.push(...registered.shortcuts);
  }
  results.push(result);
}
process.stdout.write(JSON.stringify(results));
