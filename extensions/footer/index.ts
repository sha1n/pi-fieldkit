import { homedir } from 'node:os';
import type { ExtensionAPI, ExtensionContext, SessionEntry, Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import {
  AGENT_ROWS_HOST,
  AGENT_ROWS_SOURCE,
  type AgentRows,
  type AgentRowsHost,
  type AgentRowsSource,
  isAgentRow,
  isAgentRowsSource,
} from '../../lib/agent-rows.ts';
import { closeContextChip, contextChip } from '../../lib/context-colors.ts';
import { contextEstimate } from '../../lib/context-estimate.ts';
import { isThemedStatus, THEMED_STATUS, type ThemedStatus } from '../../lib/themed-status.ts';
import { BRANCH_POLL_MS, readGitBranch } from './branch.ts';
import { cksum } from './cksum.ts';
import { count, layoutFooter, type Role, type Span } from './layout.ts';
import { repoLabel } from './repo.ts';

// Tokens present in every pi theme since 1.7.0, so the model name follows light themes and 256-colour terminals.
const palette = ['mdLink', 'accent', 'thinkingMedium', 'thinkingHigh'] as const;

const colors = new Map<string, (typeof palette)[number]>();
function modelColor(name: string) {
  if (!colors.has(name)) {
    colors.set(name, palette[cksum(name) % palette.length]);
  }
  return colors.get(name)!;
}

const WHERE = 'where:';
// Two absolute paths from `git rev-parse` stay far below this.
const MAX_GIT_OUTPUT = 64 * 1024;
const USAGE = 'usage:';

type Session = ExtensionContext['sessionManager'];

// getEntryCount() exists on pi's runtime session manager but not on its ReadonlySessionManager type.
function entryCount(session: Session): number | undefined {
  if (!('getEntryCount' in session) || typeof session.getEntryCount !== 'function') return undefined;
  const count: unknown = session.getEntryCount();
  return typeof count === 'number' ? count : undefined;
}

// A longer session name, before trimming, is malformed and its session_info entry is skipped.
const MAX_SESSION_NAME_LENGTH = 1024;

type Counts = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The counts of a usage record whose fields are all finite and non-negative; otherwise undefined. */
function usageOf(u: unknown): Counts | undefined {
  if (!isRecord(u) || !isRecord(u.cost)) return undefined;
  const counts = { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost.total };
  return Object.values(counts).every(isCount) ? (counts as Counts) : undefined;
}

/**
 * Usage totals and the session name over every entry in the session, inactive branches included, in append
 * order. The session is append-only, so new entries are counted as they arrive instead of rescanning it.
 */
class SessionTotals {
  input = 0;
  output = 0;
  read = 0;
  write = 0;
  cost = 0;
  /** Cache hit rate of the last assistant message, when it had a prompt. */
  hit: number | undefined;
  name: string | undefined;
  private readonly counted = new Set<string>();
  // Entries that are not objects carry no id; they still count toward the session's entry count.
  private skipped = 0;
  private leafId: string | null | undefined;
  private count: number | undefined;
  private readonly session: Session;

  constructor(session: Session) {
    this.session = session;
    this.rescan();
  }

  advance(leafId: string | null, count: number | undefined): void {
    // Without an entry count, an append off the current branch is invisible to a walk from the leaf.
    if (count === undefined) return this.rescan();
    if (leafId === this.leafId && count === this.count) return;
    this.leafId = leafId;
    this.count = count;
    const added = count - this.counted.size - this.skipped;
    if (added === 0) return;
    const fresh = added > 0 ? this.newOnBranch(added) : undefined;
    if (fresh) for (const e of fresh) this.add(e);
    else this.rescan();
  }

  // An append moves the leaf to the new entry, so consecutive appends form the leaf's uncounted ancestry.
  // Navigation between appends leaves some off the branch; the caller rescans when the walk comes up short.
  private newOnBranch(added: number): SessionEntry[] | undefined {
    const fresh: SessionEntry[] = [];
    for (
      let e = this.session.getLeafEntry();
      e && !this.counted.has(e.id) && fresh.length < added;
      e = e.parentId ? this.session.getEntry(e.parentId) : undefined
    ) {
      fresh.push(e);
    }
    return fresh.length === added ? fresh.reverse() : undefined;
  }

  private rescan(): void {
    this.counted.clear();
    this.skipped = 0;
    this.input = this.output = this.read = this.write = this.cost = 0;
    this.hit = this.name = undefined;
    for (const e of this.session.getEntries()) this.add(e);
  }

  // Pi parses session lines without validating them, so every field read here is narrowed first.
  private add(e: SessionEntry): void {
    if (!isRecord(e)) {
      this.skipped++;
      return;
    }
    this.counted.add(e.id);
    if (e.type === 'session_info') {
      const name: unknown = e.name;
      if (name === null || name === undefined) this.name = undefined;
      else if (typeof name === 'string' && name.length <= MAX_SESSION_NAME_LENGTH) this.name = name.trim() || undefined;
      return;
    }
    const msg: unknown = e.type === 'message' ? e.message : undefined;
    const role = isRecord(msg) ? msg.role : undefined;
    const u =
      role === 'assistant' || role === 'toolResult'
        ? usageOf((msg as Record<string, unknown>).usage)
        : e.type === 'usage' || e.type === 'compaction' || e.type === 'branch_summary'
          ? usageOf(e.usage)
          : undefined;
    if (!u) return;
    const next = {
      input: this.input + u.input,
      output: this.output + u.output,
      read: this.read + u.cacheRead,
      write: this.write + u.cacheWrite,
      cost: this.cost + u.cost,
    };
    const prompt = u.input + u.cacheRead + u.cacheWrite;
    if (!Object.values(next).every(Number.isFinite) || !Number.isFinite(prompt)) return;
    Object.assign(this, next);
    // Dividing first keeps the rate finite when 100 times the cache read would overflow.
    if (role === 'assistant') this.hit = prompt ? 100 * (u.cacheRead / prompt) : undefined;
  }
}

type Snapshot = {
  revision: string;
  stats: string;
  cost: number;
  name: string | undefined;
  tokens: number | null;
  percent: number | null;
  window: number;
};

function revisionOf(ctx: ExtensionContext): string {
  const model = ctx.model;
  return JSON.stringify([ctx.sessionManager.getLeafId(), entryCount(ctx.sessionManager), model?.provider, model?.id, model?.contextWindow]);
}

function snapshot(ctx: ExtensionContext, totals: SessionTotals): Snapshot {
  const sm = ctx.sessionManager;
  const revision = revisionOf(ctx);
  totals.advance(sm.getLeafId(), entryCount(sm));
  const usage = contextEstimate(ctx);
  const { input, output, read, write, hit } = totals;
  return {
    revision,
    stats: [
      input && `↑${count(input)}`,
      output && `↓${count(output)}`,
      read && `R${count(read)}`,
      write && `W${count(write)}`,
      (read || write) && hit != null && `CH${hit.toFixed(1)}%`,
    ]
      .filter(Boolean)
      .join(' '),
    cost: totals.cost,
    name: totals.name,
    tokens: usage?.tokens ?? null,
    percent: usage?.percent ?? null,
    window: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
  };
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return (
    a.revision === b.revision &&
    a.stats === b.stats &&
    a.cost === b.cost &&
    a.name === b.name &&
    a.tokens === b.tokens &&
    a.percent === b.percent &&
    a.window === b.window
  );
}

/** The rows `source` gives now, or none when it gives a malformed result. */
function agentRows(source: AgentRowsSource | undefined, theme: Theme): AgentRows | undefined {
  const result: unknown = source?.rows(Date.now(), theme);
  if (typeof result !== 'object' || result === null) return undefined;
  const { rows, hidden, hint } = result as Record<string, unknown>;
  const valid = Array.isArray(rows) ? rows.filter(isAgentRow) : [];
  if (!valid.length) return undefined;
  return { rows: valid, hidden: typeof hidden === 'number' ? hidden : 0, hint: typeof hint === 'string' ? hint : undefined };
}

export default function (pi: ExtensionAPI) {
  let generation = 0;
  let gitAbort: AbortController | undefined;
  const abortGit = () => {
    gitAbort?.abort();
    gitAbort = undefined;
  };
  const themed = new Map<string, ThemedStatus>();
  pi.events.on(THEMED_STATUS, (data) => {
    if (isThemedStatus(data)) themed.set(data.key, data);
  });

  let agentSource: AgentRowsSource | undefined;
  pi.events.on(AGENT_ROWS_SOURCE, (data) => {
    if (isAgentRowsSource(data)) agentSource = data;
  });
  // The host the mounted footer offered, so a footer disposed after its successor mounted does not detach it.
  let attachedHost: AgentRowsHost | undefined;
  // Pi disposes the custom footer only after the shutdown handlers have run, so shutdown stops the poll itself.
  let stopPoll = () => {};

  pi.on('session_shutdown', () => {
    stopPoll();
    generation++;
    abortGit();
  });

  pi.on('session_start', async (_event, ctx) => {
    const started = ++generation;
    abortGit();
    if (ctx.mode !== 'tui') return;
    const sm = ctx.sessionManager;
    const cwd = sm.getCwd();
    let folder = repoLabel(cwd, homedir());
    let requestRender = () => {};
    const current = () => started === generation;

    // `--path-format=absolute` keeps --git-common-dir absolute in the main checkout too.
    gitAbort = new AbortController();
    const gitArgs = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'];
    void pi
      .exec('git', gitArgs, { cwd, timeout: 5000, signal: gitAbort.signal, maxBuffer: MAX_GIT_OUTPUT })
      .then((r) => {
        const [toplevel, commonDir] = r.stdout.trim().split('\n');
        if (current() && r.code === 0 && !r.truncated && toplevel && commonDir) {
          folder = repoLabel(cwd, homedir(), toplevel, commonDir);
          requestRender();
        }
      })
      .catch(() => {});

    // Session reads walk entries and getContextUsage() walks the branch, so none run in render(): it detects
    // a new revision in constant time and shows the previous snapshot until this deferred refresh replaces it.
    const totals = new SessionTotals(sm);
    let snap = snapshot(ctx, totals);
    // Without an entry count, render() cannot see an append followed by a return to the previous leaf.
    const countable = entryCount(sm) !== undefined;
    let pending: ReturnType<typeof setImmediate> | undefined;
    let mounted: object | undefined;
    const refreshSoon = () => {
      if (pending || !mounted || !current()) return;
      pending = setImmediate(() => {
        pending = undefined;
        if (!mounted || !current()) return;
        const next = snapshot(ctx, totals);
        // Skipping an unchanged snapshot keeps the always-refresh path from re-rendering forever.
        if (sameSnapshot(next, snap)) return;
        snap = next;
        requestRender();
      });
    };

    ctx.ui.setFooter((tui, theme, data) => {
      const owner = {};
      mounted = owner;
      requestRender = () => tui.requestRender();
      // pi's getGitBranch() reads HEAD without a size or file-type check and may spawn git; readGitBranch() is
      // bounded, and render() reads this copy so no file read runs per frame. Pi's change notice comes from its own
      // cached reader, so the poll keeps the shown branch within one interval of HEAD whatever that cache holds.
      let branch = readGitBranch(cwd) ?? undefined;
      const refresh = () => {
        if (!current() || mounted !== owner) return;
        const next = readGitBranch(cwd) ?? undefined;
        if (next === branch) return;
        branch = next;
        tui.requestRender();
      };
      const unsubscribe = data.onBranchChange(refresh);
      const poll = setInterval(refresh, BRANCH_POLL_MS);
      poll.unref();
      stopPoll = () => clearInterval(poll);
      let frameKey = '',
        frameSnap: Snapshot | undefined,
        frame: string[] = [];
      let live = true;
      const host: AgentRowsHost = {
        requestRender() {
          if (live) tui.requestRender();
        },
      };
      attachedHost = host;
      pi.events.emit(AGENT_ROWS_HOST, host);

      return {
        dispose() {
          unsubscribe();
          clearInterval(poll);
          live = false;
          if (attachedHost === host) {
            attachedHost = undefined;
            pi.events.emit(AGENT_ROWS_HOST, undefined);
          }
          if (mounted !== owner) return;
          mounted = undefined;
          requestRender = () => {};
          if (pending) clearImmediate(pending);
          pending = undefined;
        },
        invalidate() {
          frameSnap = undefined;
        },
        render(width) {
          if (!countable || revisionOf(ctx) !== snap.revision) refreshSoon();
          const model = ctx.model;
          const sub = !!model && (model.provider === 'kimi-coding' || ctx.modelRegistry.isUsingOAuth(model));
          const statuses = [...data.getExtensionStatuses()];
          const providers = data.getAvailableProviderCount();
          const thinking = model?.reasoning ? pi.getThinkingLevel() : undefined;
          const shown = snap;
          const agents = agentRows(agentSource, theme);
          const key = JSON.stringify([
            width,
            model?.provider,
            model?.id,
            model?.name,
            thinking,
            sub,
            statuses,
            branch,
            providers,
            folder,
            agents,
          ]);
          if (key === frameKey && shown === frameSnap) return frame;
          frameKey = key;
          frameSnap = shown;

          const { tokens, percent, window } = shown;
          const cost = sub ? '(sub)' : shown.cost ? `$${shown.cost.toFixed(3)}` : '';
          const where: string[] = [],
            usageStatuses: string[] = [],
            others: string[] = [];
          for (const [k, v] of statuses.sort(([a], [b]) => a.localeCompare(b))) {
            const builder = themed.get(k);
            // A status set without its builder, or by another extension under the same key, shows as set.
            const status = builder?.text === v ? builder.build(theme) : v;
            const text = status.replace(/\s+/g, ' ').trim();
            if (!text) continue;
            (k.startsWith(WHERE) ? where : k.startsWith(USAGE) ? usageStatuses : others).push(text);
          }

          const name = model?.name || model?.id || 'no-model';
          const role: Record<Role, (s: string, colorKey: string) => string> = {
            plain: (s) => s,
            raw: (s) => s,
            dim: (s) => theme.fg('dim', s),
            muted: (s) => theme.fg('muted', s),
            accent: (s) => theme.fg('accent', s),
            folder: (s) => theme.fg('dim', s),
            branch: (s) => theme.fg('muted', s),
            session: (s) => theme.fg('dim', s),
            ctxSuccess: (s) => theme.fg('success', contextChip(s)),
            ctxWarning: (s) => theme.fg('warning', contextChip(s)),
            ctxError: (s) => theme.fg('error', contextChip(s)),
            model: (s) => theme.fg(modelColor(name), s),
            runModel: (s, colorKey) => theme.fg(modelColor(colorKey), s),
            thinking: (s) => theme.fg('dim', s),
          };

          const lines = layoutFooter(
            {
              folder,
              branch,
              session: shown.name,
              where,
              usage: usageStatuses,
              others,
              contextTokens: tokens,
              contextPercent: percent,
              contextWindow: window,
              stats: shown.stats,
              cost,
              provider: model && providers > 1 ? model.provider : undefined,
              model: model?.id || 'no-model',
              thinking,
              agents,
            },
            width,
            visibleWidth,
          );
          // Only a line the layout could not fit is cut, as cutting measures the styled text.
          frame = lines.map((spans: Span[]) => {
            const text = spans.map((s) => role[s.role](s.text, s.colorKey ?? s.text)).join('');
            return spans.reduce((sum, s) => sum + visibleWidth(s.text), 0) <= width ? text : closeContextChip(truncateToWidth(text, width));
          });
          return frame;
        },
      };
    });
  });
}
