import { visibleWidth, type Component } from '@earendil-works/pi-tui';
import type { AgentRows } from '../../../lib/agent-rows.ts';
import type { RunView } from '../registry.ts';
import { singleLine } from './format.ts';
import {
  clipLine,
  descriptionLabel,
  fitColumns,
  isActive,
  modelColumnWidth,
  runElapsed,
  runRow,
  statusIcon,
  statusLabel,
  typeLabel,
  type Line,
  type RowColumns,
  type UiTheme,
} from './rows.ts';

export { statusIcon } from './rows.ts';

export const AGENTS_WIDGET_KEY = 'subagents';
export const WIDGET_MAX_ROWS = 5;
export const WIDGET_RECENT_MS = 30_000;

/** Whether a run ended within `WIDGET_RECENT_MS` before `now`; an end time after `now` is not recent. */
export const endedRecently = (run: RunView, now: number): boolean =>
  run.endedAt !== undefined && now >= run.endedAt && now - run.endedAt < WIDGET_RECENT_MS;

export interface WidgetLinesOptions {
  now: number;
  /** The panel shortcut hint, such as `ctrl+alt+a agents`; omitted when no shortcut is bound. */
  hint?: string;
  /** Absent in RPC mode, where lines are sent unstyled. */
  theme?: UiTheme;
  /** Terminal cells a row may take; the description column shrinks to fit. Absent in RPC mode, where nothing is cut. */
  width?: number;
}

/** An ended run whose process may still be alive; it keeps its slot, so it stays shown. */
const isLingering = (run: RunView): boolean => !isActive(run) && run.lingeringPids !== undefined;

function shownRuns(runs: readonly RunView[], now: number): RunView[] {
  const active = runs.filter(isActive);
  const recent = runs.filter((run) => !isActive(run) && (isLingering(run) || endedRecently(run, now)));
  return [...active, ...recent];
}

/** The rows the widget shows, at most `WIDGET_MAX_ROWS`, and how many more runs it would show. */
export interface RunSelection {
  readonly runs: readonly RunView[];
  readonly hidden: number;
}

/** Active runs, then recently ended and lingering ones, cut to `WIDGET_MAX_ROWS`. */
export function selectRuns(runs: readonly RunView[], now: number): RunSelection {
  const shown = shownRuns(runs, now);
  return { runs: shown.slice(0, WIDGET_MAX_ROWS), hidden: Math.max(0, shown.length - WIDGET_MAX_ROWS) };
}

const ROW_INDENT = ' ';
const HINT_GAP = '    ';

const widest = (rows: readonly RunView[], label: (run: RunView) => string): number =>
  Math.max(...rows.map((run) => visibleWidth(label(run))));

function layout(runs: readonly RunView[], options: WidgetLinesOptions): Line[] | undefined {
  const { now, hint, theme, width } = options;
  const fg = (color: Parameters<UiTheme['fg']>[0], text: string) => (theme ? theme.fg(color, text) : text);
  const { runs: rows, hidden } = selectRuns(runs, now);
  if (rows.length === 0) return undefined;
  const natural: RowColumns = {
    type: widest(rows, typeLabel),
    model: modelColumnWidth(rows),
    description: widest(rows, descriptionLabel),
    status: widest(rows, statusLabel),
  };
  const notes = rows.map((run) =>
    isLingering(run) ? `  process ${run.lingeringPids!.join(', ')} may still be alive, holding its slot` : '',
  );
  const noteWidth = Math.max(...notes.map((note) => note.length));
  const columns = width === undefined ? natural : fitColumns(natural, width - ROW_INDENT.length - noteWidth);
  const lines = rows.map((run, i) => {
    const row = runRow(run, { columns, now, theme, blinkAt: now });
    return { text: ROW_INDENT + row.text + fg('muted', notes[i]!), width: ROW_INDENT.length + row.width + notes[i]!.length };
  });
  if (hidden > 0) {
    const more = ` +${hidden} more`;
    lines.push({ text: fg('muted', more), width: more.length });
  }
  const last = lines[lines.length - 1]!;
  const hintWidth = hint ? HINT_GAP.length + visibleWidth(hint) : 0;
  // A hint cut at the width would end in an ellipsis over the row's last column, so it is left out instead.
  if (hint && (width === undefined || last.width + hintWidth <= width)) {
    last.text += HINT_GAP + fg('dim', hint);
    last.width += hintWidth;
  }
  return lines;
}

/** The widget lines, or undefined when the widget is hidden. */
export function widgetLines(runs: readonly RunView[], options: WidgetLinesOptions): string[] | undefined {
  return layout(runs, options)?.map((line) => line.text);
}

/** The runs the widget would show, as rows for the footer to draw. */
export function agentRows(runs: readonly RunView[], options: AgentRowsOptions): AgentRows {
  return selectionRows(selectRuns(runs, options.now), options);
}

export interface AgentRowsOptions {
  now: number;
  hint?: string;
  theme?: UiTheme;
  /** The run the keyboard selection is on, whose row is marked `selected`. */
  selectedId?: string;
}

/** `selection` as rows for the footer to draw; `options.now` must fall in the window `selection` was made for. */
export function selectionRows(selection: RunSelection, options: AgentRowsOptions): AgentRows {
  const { now, hint, theme, selectedId } = options;
  const rows = selection.runs.map((run) => ({
    mark: statusIcon(run, theme, now),
    type: typeLabel(run),
    description: descriptionLabel(run),
    status: isLingering(run) ? `pid ${run.lingeringPids!.join(', ')} alive` : statusLabel(run),
    contextTokens: run.contextTokens,
    contextWindow: run.contextWindow,
    model: run.displayModel === undefined ? undefined : singleLine(run.displayModel),
    elapsed: runElapsed(run, now),
    ...(selectedId !== undefined && run.agentId === selectedId ? { selected: true } : {}),
  }));
  return { rows, hidden: selection.hidden, hint: rows.length > 0 ? hint : undefined };
}

export interface AgentsWidgetOptions {
  registry: { list(): readonly RunView[] };
  now: () => number;
  hint?: string;
  theme: UiTheme;
}

/** The widget component; it reads the registry and the clock on every render. */
export function createAgentsWidget(options: AgentsWidgetOptions): Component {
  return {
    render(width: number): string[] {
      const lines = layout(options.registry.list(), { now: options.now(), hint: options.hint, theme: options.theme, width });
      return (lines ?? []).map((line) => clipLine(line, width));
    },
    invalidate() {},
  };
}
