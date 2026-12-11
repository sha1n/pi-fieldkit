import { type AgentRow, type AgentRows, MAX_MODEL_WIDTH } from '../../lib/agent-rows.ts';
import { contextBand } from '../../lib/context-colors.ts';
import { compactCount as count } from '../../lib/format.ts';
import { singleLine } from '../../lib/terminal.ts';

export { compactCount as count } from '../../lib/format.ts';

export type Role =
  | 'plain'
  | 'dim'
  | 'muted'
  | 'accent'
  | 'folder'
  | 'branch'
  | 'session'
  | 'ctxSuccess'
  | 'ctxWarning'
  | 'ctxError'
  | 'model'
  /** A subagent run's model, colored by its own text. */
  | 'runModel'
  | 'thinking'
  | 'raw';

/** `colorKey`, when set, is what a role that picks its color from the text hashes instead, so every fragment of a cut text keeps its color. */
export type Span = { text: string; role: Role; colorKey?: string };

export type FooterInput = {
  folder: string;
  branch?: string;
  session?: string;
  /** Pre-styled statuses placed at the right edge of line 1; never dropped or cut. */
  where: string[];
  /** Pre-styled statuses placed after the cost on the main row. */
  usage: string[];
  /** Pre-styled statuses placed before the session name, or on line 3 when line 1 has no room. */
  others: string[];
  /** Tokens in the main session's context; null when unknown. */
  contextTokens: number | null;
  contextPercent: number | null;
  contextWindow: number;
  stats: string;
  cost: string;
  provider?: string;
  model: string;
  thinking?: string;
  /** Subagent runs drawn as a tree under the main row. */
  agents?: AgentRows;
};

export type Measure = (text: string) => number;

const GAP = '  ';
const INDENT = ' ';
const CONTEXT_WIDTH = 11;
const ELAPSED_WIDTH = 6;
const MIN_DESCRIPTION = 10;
/** A name column narrower than this would show little more than an ellipsis, so it is dropped instead. */
const MIN_NAME = 5;
const MIN_BRANCH = 16;
/** Drawn in place of a selected run row's tree glyph; as wide as the glyph, so selecting a row moves no column. */
const SELECTED_GLYPH = '❯ ';
const THINKING_SHORT: Record<string, string> = { minimal: 'min', medium: 'med' };

export function middleEllipsis(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  if (max <= 1) return '…'.slice(0, max);
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${chars.slice(0, head).join('')}…${tail ? chars.slice(-tail).join('') : ''}`;
}

// A prefix such as `user/` repeats on every branch; the leaf holds the ticket ID, so it goes last.
function shortenBranch(branch: string, max: number): string {
  if ([...branch].length <= max) return branch;
  const slash = branch.lastIndexOf('/');
  if (slash < 0) return middleEllipsis(branch, max);
  const leaf = branch.slice(slash + 1);
  return `…/${middleEllipsis(leaf, Math.max(1, max - 2))}`;
}

function lastPart(folder: string): string {
  const i = folder.lastIndexOf('/');
  return i < 0 || folder === '~' ? folder : `…/${folder.slice(i + 1)}`;
}

const span = (text: string, role: Role): Span => ({ text, role });

function join(groups: Span[][]): Span[] {
  return groups.filter((g) => g.length).flatMap((g, i) => (i ? [span(GAP, 'plain'), ...g] : g));
}

function spansWidth(spans: Span[], measure: Measure): number {
  return spans.reduce((sum, s) => sum + measure(s.text), 0);
}

function compose(left: Span[], right: Span[], width: number, measure: Measure): Span[] {
  if (!right.length) return left;
  const gap = Math.max(GAP.length, width - spansWidth(left, measure) - spansWidth(right, measure));
  return [...left, span(' '.repeat(gap), 'plain'), ...right];
}

const graphemes = new Intl.Segmenter();

const CHIP_ROLES: ReadonlySet<Role> = new Set(['ctxSuccess', 'ctxWarning', 'ctxError']);

// Cuts plain spans from the end so the line keeps its right-aligned statuses in view.
function truncateSpans(spans: Span[], max: number, measure: Measure): Span[] {
  if (spansWidth(spans, measure) <= max) return spans;
  const out: Span[] = [];
  let room = max - 1;
  for (const s of spans) {
    const w = measure(s.text);
    if (w <= room) {
      out.push(s);
      room -= w;
      continue;
    }
    // Cutting a raw span could leave a style escape open, so a raw span shows whole or not at all.
    if (s.role === 'raw') break;
    let cut = '';
    for (const { segment } of graphemes.segment(s.text)) {
      const cw = measure(segment);
      if (cw > room) break;
      cut += segment;
      room -= cw;
    }
    if (cut) out.push({ ...s, text: cut });
    break;
  }
  const last = out.at(-1);
  if (max <= 0) return [];
  if (!last) return [span('…', 'plain')];
  // Each span of a context role is drawn as its own chip, so a cut chip takes its ellipsis inside.
  if (CHIP_ROLES.has(last.role)) return [...out.slice(0, -1), { ...last, text: `${last.text}…` }];
  return [...out, { ...last, text: '…' }];
}

function fits(left: Span[], right: Span[], width: number, measure: Measure): boolean {
  const gap = right.length ? GAP.length : 0;
  return spansWidth(left, measure) + gap + spansWidth(right, measure) <= width;
}

type Line1State = { others: boolean; session: boolean; fitBranch: boolean; shortFolder: boolean; hint: boolean };

function line1(input: FooterInput, state: Line1State, width: number, measure: Measure) {
  const folder = state.shortFolder ? lastPart(input.folder) : input.folder;
  const right = join([
    ...(state.others ? input.others.map((s) => [span(s, 'raw')]) : []),
    state.session && input.session ? [span(input.session, 'session')] : [],
    ...input.where.map((s) => [span(s, 'raw')]),
    state.hint && input.agents?.hint ? [span(input.agents.hint, 'dim')] : [],
  ]);
  let branch = input.branch;
  if (branch && state.fitBranch) {
    const rest = join([[span(folder, 'folder')], [span('⎇ ', 'branch')]]);
    const room = width - spansWidth(rest, measure) - (right.length ? GAP.length + spansWidth(right, measure) : 0);
    branch = shortenBranch(branch, Math.max(MIN_BRANCH, room));
  }
  const left = join([[span(folder, 'folder')], branch ? [span(`⎇ ${branch}`, 'branch')] : []]);
  return { left, right };
}

type Cell = Span[];

const BAND_ROLES = { success: 'ctxSuccess', warning: 'ctxWarning', error: 'ctxError', dim: 'dim' } as const satisfies Record<
  ReturnType<typeof contextBand>,
  Role
>;

const bandRole = (percent: number): Role => BAND_ROLES[contextBand(Math.max(0, Math.min(100, percent)))];

const shortModel = (model: string) => model.replace(/^claude-/, '');

const modelCell = (model: string, role: Role, measure: Measure): Cell => {
  const id = shortModel(model);
  return truncateSpans([{ text: id, role, colorKey: id }], MAX_MODEL_WIDTH, measure);
};

/** A context reading as one chip span: one cell of padding on each side, inside the chip. */
const chip = (tokens: number, window: number, percent: number): Span => span(` ${count(tokens)}/${count(window)} `, bandRole(percent));

function mainContext(input: FooterInput): Cell {
  const window = span(`/${count(input.contextWindow)}`, 'dim');
  if (input.contextTokens == null || input.contextPercent == null) return [span('?', 'dim'), window];
  return [chip(input.contextTokens, input.contextWindow, input.contextPercent)];
}

function runContext({ contextTokens: tokens, contextWindow: window }: AgentRow): Cell {
  if (tokens === undefined) return [span('–', 'dim')];
  if (!window) return [span(count(tokens), 'muted')];
  return [chip(tokens, window, (tokens / window) * 100)];
}

type TreeState = {
  provider: boolean;
  /** Cells of the context column: `CONTEXT_WIDTH`, or the widest context value once the grid runs short. */
  context: number;
  description: number;
  status: boolean;
  elapsed: boolean;
  shortThinking: boolean;
};

type RunCells = { name: Cell; model: Cell; description: Cell; status: Cell; context: Cell; elapsed: Cell };

function runCells(row: AgentRow, last: boolean, measure: Measure): RunCells {
  const glyph = row.selected ? span(SELECTED_GLYPH, 'accent') : span(last ? '└─' : '├─', 'dim');
  const text: Role = row.selected ? 'plain' : 'muted';
  return {
    name: [glyph, span(row.mark, 'raw'), span(' ', 'plain'), span(row.type, 'accent')],
    model: row.model ? modelCell(row.model, 'runModel', measure) : [span('–', 'dim')],
    description: [span(row.description, text)],
    status: [span(row.status, text)],
    context: runContext(row),
    elapsed: row.elapsed ? [span(row.elapsed, text)] : [],
  };
}

function mainModel(input: FooterInput, state: TreeState, measure: Measure, withThinking = true): Cell {
  const thinking = !withThinking
    ? undefined
    : input.thinking && state.shortThinking
      ? (THINKING_SHORT[input.thinking] ?? input.thinking)
      : input.thinking;
  return [
    ...(state.provider && input.provider ? [span(`(${input.provider}) `, 'dim')] : []),
    ...modelCell(input.model, 'model', measure),
    ...(thinking ? [span(` • ${thinking}`, 'thinking')] : []),
  ];
}

const padRight = (cell: Cell, n: number, measure: Measure): Cell => {
  const w = spansWidth(cell, measure);
  return w < n ? [...cell, span(' '.repeat(n - w), 'plain')] : cell;
};

const padLeft = (cell: Cell, n: number, measure: Measure): Cell => {
  const w = spansWidth(cell, measure);
  return w < n ? [span(' '.repeat(n - w), 'plain'), ...cell] : cell;
};

const glue = (cells: Cell[]): Cell => [span(INDENT, 'plain'), ...cells.flatMap((c, i) => (i ? [span(GAP, 'plain'), ...c] : c))];

/**
 * The main row and the run rows on one column grid: name, model, description and status from the left, then the
 * context and, with run rows, the elapsed column pinned to the right edge. The main row merges description and
 * status into one cell holding its stats.
 */
class Tree {
  readonly runs: RunCells[];
  readonly stats: Cell;
  readonly naturalDescription: number;
  private readonly statusWidth: number;
  private readonly input: FooterInput;
  private readonly measure: Measure;

  constructor(input: FooterInput, measure: Measure) {
    this.input = input;
    this.measure = measure;
    const rows = input.agents?.rows ?? [];
    const hidden = input.agents?.hidden ?? 0;
    this.runs = rows.map((row, i) => runCells(row, i === rows.length - 1 && hidden === 0, measure));
    this.stats = join([
      input.stats ? [span(input.stats, 'dim')] : [],
      input.cost ? [span(input.cost, 'dim')] : [],
      ...input.usage.map((s) => [span(s, 'raw')]),
    ]);
    const widest = (cells: Cell[]) => Math.max(0, ...cells.map((c) => spansWidth(c, measure)));
    this.naturalDescription = widest(this.runs.map((r) => r.description));
    this.statusWidth = widest(this.runs.map((r) => r.status));
  }

  private columns(state: TreeState, withThinking = true) {
    const widest = (cells: Cell[]) => Math.max(0, ...cells.map((c) => spansWidth(c, this.measure)));
    // The name tells the main session from its runs, so it is drawn only while run rows follow.
    const mainName = this.runs.length ? [span('◆ main', 'accent')] : [];
    const main = mainModel(this.input, state, this.measure, withThinking);
    return {
      mainName,
      mainModel: main,
      name: widest([mainName, ...this.runs.map((r) => r.name)]),
      model: widest([main, ...this.runs.map((r) => r.model)]),
    };
  }

  /**
   * The columns at `state`, giving up the main row's thinking text, then name width, then the name column and the
   * context column's padding when the name, model and right columns do not fit `width` together, so model ids and
   * context counts stay whole wherever they physically can.
   */
  private fitColumns(state: TreeState, width: number) {
    const nameless = (model: number) => INDENT.length + model + GAP.length + this.rightWidth(state);
    const nameRoom = (model: number) => width - nameless(model) - GAP.length;
    const full = this.columns(state);
    // Without run rows there is no name column, and so no gap after it.
    if (full.name === 0 ? nameless(full.model) <= width : full.name <= nameRoom(full.model)) return { ...full, context: state.context };
    const bare = this.columns(state, false);
    const room = nameRoom(bare.model);
    if (bare.name > 0 && room >= MIN_NAME) return { ...bare, name: Math.min(bare.name, room), context: state.context };
    return { ...bare, name: 0, context: nameless(bare.model) <= width ? state.context : this.contextValueWidth() };
  }

  /** The widest context value of the main row and the run rows, at most `CONTEXT_WIDTH`. */
  contextValueWidth(): number {
    const cells = [mainContext(this.input), ...this.runs.map((r) => r.context)];
    return Math.min(CONTEXT_WIDTH, Math.max(0, ...cells.map((c) => spansWidth(c, this.measure))));
  }

  private rightWidth(state: TreeState): number {
    return state.context + (state.elapsed ? GAP.length + ELAPSED_WIDTH : 0);
  }

  /** The cells a run row needs at `state`; zero without run rows. */
  gridWidth(state: TreeState): number {
    if (!this.runs.length) return 0;
    const { name, model } = this.columns(state);
    const status = state.status ? GAP.length + this.statusWidth : 0;
    return INDENT.length + name + GAP.length + model + GAP.length + state.description + status + GAP.length + this.rightWidth(state);
  }

  /** The cells the main row needs at `state`, with or without its stats cell. */
  mainWidth(state: TreeState, stats: boolean): number {
    const c = this.columns(state);
    const head = INDENT.length + (c.name > 0 ? c.name + GAP.length : 0) + c.model;
    const tail = stats && this.stats.length ? GAP.length + spansWidth(this.stats, this.measure) : 0;
    return head + tail + GAP.length + this.rightWidth(state);
  }

  /** `state` with the description column as wide as `width` allows, down to `MIN_DESCRIPTION` cells. */
  fitDescription(state: TreeState, width: number): TreeState {
    const natural = { ...state, description: this.naturalDescription };
    const over = this.gridWidth(natural) - width;
    if (over <= 0) return natural;
    return { ...state, description: Math.max(Math.min(this.naturalDescription, MIN_DESCRIPTION), this.naturalDescription - over) };
  }

  lines(state: TreeState, width: number): Span[][] {
    const m = this.measure;
    const c = this.fitColumns(state, width);
    const name = (cell: Cell): Cell[] => (c.name > 0 ? [padRight(truncateSpans(cell, c.name, m), c.name, m)] : []);
    // The name and model cells are cut only as a last resort; the cells after them give way first.
    const row = (head: Cell[], rest: Cell[], right: Cell) => {
      const room = Math.max(0, width - spansWidth(right, m) - GAP.length);
      const lead = glue(head);
      const restRoom = room - spansWidth(lead, m) - GAP.length;
      const tail =
        rest.length && restRoom > 1
          ? [
              span(GAP, 'plain'),
              ...truncateSpans(
                rest.flatMap((cell, i) => (i ? [span(GAP, 'plain'), ...cell] : cell)),
                restRoom,
                m,
              ),
            ]
          : [];
      const cut = truncateSpans([...lead, ...tail], room, m);
      const filler = Math.max(0, width - spansWidth(cut, m) - spansWidth(right, m));
      return [...cut, span(' '.repeat(filler), 'plain'), ...right];
    };
    const right = (context: Cell, elapsed: Cell) => [
      ...padLeft(truncateSpans(context, c.context, m), c.context, m),
      ...(state.elapsed ? [span(GAP, 'plain'), ...padLeft(elapsed, ELAPSED_WIDTH, m)] : []),
    ];
    const main = row(
      [...name(c.mainName), padRight(c.mainModel, c.model, m)],
      this.stats.length ? [this.stats] : [],
      right(mainContext(this.input), []),
    );
    const runs = this.runs.map((r) =>
      row(
        [...name(r.name), padRight(r.model, c.model, m)],
        [
          padRight(truncateSpans(r.description, state.description, m), state.description, m),
          ...(state.status ? [padRight(r.status, this.statusWidth, m)] : []),
        ],
        right(r.context, r.elapsed),
      ),
    );
    const hidden = this.runs.length ? (this.input.agents?.hidden ?? 0) : 0;
    return [main, ...runs, ...(hidden > 0 ? [[span(` └ +${hidden} more`, 'dim')]] : [])];
  }
}

function shrink<S>(state: S, steps: (keyof S)[], value: (key: keyof S) => S[keyof S], ok: (s: S) => boolean): S {
  let current = state;
  for (const key of steps) {
    if (ok(current)) break;
    current = { ...current, [key]: value(key) };
  }
  return current;
}

const strip = (text: string | undefined) => (text === undefined ? undefined : singleLine(text));

// where, usage and others stay raw: they carry styling escapes from their producers.
function sanitize(input: FooterInput): FooterInput {
  return {
    ...input,
    folder: singleLine(input.folder),
    branch: strip(input.branch),
    session: strip(input.session),
    provider: strip(input.provider),
    model: singleLine(input.model),
    thinking: strip(input.thinking),
    agents: sanitizeAgents(input.agents),
  };
}

// A mark stays raw: it carries styling escapes from its producer.
function sanitizeAgents(agents: AgentRows | undefined): AgentRows | undefined {
  if (!agents?.rows.length) return undefined;
  const rows = agents.rows.map(({ selected, ...row }) => ({
    ...row,
    ...(selected === true ? { selected } : {}),
    type: singleLine(row.type),
    description: singleLine(row.description),
    status: singleLine(row.status),
    model: strip(row.model),
    elapsed: strip(row.elapsed),
  }));
  const hidden = Number.isSafeInteger(agents.hidden) && agents.hidden > 0 ? agents.hidden : 0;
  return { rows, hidden, hint: strip(agents.hint) || undefined };
}

/**
 * Lays out the footer: the location line, then the main row with the subagent runs as a tree under it, then other
 * statuses when they do not fit on line 1. Items shrink in a fixed order until each line fits; a line may still
 * exceed `width` when every step is spent, so callers truncate the painted result.
 */
export function layoutFooter(raw: FooterInput, width: number, measure: Measure = (s) => [...s].length): Span[][] {
  const input = sanitize(raw);
  const fit1 = (s: Line1State) => {
    const { left, right } = line1(input, s, width, measure);
    return fits(left, right, width, measure);
  };
  let s1: Line1State = { others: true, session: true, fitBranch: false, shortFolder: false, hint: false };
  const overflow = input.others.length > 0 && !fit1(s1);
  if (overflow) s1 = { ...s1, others: false };
  s1 = shrink(s1, ['session', 'fitBranch', 'shortFolder'], (k) => k !== 'session', fit1);
  // The hint is laid out last so that it never costs the where statuses the room they have without run rows.
  if (input.agents?.hint && fit1({ ...s1, hint: true })) s1 = { ...s1, hint: true };

  const tree = new Tree(input, measure);
  const runs = tree.runs.length > 0;
  const gridFits = (s: TreeState) => tree.gridWidth(s) <= width;
  let s2: TreeState = {
    provider: true,
    context: CONTEXT_WIDTH,
    description: tree.naturalDescription,
    status: runs,
    elapsed: runs,
    shortThinking: false,
  };
  if (!gridFits(s2) || tree.mainWidth(s2, true) > width) s2 = { ...s2, provider: false };
  if (!gridFits(s2)) s2 = { ...s2, context: tree.contextValueWidth() };
  s2 = tree.fitDescription(s2, width);
  if (!gridFits(s2)) s2 = tree.fitDescription({ ...s2, status: false }, width);
  if (!gridFits(s2)) s2 = tree.fitDescription({ ...s2, elapsed: false }, width);
  if (!gridFits(s2) || tree.mainWidth(s2, false) > width) s2 = tree.fitDescription({ ...s2, shortThinking: true }, width);

  const l1 = line1(input, s1, width, measure);
  const room1 = width - (l1.right.length ? GAP.length + spansWidth(l1.right, measure) : 0);
  const lines = [compose(truncateSpans(l1.left, Math.max(0, room1), measure), l1.right, width, measure), ...tree.lines(s2, width)];
  if (overflow) lines.push(join(input.others.map((s) => [span(s, 'raw')])));
  return lines;
}
