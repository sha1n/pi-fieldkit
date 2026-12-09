import { compactCount } from '../../lib/format.ts';
import { singleLine } from '../../lib/terminal.ts';

/** Budget of a run's text in a tool result or background notification sent to the model. */
export const MAX_OUTPUT_BYTES = 16 * 1024;
export const MAX_OUTPUT_LINES = 500;

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';

export interface RunSummary {
  agentId: string;
  type: string;
  description: string;
  status: RunStatus;
  turns: number;
  tokens: number;
  /** Dollars. */
  cost: number;
  /** Last assistant text of the run. */
  finalText: string;
  sessionFile: string;
  /** Why a failed or stopped run ended. */
  reason?: string;
  stderrTail?: string;
}

export interface RunResultText {
  text: string;
  isError: boolean;
}

export interface TruncatedText {
  text: string;
  truncated: boolean;
}

export interface RunResultOptions {
  /** The call asked for a background run in a mode that cannot deliver notifications. */
  backgroundIgnored?: boolean;
  /** A first paragraph placed before the result, counted against the output limits. */
  headline?: string;
}

/** Shared by the failure reason and the stderr tail; the last assistant text gets the rest of the budget. */
const DIAGNOSTIC_BYTES = MAX_OUTPUT_BYTES / 2;
const DIAGNOSTIC_LINES = MAX_OUTPUT_LINES / 2;
export const TYPE_BYTES = 128;
const TRANSCRIPT_BYTES = 1024;
const BASENAME_BYTES = 256;
export const DESCRIPTION_BYTES = 1024;
const DESCRIPTION_LINES = 20;
const ELLIPSIS = ' […]';
const REASON_CLIPPED = '\n[… middle of the reason omitted …]\n';
const STDERR_LABEL = 'stderr (tail):\n';
const STDERR_CLIPPED_LABEL = 'stderr (tail, earlier output omitted):\n';

const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');
const lineCount = (s: string) => s.split('\n').length;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeXml(text: string): string {
  return text.replace(/[&<>]/g, (c) => XML_ESCAPES[c]);
}

/** A text encoding whose size is the sum of the sizes of its encoded code points. */
interface Encoding {
  encode: (text: string) => string;
  /** UTF-8 bytes of one encoded code point. */
  size: (ch: string) => number;
}

function codePointBytes(ch: string): number {
  const cp = ch.codePointAt(0)!;
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

const plain: Encoding = { encode: (text) => text, size: codePointBytes };
const xml: Encoding = { encode: escapeXml, size: (ch) => XML_ESCAPES[ch]?.length ?? codePointBytes(ch) };

interface Limits {
  bytes: number;
  lines: number;
}

/**
 * Walks the encoded code points of `text` until they exceed `outer`. `fits` is whether all of
 * them fit; `cut` is the length of the longest prefix within `inner`, which is at most `outer`.
 */
function measure(
  text: string,
  outer: Limits,
  inner: Limits,
  encoding: Encoding,
): { fits: boolean; cut: number; bytes: number; lines: number } {
  let bytes = 0;
  let lines = 1;
  let end = 0;
  let cut = 0;
  let inside = inner.bytes >= 0 && inner.lines >= 1;
  for (const ch of text) {
    const size = encoding.size(ch);
    if (ch === '\n') lines++;
    if (bytes + size > outer.bytes || lines > outer.lines) return { fits: false, cut, bytes, lines };
    bytes += size;
    end += ch.length;
    inside &&= bytes <= inner.bytes && lines <= inner.lines;
    if (inside) cut = end;
  }
  return { fits: outer.bytes >= 0 && outer.lines >= 1, cut, bytes, lines };
}

/** Longest whole-code-point prefix whose encoded form fits both limits. */
function takeHead(text: string, maxBytes: number, maxLines: number, encoding: Encoding): string {
  const limits = { bytes: maxBytes, lines: maxLines };
  return text.slice(0, measure(text, limits, limits, encoding).cut);
}

/** Longest whole-code-point suffix whose encoded form fits both limits. */
function takeTail(text: string, maxBytes: number, maxLines: number, encoding: Encoding): string {
  let bytes = 0;
  let lines = 1;
  let start = text.length;
  while (start > 0) {
    const low = text.charCodeAt(start - 1);
    const pair = start > 1 && low >= 0xdc00 && low <= 0xdfff && (text.charCodeAt(start - 2) & 0xfc00) === 0xd800;
    const ch = text.slice(pair ? start - 2 : start - 1, start);
    if (ch === '\n') lines++;
    const size = encoding.size(ch);
    if (bytes + size > maxBytes || lines > maxLines) break;
    bytes += size;
    start -= ch.length;
  }
  return text.slice(start);
}

/**
 * UTF-8 bytes and lines of the encoded `text`, without building it. Each is exact up to its
 * limit and stops counting once it exceeds it.
 */
function cappedSize(text: string, limits: Limits, encoding: Encoding): Limits {
  let bytes = 0;
  for (const ch of text) {
    bytes += encoding.size(ch);
    if (bytes > limits.bytes) break;
  }
  let lines = 1;
  let at = -1;
  while (lines <= limits.lines) {
    at = text.indexOf('\n', at + 1);
    if (at === -1) break;
    lines++;
  }
  return { bytes, lines };
}

/** Whether the encoded `text` fits both limits, read no further than the limits. */
function fits(text: string, maxBytes: number, maxLines: number, encoding: Encoding): boolean {
  const limits = { bytes: maxBytes, lines: maxLines };
  return measure(text, limits, limits, encoding).fits;
}

/**
 * Encodes `text` and bounds the encoded result to the limits. A truncated result keeps the
 * start and ends with `marker`, which is encoded too and counted against the limits.
 */
function fitHead(text: string, maxBytes: number, maxLines: number, marker: string, encoding: Encoding = plain): TruncatedText {
  const outer = { bytes: maxBytes, lines: maxLines };
  const clamped = { bytes: Math.max(0, maxBytes), lines: Math.max(1, maxLines) };
  const suffix = measure(marker, clamped, clamped, encoding);
  if (!suffix.fits || maxBytes < 0 || maxLines < 1) {
    if (measure(text, outer, outer, encoding).fits) return { text: encoding.encode(text).toWellFormed(), truncated: false };
    return { text: encoding.encode(marker.slice(0, suffix.cut)).toWellFormed(), truncated: true };
  }
  const inner = { bytes: maxBytes - suffix.bytes, lines: maxLines - suffix.lines + 1 };
  const { fits, cut } = measure(text, outer, inner, encoding);
  if (fits) return { text: encoding.encode(text).toWellFormed(), truncated: false };
  return { text: (encoding.encode(text.slice(0, cut)) + encoding.encode(marker)).toWellFormed(), truncated: true };
}

/** Renders untrusted text on one line, clipped to `maxBytes` UTF-8 bytes on a code point boundary and marked when clipped. */
export function fitSingleLine(text: string, maxBytes: number): string {
  return fitHead(singleLine(text), maxBytes, 1, ELLIPSIS).text;
}

/**
 * Encodes `text` and bounds it to the limits. A clipped result keeps the start, where the
 * causal error usually is, and the end, joined by `marker`.
 */
function fitHeadTail(text: string, maxBytes: number, maxLines: number, marker: string, encoding: Encoding): string {
  if (fits(text, maxBytes, maxLines, encoding)) return encoding.encode(text).toWellFormed();
  const encodedMarker = encoding.encode(marker);
  const bytes = maxBytes - byteLength(encodedMarker);
  const lines = maxLines - lineCount(marker) + 2;
  if (bytes < 2 || lines < 2) return fitHead(text, maxBytes, maxLines, ELLIPSIS, encoding).text;
  const head = takeHead(text, Math.floor(bytes / 2), Math.ceil(lines / 2), encoding);
  const encodedHead = encoding.encode(head);
  const tail = takeTail(text.slice(head.length), bytes - byteLength(encodedHead), lines - lineCount(head), encoding);
  return (encodedHead + encodedMarker + encoding.encode(tail)).toWellFormed();
}

/** Encodes a stderr tail under a label, keeping its end; a clipped tail gets a label that says so. */
function fitStderr(text: string, maxBytes: number, maxLines: number, encoding: Encoding): string {
  const labelBytes = byteLength(STDERR_LABEL);
  const labelLines = lineCount(STDERR_LABEL);
  if (fits(text, maxBytes - labelBytes, maxLines - labelLines + 1, encoding)) return (STDERR_LABEL + encoding.encode(text)).toWellFormed();
  const label = STDERR_CLIPPED_LABEL;
  const tail = takeTail(text, Math.max(0, maxBytes - byteLength(label)), Math.max(1, maxLines - lineCount(label) + 1), encoding);
  return (label + encoding.encode(tail)).toWellFormed();
}

/** Splits `total` between two parts that need `a` and `b`, giving either's unused half to the other. */
function share(total: number, a: number, b: number): [number, number] {
  const half = Math.floor(total / 2);
  if (a <= half) return [a, total - a];
  if (b <= total - half) return [total - b, b];
  return [half, total - half];
}

/**
 * The failure reason and the stderr tail, encoded, within DIAGNOSTIC_BYTES and DIAGNOSTIC_LINES.
 * Neither may be in the session file, so a clipped one is marked instead of pointing there.
 */
function diagnostics(reason: string, stderrTail: string, encoding: Encoding): { reason: string; stderr: string } {
  // `share` needs each size exactly only up to the total; any larger size splits the same way.
  const limits = { bytes: DIAGNOSTIC_BYTES, lines: DIAGNOSTIC_LINES };
  const reasonSize = cappedSize(reason, limits, encoding);
  const stderrSize = cappedSize(stderrTail, limits, encoding);
  const stderrBytes = stderrTail ? byteLength(STDERR_LABEL) + stderrSize.bytes : 0;
  const stderrLines = stderrTail ? stderrSize.lines + 1 : 0;
  const [reasonBytes, stderrBudget] = share(DIAGNOSTIC_BYTES, reasonSize.bytes, stderrBytes);
  const [reasonLines, stderrLineBudget] = share(DIAGNOSTIC_LINES, reasonSize.lines, stderrLines);
  return {
    reason: reason ? fitHeadTail(reason, reasonBytes, reasonLines, REASON_CLIPPED, encoding) : '',
    stderr: stderrTail ? fitStderr(stderrTail, stderrBudget, stderrLineBudget, encoding) : '',
  };
}

/** The agent type as shown to the model, cut to a bounded length. */
export function formatAgentType(type: string): string {
  return fitHead(type, TYPE_BYTES, 1, ELLIPSIS).text;
}

function xmlAgentType(type: string): string {
  return fitHead(type, TYPE_BYTES, 1, ELLIPSIS, xml).text;
}

/**
 * The session file path, or, when its encoded form is too long or spans lines, its basename
 * qualified by the agent id, which still names the transcript unambiguously.
 */
function transcriptReference(summary: RunSummary, encoding: Encoding = plain): string {
  const path = summary.sessionFile;
  if (fits(path, TRANSCRIPT_BYTES, 1, encoding)) return path;
  const basename = takeHead(path.slice(path.lastIndexOf('/') + 1), BASENAME_BYTES, 1, encoding);
  return `${basename} of agent ${summary.agentId} (path too long to show)`;
}

/** `reference` names the session file; empty when the run has none. */
function truncationNotice(reference: string): string {
  const head = `\n\n[Output truncated at ${MAX_OUTPUT_BYTES / 1024} KiB / ${MAX_OUTPUT_LINES} lines.] `;
  if (reference === '') return `${head}The agent has no session file, so the full output is not available.`;
  return `${head}Full output is in the session file: ${reference}`;
}

/**
 * Bounds model-facing text to MAX_OUTPUT_BYTES and MAX_OUTPUT_LINES, keeping the start. Truncated text ends with the
 * path of the session file that holds it all, or, when `sessionFile` is empty, says the full output is not available.
 */
export function truncateOutput(text: string, sessionFile: string): TruncatedText {
  return fitHead(text, MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, truncationNotice(sessionFile));
}

/** Bounds model-facing text to MAX_OUTPUT_BYTES and MAX_OUTPUT_LINES, keeping the start; clipped text ends with ` […]`. */
export function fitOutput(text: string): string {
  return fitHead(text, MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, ELLIPSIS).text;
}

/** `14 turns, 81k tokens, $0.21` */
export function formatUsage(usage: { turns: number; tokens: number; cost: number }): string {
  return `${plural(usage.turns, 'turn')}, ${compactCount(usage.tokens)} tokens, $${usage.cost.toFixed(2)}`;
}

function idLine(s: RunSummary): string {
  return `agent_id: ${s.agentId} (${formatAgentType(s.type)}, ${s.status}, ${plural(s.turns, 'turn')}). Use SendMessage with this id to continue this agent.`;
}

/** Byte and line budget left for one section joined by `\n\n` to the rendered `others`. */
function remaining(others: string[]): { bytes: number; lines: number } {
  const rest = others.join('\n\n');
  return {
    bytes: MAX_OUTPUT_BYTES - byteLength(rest) - 2,
    lines: MAX_OUTPUT_LINES - lineCount(rest) - 1,
  };
}

const BACKGROUND_IGNORED_NOTE =
  'Note: run_in_background was ignored because pi runs in print or JSON mode; the agent ran in the foreground.';

/**
 * Tool result text for a foreground `Agent` or `SendMessage` run that has ended: an optional headline, a line naming
 * the run, the child's answer or failure diagnostics XML-escaped in one `<result>` element, an optional note, and the
 * agent id footer.
 */
export function formatRunResult(summary: RunSummary, options: RunResultOptions = {}): RunResultText {
  const footer = idLine(summary);
  const notice = truncationNotice(transcriptReference(summary, xml));
  const note = options.backgroundIgnored ? BACKGROUND_IGNORED_NOTE : '';
  const headline = options.headline ?? '';
  const attribution = `Result of agent ${summary.agentId} (${formatAgentType(summary.type)}):`;
  const frame = (content: string) => `${attribution}\n<result>\n${content}\n</result>`;
  const empty = frame('');
  const frameBytes = byteLength(empty);
  const frameLines = lineCount(empty) - 1;
  const compose = (framed: string) => [headline, framed, note, footer].filter(Boolean).join('\n\n');
  if (summary.status === 'completed') {
    const budget = remaining([headline, note, footer].filter(Boolean));
    const body = fitHead(summary.finalText, budget.bytes - frameBytes, budget.lines - frameLines, notice, xml).text;
    return { text: compose(frame(body)), isError: false };
  }

  const { reason, stderr } = diagnostics(summary.reason || `Agent ${summary.status}.`, summary.stderrTail ?? '', xml);
  let finalSection = '';
  if (summary.finalText) {
    const label = 'Last assistant text:\n';
    const budget = remaining([headline, frame([reason, stderr].filter(Boolean).join('\n\n')), note, footer].filter(Boolean));
    finalSection = label + fitHead(summary.finalText, budget.bytes - byteLength(label), budget.lines - 1, notice, xml).text;
  }
  return { text: compose(frame([reason, finalSection, stderr].filter(Boolean).join('\n\n'))), isError: true };
}

/** Tool result text for an `Agent` call that started a background run. */
export function formatBackgroundStarted(run: { agentId: string; type: string }): string {
  return `Started agent ${run.agentId} (${formatAgentType(run.type)}) in the background. A notification will arrive when it finishes; do not wait or poll.`;
}

/** Message content announcing the end of a background run to the main agent. */
export function formatNotification(summary: RunSummary): string {
  const failure =
    summary.status === 'completed' ? { reason: '', stderr: '' } : diagnostics(summary.reason ?? '', summary.stderrTail ?? '', xml);
  const description = fitHead(summary.description, DESCRIPTION_BYTES, DESCRIPTION_LINES, ELLIPSIS, xml).text;
  const transcript = transcriptReference(summary, xml);
  const render = (finalText: string) =>
    [
      '<task-notification>',
      `<agent_id>${escapeXml(summary.agentId)}</agent_id>`,
      `<type>${xmlAgentType(summary.type)}</type>`,
      `<description>${description}</description>`,
      `<status>${summary.status}</status>`,
      `<result>${[failure.reason, finalText, failure.stderr].filter(Boolean).join('\n\n')}</result>`,
      `<usage>${formatUsage(summary)}</usage>`,
      ...(transcript === '' ? [] : [`<transcript>${escapeXml(transcript)}</transcript>`]),
      '</task-notification>',
    ].join('\n');
  if (!summary.finalText) return render('');
  // A one-byte placeholder keeps the separators around the final text in the measured skeleton.
  const skeleton = render('\0');
  const finalText = fitHead(
    summary.finalText,
    MAX_OUTPUT_BYTES - byteLength(skeleton) + 1,
    MAX_OUTPUT_LINES - lineCount(skeleton) + 1,
    truncationNotice(transcript),
    xml,
  ).text;
  return render(finalText);
}
