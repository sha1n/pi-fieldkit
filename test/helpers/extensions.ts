import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RegistrationView } from './fake-pi.ts';

const ROOT = join(import.meta.dirname, '..', '..');

// pi reads these from the extensions directory and applies them to discovery (IGNORE_FILE_NAMES in its package manager).
const IGNORE_FILES = ['.gitignore', '.ignore', '.fdignore'];
const INDEX_FILES = ['index.ts', 'index.js'];

/**
 * The files pi loads as extensions from `dir` (this package's `extensions/`), relative to it: each `.ts` file, and
 * the `index.ts` of each directory, skipping dot entries and `node_modules` and a directory without an index, as pi
 * does. Throws on a link, as an entry or an index; on a `.js` entry or an `index.js`, which pi would load but the
 * source checks do not read; and on the layouts this harness does not follow: an index, a `package.json` or an
 * ignore file in `dir` itself, and a `package.json` in an extension directory, any of which change what pi loads.
 */
export function extensionEntryPoints(dir = join(ROOT, 'extensions')): string[] {
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir}: not a real directory`);
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const name of [...INDEX_FILES, 'package.json', ...IGNORE_FILES]) {
    if (entries.some((entry) => entry.name === name))
      throw new Error(`${join(dir, name)}: this harness does not load extensions as pi does with it`);
  }
  return entries
    .flatMap((entry) => {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') return [];
      if (entry.isSymbolicLink()) throw new Error(`${join(dir, entry.name)}: a link; this harness does not follow links`);
      if (entry.isFile()) {
        if (entry.name.endsWith('.d.ts'))
          throw new Error(`${join(dir, entry.name)}: a declaration file; pi would load it, but the source checks reject it`);
        if (entry.name.endsWith('.js')) throw new Error(`${join(dir, entry.name)}: a JavaScript entry; shipped code is TypeScript only`);
        return entry.name.endsWith('.ts') ? [entry.name] : [];
      }
      if (!entry.isDirectory()) return [];
      const inner = new Map(readdirSync(join(dir, entry.name), { withFileTypes: true }).map((child) => [child.name, child]));
      if (inner.has('package.json'))
        throw new Error(`${join(dir, entry.name, 'package.json')}: this harness does not read extension manifests`);
      if (inner.has('index.js'))
        throw new Error(`${join(dir, entry.name, 'index.js')}: a JavaScript entry; shipped code is TypeScript only`);
      const index = inner.get('index.ts');
      if (index === undefined) return [];
      if (!index.isFile()) throw new Error(`${join(dir, entry.name, index.name)}: not a regular file`);
      return [`${entry.name}/${index.name}`];
    })
    .sort();
}

/** What every extension registered during one startup, by name (tools, commands), key (shortcuts) or custom type (renderers). */
export interface StartupRegistrations<V extends RegistrationView> {
  tools: Map<string, V['tool']>;
  commands: Map<string, V['command']>;
  shortcuts: Map<string, V['shortcut']>;
}

/** One way pi can start the extensions: what registrations may depend on. */
export interface StartupCondition {
  mode: 'tui' | 'rpc' | 'json' | 'print';
  trusted: boolean;
  /** `PI_SUBAGENT_DEPTH`, set when the extensions run inside a subagent. */
  subagentDepth: string | undefined;
  settings: Record<string, unknown>;
  reason: 'startup' | 'reload';
}

const MODES = ['tui', 'rpc', 'json', 'print'] as const;
// Default settings, and every feature a setting turns off.
const SETTINGS: Record<string, unknown>[] = [{}, { subagents: { enabled: false }, webSearch: { enabled: false } }];

/** Every combination of the conditions registrations may depend on. */
export const STARTUP_CONDITIONS: readonly StartupCondition[] = MODES.flatMap((mode) =>
  [false, true].flatMap((trusted) =>
    [undefined, '1'].flatMap((subagentDepth) =>
      SETTINGS.flatMap((settings) =>
        (['startup', 'reload'] as const).map((reason) => ({ mode, trusted, subagentDepth, settings, reason })),
      ),
    ),
  ),
);

/**
 * Loads every extension entry point as pi does, against pi's real packages, and starts a session in an empty agent
 * directory (no model) under each of `conditions`: every mode, an untrusted and a trusted project, inside and outside
 * a subagent, default settings and settings that turn features off, a startup and a reload. Registrations made at
 * load and once a session starts are both recorded, as their union. A name registered under two conditions with
 * different JSON-visible views fails, as the union could not hold both. `root` is the package whose `extensions/` is
 * loaded. Each condition is evaluated in a fresh module graph of the package's modules, as {@link registrationsUnder}
 * does, so module-scope state of one condition never reaches another; a few child processes share the conditions,
 * and with them process globals (see {@link registrationsInBatch}).
 */
export async function registrationsAtStartup<V extends RegistrationView>(
  conditions: readonly StartupCondition[] = STARTUP_CONDITIONS,
  root = ROOT,
  { signal }: { signal?: AbortSignal } = {},
): Promise<StartupRegistrations<V>> {
  signal?.throwIfAborted();
  const size = Math.ceil(conditions.length / CONCURRENCY);
  const batches: StartupCondition[][] = [];
  for (let start = 0; start < conditions.length; start += size) batches.push(conditions.slice(start, start + size));
  const computed = await Promise.all(batches.map((batch) => registrationsInBatch<V>(root, batch, signal)));

  const result: StartupRegistrations<V> = { tools: new Map(), commands: new Map(), shortcuts: new Map() };
  for (const [child, batch] of batches.entries()) {
    for (const [index, condition] of batch.entries()) mergeInto(result, computed[child][index], condition);
  }
  return result;
}

// Each child imports pi once, which costs more than evaluating the package's modules under a dozen conditions.
const CONCURRENCY = Math.max(1, Math.min(2, availableParallelism()));
const CHILD = join(import.meta.dirname, 'startup-child.ts');
const CHILD_DEADLINE_MS = 60_000;
/** Each of the child's stdout and stderr. */
const MAX_CHILD_OUTPUT_BYTES = 8 * 1024 * 1024;

type Registered = Record<'tools' | 'commands' | 'shortcuts', Iterable<[string, unknown]>>;

function mergeInto<V extends RegistrationView>(into: StartupRegistrations<V>, from: Registered, condition: StartupCondition): void {
  const merge = <T>(kind: string, target: Map<string, T>, source: Iterable<[string, unknown]>) => {
    for (const [name, view] of source) {
      const known = target.get(name);
      if (known !== undefined && JSON.stringify(known) !== JSON.stringify(view)) {
        throw new Error(
          `${kind} ${name} is registered differently under ${JSON.stringify(condition)}; the union of conditions cannot hold both`,
        );
      }
      target.set(name, view as T);
    }
  };
  merge('tool', into.tools, from.tools);
  merge('command', into.commands, from.commands);
  merge('shortcut', into.shortcuts, from.shortcuts);
}

/**
 * The JSON-visible registrations every extension of `root`'s `extensions/` makes when started under `condition`, in
 * a fresh module graph of the package's modules (`node_modules` aside), with the environment set for `condition`, so
 * module-scope code, however it reads the environment, runs under `condition` alone.
 */
export async function registrationsUnder<V extends RegistrationView>(
  root: string,
  condition: StartupCondition,
  { signal }: { signal?: AbortSignal } = {},
): Promise<StartupRegistrations<V>> {
  const [result] = await registrationsInBatch<V>(root, [condition], signal);
  return result;
}

/**
 * The registrations under each of `conditions`, in order, computed in one child `node` process. Each condition has a
 * fresh module graph of the package's modules and the child's original environment with that condition's variables
 * set; the conditions share pi's modules and process globals (`globalThis`, process listeners, timers).
 */
async function registrationsInBatch<V extends RegistrationView>(
  root: string,
  conditions: readonly StartupCondition[],
  signal: AbortSignal | undefined,
): Promise<StartupRegistrations<V>[]> {
  signal?.throwIfAborted();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'extensions-startup-')));
  try {
    const stdout = await runChild([CHILD, root, dir, JSON.stringify(conditions)], process.env, dir, { signal });
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed) || parsed.length !== conditions.length)
      throw new Error(`startup under ${conditions.length} conditions: the child printed no registrations for each`);
    return conditions.map((condition, index) => {
      const result: StartupRegistrations<V> = { tools: new Map(), commands: new Map(), shortcuts: new Map() };
      // Merged one by one, so two entry points that register one name differently fail.
      mergeInto(result, parseRegistrations(parsed[index], condition), condition);
      return result;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Pairs = [string, unknown][];

function parseRegistrations(parsed: unknown, condition: StartupCondition): Record<'tools' | 'commands' | 'shortcuts', Pairs> {
  const isPairs = (value: unknown): value is Pairs =>
    Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string');
  const record = parsed as Record<string, unknown> | null;
  const valid =
    typeof record === 'object' && record !== null && isPairs(record.tools) && isPairs(record.commands) && isPairs(record.shortcuts);
  if (!valid) throw new Error(`startup under ${JSON.stringify(condition)}: the child printed no registrations`);
  return record as Record<'tools' | 'commands' | 'shortcuts', Pairs>;
}

export interface ChildOptions {
  /** Milliseconds before the child is killed with SIGKILL, which it cannot handle. */
  deadlineMs?: number;
  /** Aborted by the calling test (its context's `signal`), which kills the child. */
  signal?: AbortSignal;
}

/**
 * Runs `node args` without a shell, with capped output, killed with SIGKILL at its deadline or when `signal` aborts.
 * On a failure it settles once the child has exited, without waiting for its output pipes, which a descendant may hold;
 * otherwise once they close. Either way the child is gone, so a caller's cleanup never races it. Resolves to its stdout
 * when it exits 0.
 */
export function runChild(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  { deadlineMs = CHILD_DEADLINE_MS, signal }: ChildOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let failure: Error | undefined;
    let exited = false;
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      outcome();
    };
    const fail = () => settle(() => reject(failure));
    const kill = (error: Error) => {
      failure ??= error;
      child.kill('SIGKILL');
      // A child that already exited, or never spawned, emits no further 'exit'.
      if (exited || child.pid === undefined) fail();
    };
    const timer = setTimeout(() => kill(new Error(`startup child: killed at its ${deadlineMs} ms deadline`)), deadlineMs);
    const onAbort = () => kill(new Error('startup child: aborted by the calling test', { cause: signal?.reason }));
    signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (stream: NodeJS.ReadableStream, name: string) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_CHILD_OUTPUT_BYTES) kill(new Error(`startup child: ${name} exceeds ${MAX_CHILD_OUTPUT_BYTES} bytes`));
        else if (failure === undefined) chunks.push(chunk);
      });
      return () => Buffer.concat(chunks).toString('utf8');
    };
    const stdout = collect(child.stdout, 'stdout');
    const stderr = collect(child.stderr, 'stderr');
    child.on('error', kill);
    child.on('exit', () => {
      exited = true;
      if (failure) fail();
    });
    child.on('close', (code, closeSignal) => {
      if (failure) fail();
      else if (code === 0) settle(() => resolve(stdout()));
      else settle(() => reject(new Error(`startup child exited with ${closeSignal ?? code}:\n${stderr()}`)));
    });
  });
}
