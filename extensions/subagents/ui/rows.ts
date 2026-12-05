import type { Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { RunView } from '../registry.ts';
import { contextBand, contextChip } from '../../../lib/context-colors.ts';
import { MAX_MODEL_WIDTH } from '../../../lib/agent-rows.ts';
import { formatDuration } from '../../../lib/format.ts';
import { compactCount, cutToWidth, padToWidth, singleLine } from './format.ts';

export type UiTheme = Pick<Theme, 'fg'>;
type ThemeColor = Parameters<UiTheme['fg']>[0];

const ACTIVE_STATES: ReadonlySet<string> = new Set(['queued', 'starting', 'running']);

export const isActive = (run: RunView): boolean => ACTIVE_STATES.has(run.state);

/** Running or total time; undefined for a run that never started. */
export function runElapsed(run: RunView, now: number): string | undefined {
  if (run.startedAt === undefined) return undefined;
  return formatDuration((run.endedAt ?? now) - run.startedAt);
}

const ENDED_COLORS: Partial<Record<RunView['state'], ThemeColor>> = { failed: 'error', stopped: 'muted', interrupted: 'warning' };

/**
 * The status mark of a run, styled when a theme is given. With `blinkAt`, a time in milliseconds, the mark of a
 * starting or running run is dimmed during odd seconds.
 */
export function statusIcon(run: RunView, theme: UiTheme | undefined, blinkAt?: number): string {
  const fg = (color: ThemeColor, text: string) => (theme ? theme.fg(color, text) : text);
  if (run.state === 'queued') return fg('warning', '○');
  if (isActive(run)) return fg(blinkAt !== undefined && Math.floor(blinkAt / 1000) % 2 === 1 ? 'dim' : 'success', '●');
  if (run.state === 'completed') return fg('success', '✓');
  return fg(ENDED_COLORS[run.state] ?? 'error', '✗');
}

export const COLUMN_GAP = '  ';
const CONTEXT_WIDTH = 11;
export { MAX_MODEL_WIDTH };
const ELAPSED_WIDTH = 6;
/** The status mark and the space after it. */
const ICON_WIDTH = 2;

export const typeLabel = (run: RunView): string => singleLine(run.type);

export function descriptionLabel(run: RunView): string {
  const description = singleLine(run.description);
  return run.background ? `${description} (bg)` : description;
}

/** The run's model without a leading `claude-`, or `–` when it has none. */
export function modelLabel(run: RunView): string {
  return run.displayModel === undefined ? '–' : singleLine(run.displayModel).replace(/^claude-/, '');
}

export function statusLabel(run: RunView): string {
  if (run.state === 'queued') return 'queued';
  if (isActive(run)) return `${run.transcript.toolCallCount} tools`;
  return run.state === 'completed' ? 'done' : run.state;
}

/**
 * The context use of a run, right-aligned in `CONTEXT_WIDTH` cells: the chip ` <used>/<window> `, inverse video in
 * the band color of its percent, the muted count without a window, or a dim `–` without a count.
 */
function contextCell(run: RunView, theme: UiTheme | undefined): string {
  const { contextTokens: tokens, contextWindow: window } = run;
  const cell = (color: ThemeColor, text: string, style: (text: string) => string = (s) => s) => {
    // A child reports its context window, so a count can outgrow the column; every row is measured with its width.
    // The text is cut before it is styled, so a cut chip still ends its inverse video.
    const width = visibleWidth(text);
    const fitted = width > CONTEXT_WIDTH ? truncateToWidth(text, CONTEXT_WIDTH) : text;
    const pad = ' '.repeat(Math.max(0, CONTEXT_WIDTH - visibleWidth(fitted)));
    return pad + (theme ? theme.fg(color, style(fitted)) : fitted);
  };
  if (tokens === undefined) return cell('dim', '–');
  if (!window) return cell('muted', compactCount(tokens));
  const percent = Math.max(0, Math.min(100, (tokens / window) * 100));
  return cell(contextBand(percent), ` ${compactCount(tokens)}/${compactCount(window)} `, contextChip);
}

/** The model column width for `runs`: their widest model label, at most `MAX_MODEL_WIDTH` cells. */
export function modelColumnWidth(runs: readonly RunView[]): number {
  return runs.reduce((widest, run) => Math.max(widest, modelCellWidth(run)), 0);
}

/** The cells the model label of `run` takes in the model column, at most `MAX_MODEL_WIDTH`. */
export function modelCellWidth(run: RunView): number {
  return Math.min(MAX_MODEL_WIDTH, visibleWidth(modelLabel(run)));
}

/** Widths, in terminal cells, of the columns whose width depends on the listed runs. */
export interface RowColumns {
  type: number;
  model: number;
  description: number;
  status: number;
}

/**
 * `columns` shrunk so that a row takes at most `room` cells: the description gives way first, then the model, so the
 * status, context and elapsed cells to their right stay in view.
 */
export function fitColumns(columns: RowColumns, room: number): RowColumns {
  const fixed = ICON_WIDTH + columns.type + columns.status + CONTEXT_WIDTH + ELAPSED_WIDTH + 5 * COLUMN_GAP.length;
  const model = Math.min(columns.model, Math.max(0, room - fixed));
  return { ...columns, model, description: Math.min(columns.description, Math.max(0, room - fixed - model)) };
}

export interface RunRowOptions {
  columns: RowColumns;
  now: number;
  /** Absent for plain text without escape sequences. */
  theme?: UiTheme;
  /** Passed to `statusIcon`. */
  blinkAt?: number;
  /** The color of the `queued` status; `muted`, as every other status, by default. */
  queuedColor?: ThemeColor;
  /** Styles the padded description cell. */
  styleDescription?: (cell: string) => string;
}

/** A styled line with the terminal cells it takes. */
export interface Line {
  text: string;
  width: number;
}

/** The line's text, cut when it takes more than `width` cells. */
export function clipLine(line: Line, width: number): string {
  return line.width <= width ? line.text : truncateToWidth(line.text, width);
}

/** The columns the widget and the panel share: `<icon> <type>  <model>  <description>  <status>  <context>  <elapsed>`. */
export function runRow(run: RunView, options: RunRowOptions): Line {
  const { columns, now, theme, styleDescription } = options;
  const fg = (color: ThemeColor, text: string) => (theme ? theme.fg(color, text) : text);
  // Cells are cut, padded and measured as plain text and styled afterwards, so escape sequences never count as cells.
  const type = padToWidth(typeLabel(run), columns.type);
  const model = padToWidth(cutToWidth(modelLabel(run), columns.model), columns.model);
  const description = padToWidth(truncateToWidth(descriptionLabel(run), columns.description), columns.description);
  const status = padToWidth(statusLabel(run), columns.status);
  const elapsed = (runElapsed(run, now) ?? '').padStart(ELAPSED_WIDTH);
  const statusColor = (run.state === 'queued' && options.queuedColor) || 'muted';
  const text = [
    `${statusIcon(run, theme, options.blinkAt)} ${fg('accent', type)}`,
    run.displayModel === undefined ? fg('dim', model) : model,
    styleDescription ? styleDescription(description) : description,
    fg(statusColor, status),
    contextCell(run, theme),
    fg('muted', elapsed),
  ].join(COLUMN_GAP);
  const cells = [type, model, description, status, elapsed].reduce((sum, cell) => sum + visibleWidth(cell), 0);
  return { text, width: ICON_WIDTH + cells + CONTEXT_WIDTH + 5 * COLUMN_GAP.length };
}
