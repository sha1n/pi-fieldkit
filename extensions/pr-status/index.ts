import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { parseColor } from '@earendil-works/pi-tui';
import { hyperlink } from '../../lib/terminal.ts';
import { THEMED_STATUS, type ThemedStatus } from '../../lib/themed-status.ts';
import { detectRemotes, findGitDir, readHead, type Detection } from './repo.ts';
import { linksAllowed, MERGED_PURPLE, PR_FIELDS, prLabel, prPage, type Pr, type PrColor } from './status.ts';

// The `where:` prefix places the status next to the branch in the footer extension.
const STATUS_KEY = 'where:pr-status';
// gh runs at most once per branch in this window; CI results and reviews change without any agent activity.
const FRESH_MS = 60_000;
// gh's JSON for one PR stays far below this even with hundreds of checks.
const MAX_GH_OUTPUT = 1024 * 1024;
const UNPUBLISHED = Symbol('unpublished');

/** What the badge needs from a PR; undefined when the branch has no PR or gh failed. */
type View = { color: PrColor; text: string; url: string | undefined } | undefined;

/** A checkout gh can resolve PRs in. */
type Checkout = { gitDir: string; detection: Detection };

type Session = {
  ctx: ExtensionContext;
  abort: AbortController;
  // Decided once per session: the checkout gh can resolve PRs in, else undefined.
  checkout: Promise<Checkout | undefined>;
  // When gh last ran for each HEAD ref, whether or not its result was kept.
  attempts: Map<string, number>;
  // Kept results by HEAD ref, with when the fetch that produced each started; a result expires a window after that,
  // whenever its ref was last charged.
  views: Map<string, { view: View; at: number }>;
  timer?: ReturnType<typeof setTimeout>;
  published: string | undefined | typeof UNPUBLISHED;
};

export default function (pi: ExtensionAPI) {
  createPrStatus(pi);
}

/**
 * Registers the extension's handlers. `whenIdle` resolves once no refresh is running or queued; a refresh that changes
 * nothing is otherwise unobservable.
 */
export function createPrStatus(pi: ExtensionAPI): { whenIdle(): Promise<void> } {
  let running: Promise<void> | undefined;
  // Latest refresh requested while one was in flight; it runs once that one settles.
  let pending: Session | undefined;
  // The live session; a refresh that outlives its session must not touch that session's ctx.
  let session: Session | undefined;

  function refresh(s: Session) {
    pending = s;
    running ??= drain();
  }

  async function drain() {
    // Yields first so `running` is assigned before the loop can finish and clear it.
    await undefined;
    while (pending) {
      const next = pending;
      pending = undefined;
      if (next !== session) continue;
      try {
        await check(next);
      } catch {
        // pi invalidates ctx on session replacement or reload, possibly before session_shutdown reaches us.
      }
    }
    running = undefined;
  }

  async function detect(cwd: string, signal: AbortSignal): Promise<Checkout | undefined> {
    const gitDir = await findGitDir(cwd);
    if (!gitDir) return undefined;
    const detection = await detectRemotes(cwd, pi.exec.bind(pi), process.env, signal);
    return detection.repos.length > 0 ? { gitDir, detection } : undefined;
  }

  async function check(s: Session) {
    const checkout = await s.checkout;
    if (!checkout || s !== session) return;
    const { gitDir } = checkout;
    const head = await readHead(gitDir);
    if (s !== session) return;
    const ref = head?.ref ?? '';
    const now = Date.now();
    prune(s, now);
    const attempted = s.attempts.get(ref);
    if (attempted !== undefined) {
      const cached = s.views.get(ref);
      // A recharged branch's result expires before its cooldown ends; the earlier wake-up only clears the badge.
      schedule(s, Math.min(attempted, cached?.at ?? attempted) + FRESH_MS - now);
      // A missing view means the attempt was discarded or its result expired; showing nothing beats a stale or
      // another branch's PR.
      publish(s, cached?.view);
      return;
    }
    s.attempts.set(ref, now);
    schedule(s, FRESH_MS);
    const view = await fetchView(s, checkout.detection);
    if (s !== session) return;
    // gh resolves whichever branch is checked out when it reads HEAD; any checkout in between, even back to the same
    // branch, makes the result unattributable. gh may have queried the new branch, so that branch is charged too.
    const after = await readHead(gitDir);
    if (s !== session) return;
    if (after?.stamp !== head?.stamp) {
      s.attempts.set(after?.ref ?? '', Date.now());
      pending ??= s;
      return;
    }
    s.views.set(ref, { view, at: now });
    publish(s, view);
  }

  function prune(s: Session, now: number) {
    for (const [ref, at] of s.attempts) if (now - at >= FRESH_MS) s.attempts.delete(ref);
    for (const [ref, { at }] of s.views) if (now - at >= FRESH_MS) s.views.delete(ref);
  }

  async function fetchView(s: Session, detection: Detection): Promise<View> {
    try {
      const r = await pi.exec('gh', ['pr', 'view', '--json', PR_FIELDS], {
        cwd: s.ctx.cwd,
        timeout: 10_000,
        signal: s.abort.signal,
        maxBuffer: MAX_GH_OUTPUT,
      });
      // A nonzero exit covers no PR for the branch, no gh, no auth, truncated output, and an abort.
      if (r.code !== 0) return undefined;
      const pr = JSON.parse(r.stdout) as Pr;
      const badge = prLabel(pr);
      if (!badge) return undefined;
      // Only a remote's own repository page is linked; a `gh repo set-default` repository that is not a remote is not.
      const page = prPage(pr);
      const linked = page !== undefined && detection.identities.has(`${page.host}/${page.owner.toLowerCase()}/${page.name.toLowerCase()}`);
      return { ...badge, url: linked ? pr.url : undefined };
    } catch {
      return undefined;
    }
  }

  function schedule(s: Session, delay: number) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => refresh(s), Math.max(0, delay));
  }

  function publish(s: Session, view: View) {
    const text = view && render(s.ctx.ui.theme, view);
    if (text === s.published) return;
    if (view && text !== undefined) {
      const status: ThemedStatus = { key: STATUS_KEY, text, build: (theme) => render(theme, view) };
      pi.events.emit(THEMED_STATUS, status);
    }
    s.ctx.ui.setStatus(STATUS_KEY, text);
    s.published = text;
  }

  function render(theme: Theme, view: NonNullable<View>) {
    const label =
      view.color === 'merged'
        ? theme.style(view.text, { fg: parseColor(MERGED_PURPLE[theme.appearance]) })
        : theme.fg(view.color, view.text);
    return view.url !== undefined && linksAllowed(process.env, process.stdout.isTTY === true) ? hyperlink(label, view.url) : label;
  }

  function end() {
    if (!session) return;
    clearTimeout(session.timer);
    session.abort.abort();
    session = undefined;
    pending = undefined;
  }

  pi.on('session_start', (_event, ctx) => {
    if (!ctx.hasUI) return;
    end();
    const abort = new AbortController();
    session = {
      ctx,
      abort,
      checkout: detect(ctx.cwd, abort.signal).catch(() => undefined),
      attempts: new Map(),
      views: new Map(),
      published: UNPUBLISHED,
    };
    refresh(session);
  });

  // The agent may have switched branches; on the same branch the freshness window still applies.
  pi.on('agent_settled', (_event, ctx) => {
    if (ctx.hasUI && session) refresh(session);
  });

  pi.on('session_shutdown', end);

  return {
    async whenIdle() {
      while (running) await running;
    },
  };
}
