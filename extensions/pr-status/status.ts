import type { ThemeAppearance } from '@earendil-works/pi-coding-agent';
import { stripControlChars } from '../../lib/terminal.ts';

export type Check = {
  __typename: string;
  status?: string;
  conclusion?: string;
  state?: string;
  name?: string;
  workflowName?: string;
  context?: string;
  startedAt?: string;
};

export type Pr = {
  number: number;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  reviewDecision: string;
  mergeable: string;
  // gh emits null for a PR with zero commits.
  statusCheckRollup: Check[] | null;
};

/** A theme token, or `merged` for {@link MERGED_PURPLE}. */
export type PrColor = 'dim' | 'merged' | 'success' | 'warning' | 'error';

// No theme token is purple everywhere: the system theme takes `accent` from the terminal's magenta, often pink.
export const MERGED_PURPLE: Record<ThemeAppearance, string> = { dark: '#a371f7', light: '#8250df' };

export const PR_FIELDS = 'number,url,state,isDraft,reviewDecision,mergeable,statusCheckRollup';

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PENDING = new Set(['PENDING', 'EXPECTED']);

// A CheckRun reports a conclusion only once completed; a StatusContext has a single state.
function result(check: Check): string | undefined {
  if (check.__typename === 'CheckRun') return check.status === 'COMPLETED' ? check.conclusion : 'PENDING';
  return check.state;
}

// Workflows may reuse a job name, so a CheckRun is identified by workflow and name. A check without an identity
// cannot be matched to its re-runs and counts on its own.
function identity(check: Check, index: number): string {
  if (check.__typename === 'CheckRun' && check.name) return `CheckRun\0${check.workflowName ?? ''}\0${check.name}`;
  if (check.__typename === 'StatusContext' && check.context) return `StatusContext\0${check.context}`;
  return `#${index}`;
}

// gh reports a run that has not started without a time or with the zero time (0001-01-01); such a run was queued
// after any run that has started, so it is the newest.
function startTime(check: Check): number {
  const time = Date.parse(check.startedAt ?? '');
  return Number.isFinite(time) && time > 0 ? time : Infinity;
}

function severity(r: string | undefined): number {
  if (r && FAILED.has(r)) return 2;
  return r && PENDING.has(r) ? 1 : 0;
}

// gh lists every run of a check on the head commit, including runs superseded by a re-run; GitHub counts only the
// latest. Runs that started at the same time are ordered by severity, so the outcome never depends on list order.
function latestResults(checks: Check[]): (string | undefined)[] {
  const latest = new Map<string, { time: number; result: string | undefined }>();
  checks.forEach((check, index) => {
    const key = identity(check, index);
    const candidate = { time: startTime(check), result: result(check) };
    const current = latest.get(key);
    if (
      !current ||
      candidate.time > current.time ||
      (candidate.time === current.time && severity(candidate.result) > severity(current.result))
    ) {
      latest.set(key, candidate);
    }
  });
  return [...latest.values()].map((run) => run.result);
}

export function prColor(pr: Pr): PrColor {
  if (pr.state === 'MERGED') return 'merged';
  if (pr.state === 'CLOSED') return 'error';
  if (pr.isDraft) return 'dim';
  if (pr.reviewDecision === 'CHANGES_REQUESTED' || pr.mergeable === 'CONFLICTING') return 'error';
  let pending = pr.reviewDecision === 'REVIEW_REQUIRED';
  for (const r of latestResults(Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [])) {
    if (r && FAILED.has(r)) return 'error';
    if (r && PENDING.has(r)) pending = true;
  }
  return pending ? 'warning' : 'success';
}

/** Returns `url` if it is safe to embed in an OSC 8 hyperlink: an https URL without control characters. */
export function prLinkTarget(url: unknown): string | undefined {
  if (typeof url !== 'string' || stripControlChars(url) !== url) return undefined;
  try {
    return new URL(url).protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Decides whether to emit the OSC 8 link. Unlike pi-tui's detection, this defaults to on: the label reads the same
 * where the link is unsupported, and the client terminal cannot be identified over SSH.
 * `PI_HYPERLINKS=1|0` forces the decision.
 */
export function linksAllowed(env: Record<string, string | undefined>, isTTY: boolean): boolean {
  if (env.PI_HYPERLINKS === '1') return true;
  if (env.PI_HYPERLINKS === '0' || !isTTY) return false;
  const term = env.TERM ?? '';
  if (term === '' || term === 'dumb') return false;
  // GNU screen does not forward OSC 8; tmux sets TERM=screen* too but does.
  return !(term.startsWith('screen') && !env.TMUX);
}

// The symbol carries the state where color alone does not: color blindness, monochrome themes.
const SYMBOLS: Record<PrColor, string> = { success: '●', warning: '◐', error: '✗', dim: '○', merged: '◆' };
// A closed PR shares red with a failing one.
const CLOSED_SYMBOL = '⊘';

/** Returns undefined when `pr.number` is not a positive safe integer, as untrusted JSON may carry anything. */
export function prLabel(pr: Pr): { color: PrColor; text: string } | undefined {
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) return undefined;
  const color = prColor(pr);
  const symbol = pr.state === 'CLOSED' ? CLOSED_SYMBOL : SYMBOLS[color];
  return { color, text: `${symbol} PR #${pr.number}` };
}
