import type { KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import type { Registry, RunView } from '../registry.ts';
import { createCoalescer } from './coalesce.ts';
import { compactCount } from './format.ts';
import {
  clipLine,
  COLUMN_GAP,
  descriptionLabel,
  fitColumns,
  isActive,
  MAX_MODEL_WIDTH,
  modelCellWidth,
  runRow,
  typeLabel,
  type RowColumns,
} from './rows.ts';

export type PanelResult = { action: 'open'; agentId: string } | { action: 'close' };

export interface AgentsPanelOptions {
  registry: Pick<Registry, 'list' | 'subscribe' | 'stop' | 'moveToBackground'>;
  /** Without `terminal`, every run is rendered. */
  tui: { requestRender(): void; readonly terminal?: { readonly rows: number } };
  theme: Pick<Theme, 'fg' | 'bold'>;
  keybindings: Pick<KeybindingsManager, 'matches'>;
  now: () => number;
  done: (result: PanelResult) => void;
  /** The run to select first, when it still exists. */
  selectedAgentId?: string;
  /** Aborts when the owning session generation ends; the panel then stops reacting to events. */
  signal?: AbortSignal;
}

export interface AgentsPanel extends Component {
  readonly selectedAgentId: string | undefined;
  handleInput(data: string): void;
  dispose(): void;
}

/** Runs newest first; the registry lists them in the order it added them. */
export function panelOrder(runs: readonly RunView[]): RunView[] {
  return [...runs].reverse();
}

export function moveSelection(index: number, delta: number, count: number): number {
  if (count <= 1) return 0;
  return (((index + delta) % count) + count) % count;
}

const HELP = '↑↓ select · enter open · b background · x stop · esc close';

/** Lines around the run rows: the title and help line, and room for pi's own UI below the panel. */
const PANEL_CHROME_LINES = 4;

/** Wide enough for `interrupted` and for the tool count of an active run. */
const STATUS_WIDTH = 11;
const USAGE_COUNT_WIDTH = 4;

const usageCell = (run: RunView): string =>
  `↑${compactCount(run.usage.input).padStart(USAGE_COUNT_WIDTH)} ↓${compactCount(run.usage.output).padStart(USAGE_COUNT_WIDTH)}`;

/** The pointer and the space after it. */
const POINTER_WIDTH = 2;
const USAGE_WIDTH = 2 * (1 + USAGE_COUNT_WIDTH) + 1;
/** The usage column is dropped rather than leave a longer description fewer cells than this. */
const MIN_DESCRIPTION_WIDTH = 20;

/**
 * The row fields a run's line shows, as primitives: a later view may share mutable state with an earlier one.
 * The panel has no clock tick, so tool calls are also the coarse progress events that advance a running row's
 * elapsed time. The type is fixed when the registry adds a run.
 */
const rowKey = (run: RunView): string =>
  JSON.stringify([
    run.state,
    run.description,
    run.background,
    run.startedAt,
    run.endedAt,
    run.transcript.toolCallCount,
    run.usage.input,
    run.usage.output,
    run.contextTokens,
    run.contextWindow,
    run.displayModel,
  ]);

export function createAgentsPanel(options: AgentsPanelOptions): AgentsPanel {
  const { registry, tui, theme, keybindings, now, done } = options;
  /** Registry order, oldest first; display index `i` is `runs[runs.length - 1 - i]`. */
  const runs: RunView[] = [];
  const positions = new Map<string, number>();
  const rowKeys = new Map<string, string>();
  /** The type column width; a run's type never changes, so only an added run can widen it. */
  let typeWidth = 0;
  /** The widest description of any run seen; it never shrinks, so the columns to its right stay in place. */
  let descriptionWidth = 0;
  /** The model column width for the current labels; a model changes with its run, so it can narrow. */
  let modelWidth = 0;
  /** The model cell width of each run, and how many runs have each width, so a change never rescans every run. */
  const modelWidths = new Map<string, number>();
  const runsByModelWidth = new Array<number>(MAX_MODEL_WIDTH + 1).fill(0);

  function trackModelWidth(view: RunView): void {
    const previous = modelWidths.get(view.agentId);
    const next = modelCellWidth(view);
    if (previous === next) return;
    if (previous !== undefined) runsByModelWidth[previous]!--;
    runsByModelWidth[next]!++;
    modelWidths.set(view.agentId, next);
    modelWidth = runsByModelWidth.findLastIndex((count) => count > 0);
  }

  function put(view: RunView): boolean {
    const key = rowKey(view);
    const at = positions.get(view.agentId);
    if (at === undefined) {
      positions.set(view.agentId, runs.length);
      runs.push(view);
      typeWidth = Math.max(typeWidth, visibleWidth(typeLabel(view)));
    } else {
      runs[at] = view;
      if (rowKeys.get(view.agentId) === key) return false;
    }
    rowKeys.set(view.agentId, key);
    descriptionWidth = Math.max(descriptionWidth, visibleWidth(descriptionLabel(view)));
    trackModelWidth(view);
    return true;
  }

  for (const run of registry.list()) put(run);

  const runAt = (index: number): RunView | undefined => runs[runs.length - 1 - index];
  const indexOf = (agentId: string | undefined): number | undefined => {
    const at = agentId === undefined ? undefined : positions.get(agentId);
    return at === undefined ? undefined : runs.length - 1 - at;
  };

  let selectedId = indexOf(options.selectedAgentId) !== undefined ? options.selectedAgentId : runAt(0)?.agentId;
  let top = 0;

  const selected = (): RunView | undefined => {
    const index = indexOf(selectedId);
    return index === undefined ? undefined : runAt(index);
  };

  const render = createCoalescer(() => tui.requestRender());
  let disposed = false;
  const unsubscribe = registry.subscribe((view) => {
    if (disposed) return;
    const added = !positions.has(view.agentId);
    const changed = put(view);
    if (!selected()) selectedId = runAt(0)?.agentId;
    if (added && top > 0) top++;
    if (changed) render.request();
  });
  function teardown(): void {
    if (disposed) return;
    disposed = true;
    render.dispose();
    options.signal?.removeEventListener('abort', teardown);
    unsubscribe();
  }
  if (options.signal?.aborted) teardown();
  else options.signal?.addEventListener('abort', teardown, { once: true });

  function row(run: RunView, columns: RowColumns, showUsage: boolean, width: number): string {
    const isSelected = run.agentId === selectedId;
    const pointer = isSelected ? theme.fg('accent', '›') : ' ';
    const shared = runRow(run, {
      columns,
      now: now(),
      theme,
      queuedColor: 'warning',
      styleDescription: isSelected ? (cell) => theme.bold(cell) : undefined,
    });
    const line = { text: `${pointer} ${shared.text}`, width: POINTER_WIDTH + shared.width };
    if (showUsage) {
      const usage = usageCell(run);
      line.text += COLUMN_GAP + theme.fg('muted', usage);
      line.width += COLUMN_GAP.length + visibleWidth(usage);
    }
    return clipLine(line, width);
  }

  /** The first and end display indexes of the rows in view, keeping the selection visible. */
  function viewport(): [number, number] {
    const rows = tui.terminal ? Math.max(1, tui.terminal.rows - PANEL_CHROME_LINES) : runs.length;
    const index = indexOf(selectedId) ?? 0;
    top = Math.min(Math.max(top, index - rows + 1, 0), index, Math.max(0, runs.length - rows));
    return [top, Math.min(runs.length, top + rows)];
  }

  function move(delta: number): void {
    if (runs.length === 0) return;
    const index = indexOf(selectedId) ?? 0;
    selectedId = runAt(moveSelection(index, delta, runs.length))!.agentId;
    tui.requestRender();
  }

  return {
    get selectedAgentId() {
      return selectedId;
    },
    render(width: number): string[] {
      const [first, end] = viewport();
      const title = theme.fg('accent', theme.bold('Agents'));
      const range = end - first < runs.length ? theme.fg('muted', ` ${first + 1}-${end} of ${runs.length}`) : '';
      const lines = [truncateToWidth(title + range, width)];
      if (runs.length === 0) lines.push(truncateToWidth(theme.fg('muted', '  No agents in this session'), width));
      const natural = { type: typeWidth, model: modelWidth, description: descriptionWidth, status: STATUS_WIDTH };
      const room = width - POINTER_WIDTH;
      const withUsage = fitColumns(natural, room - COLUMN_GAP.length - USAGE_WIDTH);
      const showUsage = withUsage.description >= Math.min(MIN_DESCRIPTION_WIDTH, descriptionWidth);
      const columns = showUsage ? withUsage : fitColumns(natural, room);
      for (let i = first; i < end; i++) lines.push(row(runAt(i)!, columns, showUsage, width));
      lines.push(truncateToWidth(theme.fg('dim', HELP), width));
      return lines;
    },
    invalidate() {},
    handleInput(data: string): void {
      if (keybindings.matches(data, 'tui.select.up')) return move(-1);
      if (keybindings.matches(data, 'tui.select.down')) return move(1);
      if (keybindings.matches(data, 'tui.select.cancel')) return done({ action: 'close' });
      const run = selected();
      if (!run) return;
      if (keybindings.matches(data, 'tui.select.confirm')) return done({ action: 'open', agentId: run.agentId });
      if (data === 'x' && isActive(run)) {
        registry.stop(run.agentId).catch(() => {});
        tui.requestRender();
      } else if (data === 'b' && !run.background && (run.state === 'starting' || run.state === 'running')) {
        registry.moveToBackground(run.agentId);
        tui.requestRender();
      }
    },
    dispose: teardown,
  };
}
