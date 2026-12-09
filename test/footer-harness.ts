// Drives the footer extension against an in-memory session that mirrors pi's SessionManager: an append-only
// entry list, a leaf pointer, and accessors with the same cost profile (getEntries copies the whole session,
// getSessionName scans it backwards). Each accessor call is counted and charged the entries it touches.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { current } from './helpers/current.ts';
import { stub } from './helpers/stub.ts';
import { sessionEntries, sessionEntry, type RuntimeSession } from './helpers/session.ts';
import type { ExecOptions, ExecResult, ExtensionAPI, ExtensionContext, SessionHeader } from '@earendil-works/pi-coding-agent';
import { fakeEvents, fakePi, type EventName, type EventPayload } from './helpers/fake-pi.ts';

// Like the shared pi-tui stub, but SGR escapes take no cells, as in pi-tui, so a painted line keeps its right edge.
const PI_TUI = `data:text/javascript,${encodeURIComponent(`
const SGR = /^\\x1b\\[[0-9;]*m/;
const WIDE = /[\\u1100-\\u115f\\u2e80-\\ua4cf\\uac00-\\ud7a3\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uff60\\uffe0-\\uffe6]/u;
const ZERO_WIDTH = /[\\p{Mn}\\p{Me}\\u200b-\\u200f\\u2060\\ufeff]/u;
const cells = (char) => ZERO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
export const visibleWidth = (text) => {
  let width = 0;
  for (const char of text.replace(/\\x1b\\[[0-9;]*m/g, '')) width += cells(char);
  return width;
};
export const truncateToWidth = (text, width) => {
  let out = '', used = 0, i = 0;
  while (i < text.length) {
    const sgr = text.slice(i).match(SGR);
    if (sgr) { out += sgr[0]; i += sgr[0].length; continue; }
    const char = String.fromCodePoint(text.codePointAt(i));
    if (used + cells(char) > width) break;
    out += char; used += cells(char); i += char.length;
  }
  return out;
};
`)}`;

registerPiStubs();
registerHooks({
  resolve(specifier, context, next) {
    return specifier === '@earendil-works/pi-tui' ? { url: PI_TUI, shortCircuit: true } : next(specifier, context);
  },
});
const { default: footer } = await import('../extensions/footer/index.ts');

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

export const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0, total = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

type Entry = { type: string; id: string; parentId: string | null; [k: string]: unknown };

const ACCESSORS = [
  'getCwd',
  'getSessionId',
  'getSessionFile',
  'getSessionDir',
  'getHeader',
  'getLeafId',
  'getLeafEntry',
  'getEntry',
  'getLabel',
  'getChildren',
  'getBranch',
  'getEntries',
  'getTree',
  'getEntryCount',
  'getSessionName',
  'buildContextEntries',
  'buildSessionProjection',
] as const;
type Accessor = (typeof ACCESSORS)[number];

let nextId = 0;

// The footer reads the branch from the HEAD below the session's cwd, so each session gets a real directory.
let harnessRoot: string | undefined;
let projects = 0;
function projectDir(): string {
  if (!harnessRoot) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'footer-harness-')));
    harnessRoot = root;
    process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  }
  const dir = join(harnessRoot, `s${++projects}`, 'project');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Makes `cwd` a repository whose HEAD names `branch`, as git does: `detached` writes a commit id, `null` removes
 * the repository. Pi's getGitBranch() reports the same value for each.
 */
export function writeGitHead(cwd: string, branch: string | null): void {
  const gitDir = join(cwd, '.git');
  if (branch === null) {
    rmSync(gitDir, { recursive: true, force: true });
    return;
  }
  mkdirSync(gitDir, { recursive: true });
  const head = branch === 'detached' ? '0123456789abcdef0123456789abcdef01234567\n' : `ref: refs/heads/${branch}\n`;
  writeFileSync(join(gitDir, 'HEAD'), head);
}

export class FakeSession {
  fileEntries!: [SessionHeader, ...Entry[]];
  byId = new Map<string, Entry>();
  leafId: string | null = null;
  calls: Record<string, number> = {};
  /** Entries touched by accessor calls; whole-session copies and scans cost the session length. */
  work = 0;

  readonly cwd: string;

  constructor(cwd = projectDir()) {
    this.cwd = cwd;
    this.newSession();
  }

  // ---- mutators: what pi does; not counted ----
  newSession() {
    this.fileEntries = [this.header()];
    this.byId.clear();
    this.leafId = null;
  }

  append(fields: { type: string; [k: string]: unknown }, parentId: string | null = this.leafId): string {
    const entry = { ...fields, id: `e${nextId++}`, parentId } as Entry;
    this.fileEntries.push(entry);
    this.byId.set(entry.id, entry);
    this.leafId = entry.id;
    return entry.id;
  }

  assistant(u: Usage) {
    return this.append({ type: 'message', message: { role: 'assistant', usage: u } });
  }
  user() {
    return this.append({ type: 'message', message: { role: 'user', content: 'hi' } });
  }
  toolResult(u?: Usage) {
    return this.append({ type: 'message', message: { role: 'toolResult', ...(u ? { usage: u } : {}) } });
  }
  usageEntry(u: Usage) {
    return this.append({ type: 'usage', kind: 'aux', usage: u });
  }
  compaction(u?: Usage) {
    return this.append({ type: 'compaction', summary: 's', tokensBefore: 1, ...(u ? { usage: u } : {}) });
  }
  sessionInfo(name: string) {
    return this.append({ type: 'session_info', name });
  }

  /** Tree navigation without a summary: moves the leaf only. */
  branch(id: string) {
    assert.ok(this.byId.has(id));
    this.leafId = id;
  }

  /** Tree navigation with a summary: appends a branch_summary whose parent is the target, not the old leaf. */
  branchWithSummary(fromId: string | null, u?: Usage) {
    this.leafId = fromId;
    return this.append({ type: 'branch_summary', fromId: 'x', summary: 's', ...(u ? { usage: u } : {}) }, fromId);
  }

  /** Resume or reload: replace the entries in place, as `setSessionFile` does on the same manager. */
  load(entries: Entry[]) {
    this.fileEntries = [this.header(), ...entries];
    this.byId = new Map(entries.map((e) => [e.id, e]));
    this.leafId = entries.at(-1)?.id ?? null;
  }

  /** Fork in place: keep only the path to `leafId`, as `createBranchedSession` does. */
  fork(leafId: string) {
    this.load(this.path(leafId).map((e) => ({ ...e })));
  }

  private header(): SessionHeader {
    return { type: 'session', id: `s${nextId++}`, timestamp: '', cwd: this.cwd };
  }

  rawEntries(): Entry[] {
    return this.fileEntries.filter((e): e is Entry => e.type !== 'session');
  }

  path(fromId: string | null = this.leafId): Entry[] {
    const out: Entry[] = [];
    for (let e = fromId ? this.byId.get(fromId) : undefined; e; e = e.parentId ? this.byId.get(e.parentId) : undefined) out.push(e);
    return out.reverse();
  }

  clone(): FakeSession {
    const copy = new FakeSession(this.cwd);
    copy.load(this.rawEntries());
    copy.leafId = this.leafId;
    return copy;
  }

  resetCounters() {
    this.calls = {};
    this.work = 0;
  }

  // ---- accessors: what the footer may call; counted ----
  /** The view handed to extensions as `ctx.sessionManager`. */
  view(): RuntimeSession & Record<Accessor, unknown> {
    const charge = (name: Accessor, cost: number) => {
      this.calls[name] = (this.calls[name] ?? 0) + 1;
      this.work += cost;
    };
    const n = () => this.byId.size;
    return {
      getCwd: () => {
        charge('getCwd', 1);
        return this.cwd;
      },
      getSessionId: () => {
        charge('getSessionId', 1);
        return this.fileEntries[0].id;
      },
      getSessionFile: () => {
        charge('getSessionFile', 1);
        return undefined;
      },
      getSessionDir: () => {
        charge('getSessionDir', 1);
        return '';
      },
      getHeader: () => {
        charge('getHeader', 1);
        return this.fileEntries[0];
      },
      getLeafId: () => {
        charge('getLeafId', 1);
        return this.leafId;
      },
      getLeafEntry: () => {
        charge('getLeafEntry', 1);
        return sessionEntry(this.leafId ? this.byId.get(this.leafId) : undefined);
      },
      getEntry: (id: string) => {
        charge('getEntry', 1);
        return sessionEntry(this.byId.get(id));
      },
      getLabel: () => {
        charge('getLabel', 1);
        return undefined;
      },
      getChildren: (parentId: string) => {
        charge('getChildren', n());
        return sessionEntries(this.rawEntries().filter((e) => e.parentId === parentId));
      },
      getBranch: (fromId?: string) => {
        const p = this.path(fromId ?? this.leafId);
        charge('getBranch', p.length);
        return sessionEntries(p);
      },
      getEntries: () => {
        charge('getEntries', n());
        return sessionEntries(this.rawEntries());
      },
      getTree: () => {
        charge('getTree', n());
        return sessionEntries(this.rawEntries()).map((entry) => ({ entry, children: [] }));
      },
      getEntryCount: () => {
        charge('getEntryCount', 1);
        return n();
      },
      getSessionName: () => {
        let scanned = 0,
          name: string | undefined;
        for (let i = this.fileEntries.length - 1; i >= 0; i--) {
          scanned++;
          const e = this.fileEntries[i] as Entry;
          if (e.type === 'session_info') {
            name = (e.name as string)?.trim() || undefined;
            break;
          }
        }
        charge('getSessionName', scanned);
        return name;
      },
      buildContextEntries: () => {
        charge('buildContextEntries', n());
        return [];
      },
      buildSessionProjection: () => {
        charge('buildSessionProjection', n());
        return { entries: [], messages: [], thinkingLevel: 'off', model: null };
      },
    };
  }
}

const SGR_CODES: Record<string, number> = { dim: 2, muted: 90, accent: 36 };

/**
 * Theme that paints with SGR escapes and counts paint calls; a cached frame paints nothing. Replacing `codes` stands
 * in for a theme change: pi's theme object delegates to whichever theme is current.
 */
export function countingTheme() {
  const theme = {
    calls: 0,
    codes: SGR_CODES,
    fg(color: string, text: string) {
      theme.calls++;
      return `\x1b[${theme.codes[color] ?? 39}m${text}\x1b[0m`;
    },
    bg(_color: string, text: string) {
      theme.calls++;
      return `\x1b[7m${text}\x1b[0m`;
    },
    bold(text: string) {
      theme.calls++;
      return `\x1b[1m${text}\x1b[0m`;
    },
  };
  return theme;
}

export type Model = NonNullable<ExtensionContext['model']>;
type ModelFields = Pick<Model, 'api' | 'provider' | 'id' | 'name' | 'contextWindow' | 'reasoning'>;
const model = (fields: ModelFields) => stub<Model>('model', { ...fields });
export const claude = () =>
  model({ api: 'anthropic-messages', provider: 'anthropic', id: 'claude-x', name: 'Claude X', contextWindow: 200_000, reasoning: true });
export const gpt = () =>
  model({ api: 'openai-responses', provider: 'openai', id: 'gpt-y', name: 'GPT Y', contextWindow: 400_000, reasoning: false });

export type Inputs = {
  model: Model | undefined;
  thinking: ReturnType<ExtensionAPI['getThinkingLevel']>;
  statuses: Map<string, string>;
  gitBranch: string | null;
  providers: number;
  oauth: boolean;
};

export const defaultInputs = (): Inputs => ({
  model: claude(),
  thinking: 'high',
  statuses: new Map(),
  gitBranch: 'main',
  providers: 1,
  oauth: false,
});

type FooterComponent = { render(width: number): string[]; invalidate(): void; dispose?(): void };
type FooterFactory = (tui: unknown, theme: unknown, data: unknown) => FooterComponent;

export const NOT_A_REPO: ExecResult = { code: 128, stdout: '', stderr: 'fatal', killed: false, truncated: false };
export const repoResult = (toplevel: string, commonDir: string): ExecResult => ({
  code: 0,
  stdout: `${toplevel}\n${commonDir}\n`,
  stderr: '',
  killed: false,
  truncated: false,
});

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * One footer extension instance (one pi runtime, i.e. until /reload), bound to `session`; loaded at once.
 * `git` decides how `pi.exec` answers: a result resolves at once, 'manual' leaves each call pending in `execs`.
 */
export function mountFooter(
  session: FakeSession,
  inputs: Inputs = defaultInputs(),
  git: ExecResult | 'manual' = NOT_A_REPO,
  /** The `pi.events` bus, shared with other extensions loaded in the same pi runtime. */
  events: ExtensionAPI['events'] = fakeEvents(),
) {
  const execs: { args: string[]; options: ExecOptions | undefined; resolve(r: ExecResult): void }[] = [];
  const { pi, handler } = fakePi({
    events,
    exec(_cmd: string, args: string[], options?: ExecOptions) {
      if (git !== 'manual') {
        execs.push({ args, options, resolve() {} });
        return Promise.resolve(git);
      }
      return new Promise<ExecResult>((resolve) => execs.push({ args, options, resolve }));
    },
    getThinkingLevel: () => inputs.thinking,
  });
  footer(pi);

  const estimate = { calls: 0 };
  const theme = countingTheme();
  const tui = {
    renders: 0,
    requestRender() {
      tui.renders++;
    },
  };
  const branchListeners = new Set<() => void>();
  const data = {
    onBranchChange: (listener: () => void) => {
      branchListeners.add(listener);
      return () => branchListeners.delete(listener);
    },
    getExtensionStatuses: () => inputs.statuses,
    getGitBranch: () => inputs.gitBranch,
    getAvailableProviderCount: () => inputs.providers,
  };
  const ctx = {
    hasUI: true,
    mode: 'tui',
    get model() {
      return inputs.model;
    },
    getContextUsage() {
      estimate.calls++;
      const tokens = session.path().length * 1000;
      const window = inputs.model?.contextWindow ?? 0;
      return window ? { tokens, contextWindow: window, percent: (100 * tokens) / window } : undefined;
    },
    modelRegistry: { isUsingOAuth: () => inputs.oauth },
    sessionManager: session.view(),
    ui: {
      setFooter(f: FooterFactory | undefined) {
        factory = f;
      },
    },
  };
  let factory: FooterFactory | undefined;
  let component: FooterComponent | undefined;

  return {
    pi,
    ctx,
    data,
    tui,
    theme,
    estimate,
    execs,
    inputs,
    session,
    /** Emits session_start and mounts the footer pi installs, as pi does on startup, /new, /resume, /fork and /reload. */
    async start(reason: EventPayload<'session_start'>['reason'] = 'startup') {
      factory = undefined;
      component?.dispose?.();
      writeGitHead(session.cwd, inputs.gitBranch);
      await handler('session_start')!({ type: 'session_start', reason }, ctx);
      const registered = current(() => factory);
      assert.ok(registered, 'footer factory was not registered');
      component = registered(tui, theme, data);
    },
    render(width = 200) {
      assert.ok(component, 'footer is not mounted');
      return component.render(width);
    },
    /** Invalidates the mounted footer, as pi does on a theme change. */
    invalidate() {
      assert.ok(component, 'footer is not mounted');
      component.invalidate();
    },
    /** Disposes the mounted footer, as pi does when the footer is replaced or the UI shuts down. */
    dispose() {
      component?.dispose?.();
      component = undefined;
    },
    /** Writes `inputs.gitBranch` to HEAD and notifies the footer, as pi's git HEAD watcher does. */
    branchChanged() {
      writeGitHead(session.cwd, inputs.gitBranch);
      this.headChanged();
    },
    /** Notifies the footer of a branch change without writing HEAD, for a test that wrote HEAD itself. */
    headChanged() {
      branchListeners.forEach((listener) => {
        listener();
      });
    },
    emit(name: EventName, event: unknown) {
      return handler(name)?.({ type: name, ...(event as object) }, ctx);
    },
  };
}

/** The footer a fresh pi process would show for the same session state and inputs. */
export async function fromScratch(session: FakeSession, inputs: Inputs, width = 200, git: ExecResult = NOT_A_REPO) {
  const fresh = mountFooter(session.clone(), { ...inputs, statuses: new Map(inputs.statuses) }, git);
  await fresh.start();
  await flush();
  return fresh.render(width);
}
