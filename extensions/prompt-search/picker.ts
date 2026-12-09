import type { KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent';
import { type Component, type Focusable, getKeybindings, Input, truncateToWidth } from '@earendil-works/pi-tui';
import { stripAnsi, stripControlCharsByLine } from '../../lib/terminal.ts';
import {
  MAX_QUERY_CHARS,
  MAX_SEARCH_CHARS,
  matchesTerms,
  promptRow,
  queryTerms,
  searchDirectory,
  searchText,
  type SavedPrompt,
} from './prompts.ts';

export interface PromptPickerOptions {
  /** Newest first. */
  prompts: readonly SavedPrompt[];
  /** True while more prompts are expected through `setPrompts`. */
  loading?: boolean;
  /** True when a scan budget left part of the history out of `prompts`. */
  partial?: boolean;
  query: string;
  tui: { requestRender(): void };
  theme: Pick<Theme, 'fg' | 'bold'>;
  keybindings: Pick<KeybindingsManager, 'matches'>;
  /** Called once with the chosen prompt, or undefined when cancelled. */
  done: (prompt: SavedPrompt | undefined) => void;
  /** Runs deferred filter work on a later event-loop turn; defaults to `setImmediate`. */
  schedule?: (task: () => void) => void;
}

export interface PromptPicker extends Component, Focusable {
  handleInput(data: string): void;
  /**
   * Replaces the listed prompts (newest first); `complete` ends the loading state, and `partial` marks the list as
   * cut short by a scan budget.
   */
  setPrompts(prompts: readonly SavedPrompt[], complete: boolean, partial?: boolean): void;
}

const MAX_VISIBLE = 10;
const HELP = '↑↓ select · enter insert into editor · esc cancel';

// Lists up to this size are filtered within the keystroke; larger ones in chunks between event-loop turns.
const SYNC_FILTER_LIMIT = 10_000;
const FILTER_CHUNK = 10_000;
// Search-text characters tested per event-loop turn, so a few very long prompts cannot stall input either.
const FILTER_STEP_CHARS = 1024 * 1024;
const PARTIAL_NOTICE = ' · partial: history limit reached';
const COMPACT_PARTIAL_NOTICE = ' · partial';

/** The title cut to `width`, keeping the partial-results notice visible: in full when it fits, else compact. */
function titleLine(title: string, partial: boolean, width: number): string {
  if (!partial) return truncateToWidth(title, width);
  // The title is ASCII apart from `·` and `…`, each one cell, so its length is its width.
  if (title.length + PARTIAL_NOTICE.length <= width) return title + PARTIAL_NOTICE;
  if (width >= COMPACT_PARTIAL_NOTICE.length) {
    return truncateToWidth(title, width - COMPACT_PARTIAL_NOTICE.length) + COMPACT_PARTIAL_NOTICE;
  }
  return truncateToWidth(COMPACT_PARTIAL_NOTICE.slice(' · '.length), width, '');
}

const CURSOR_CELLS = 2;
const GAP = '  ';
const PROJECT_COLUMN_WIDTH = 20;
// Cells of prompt text kept on a row before the time and project columns are given any.
const MIN_PROMPT_CELLS = 20;
const COMMAND_MARKER = '[cmd] ';

/** True when pi would run `text` as a shell or slash command if it were submitted: pi trims the text first. */
const runsAsCommand = (text: string) => /^[!/]/.test(stripControlCharsByLine(text, { keepTabs: true }).trim());

/**
 * One row of at most `width` cells: the cursor, the time, the project, the command marker and the preview. The time
 * and project columns give way so that the marker and MIN_PROMPT_CELLS of the preview stay visible.
 */
function layoutRow(cursor: string, row: { when: string; project: string; text: string; command: boolean }, width: number): string {
  const marker = row.command ? COMMAND_MARKER : '';
  let room = width - CURSOR_CELLS - marker.length - MIN_PROMPT_CELLS;
  let columns = '';
  // `when` is ASCII, so its length is its width in cells.
  const whenCells = row.when.length + GAP.length;
  if (room >= whenCells) {
    columns += row.when + GAP;
    room -= whenCells;
  }
  const projectCells = Math.min(PROJECT_COLUMN_WIDTH, room - GAP.length);
  // The label has no escape sequences of its own; the resets truncateToWidth adds would end a selected row's color.
  if (projectCells >= 2) columns += stripAnsi(truncateToWidth(row.project, projectCells, '…')) + GAP;
  // No ellipsis: the cells reserved for the prompt text all show text.
  return truncateToWidth(`${cursor}${columns}${marker}${row.text}`, width, '');
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
// Raw pasted text kept while a bracketed paste spans several events; pi delivers one paste as one event.
const MAX_PASTE_BUFFER_CHARS = 64 * 1024;
// The bindings pi-tui's Input handles before it inserts a printable key, in its order (components/input.js).
const INPUT_BINDINGS = [
  'tui.select.cancel',
  'tui.editor.undo',
  'tui.input.submit',
  'tui.editor.deleteCharBackward',
  'tui.editor.deleteCharForward',
  'tui.editor.deleteWordBackward',
  'tui.editor.deleteWordForward',
  'tui.editor.deleteToLineStart',
  'tui.editor.deleteToLineEnd',
  'tui.editor.yank',
  'tui.editor.yankPop',
  'tui.editor.cursorLeft',
  'tui.editor.cursorRight',
  'tui.editor.cursorLineStart',
  'tui.editor.cursorLineEnd',
  'tui.editor.cursorWordLeft',
  'tui.editor.cursorWordRight',
] as const;

/**
 * The text an Input inserts for the key `data` when no binding claims it, read from a fresh Input so that the Input's
 * own decoding of Kitty-encoded and plain keys applies.
 */
function insertedText(data: string): string {
  const probe = new Input();
  probe.handleInput(data);
  return probe.getValue();
}

/** Pasted text as one line of plain text: escape sequences and controls removed, each line break and tab one space. */
const oneLine = (text: string) => stripControlCharsByLine(text.replace(/\r\n|[\r\n\t]/g, ' '));
const sanitizePaste = (text: string) => oneLine(stripAnsi(text));

/** The first `max` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
function cutToUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

const samePrompt = (a: SavedPrompt, b: SavedPrompt) =>
  a === b || (a.sessionFile === b.sessionFile && a.timestamp === b.timestamp && a.text === b.text);

/** True when every prompt matching `to` also matches `from`: each `from` term is part of some `to` term. */
const narrows = (from: readonly string[], to: readonly string[]) => from.every((f) => to.some((t) => t.includes(f)));

/** Per-prompt values derived at most once from its text, which can be long, and only when first needed. */
type Entry = { haystack?: string; row?: ReturnType<typeof promptRow> & { command: boolean } };

/**
 * A filter of `source`, a subset of `prompts` known to contain every match, resumable from `index`. Haystacks are
 * kept in arrays parallel to `source` and `matches` because per-prompt map lookups dominate a scan of a long list.
 */
type FilterJob = {
  prompts: readonly SavedPrompt[];
  terms: string[];
  source: readonly SavedPrompt[];
  sourceHaystacks: (string | undefined)[];
  index: number;
  matches: SavedPrompt[];
  matchHaystacks: (string | undefined)[];
};

type Filtered = Pick<FilterJob, 'prompts' | 'terms' | 'matches' | 'matchHaystacks'>;

export function createPromptPicker(options: PromptPickerOptions): PromptPicker {
  const { tui, theme, keybindings, done, schedule = setImmediate } = options;
  let prompts = options.prompts;
  let loading = options.loading ?? false;
  let partial = options.partial ?? false;
  const input = new Input();
  // Typed like user input rather than set with setValue(), which would leave the cursor before the query.
  input.handleInput(cutToUnits(oneLine(options.query), MAX_QUERY_CHARS));
  // Raw text of a bracketed paste whose end marker has not arrived yet.
  let pasteBuffer: string | undefined;
  let query = input.getValue();
  let matches: SavedPrompt[] = [];
  let selected = 0;
  // Set once the user moves the selection, so prompts arriving later do not move it away from their choice.
  let moved = false;
  const entries = new WeakMap<SavedPrompt, Entry>();
  // The last completed filter, and the one in progress, if any; a newer filter replaces `pending`, discarding it.
  let filtered: Filtered | undefined;
  let pending: FilterJob | undefined;
  // Parallel to `prompts`, filled as filters first reach each prompt.
  let haystacks: (string | undefined)[] = [];
  // Lowercased working directories, which many prompts share and which can be long, keyed by the original.
  const cwds = new Map<string, string>();

  const entry = (prompt: SavedPrompt) => {
    let found = entries.get(prompt);
    if (!found) {
      found = {};
      entries.set(prompt, found);
    }
    return found;
  };

  /**
   * Advances `job` by up to `limit` prompts; true once it is done. Lowercasing is charged by the length of its input
   * and matching by the lowercased lengths times the terms, each before it is done. A step stops before work that
   * would take it over FILTER_STEP_CHARS, except on its first prompt, which is always processed; a prompt lowercased
   * but not matched in one step is matched in the next.
   */
  const advance = (job: FilterJob, limit: number) => {
    const end = Math.min(job.source.length, job.index + limit);
    let chars = 0;
    for (const first = job.index; job.index < end; job.index++) {
      const prompt = job.source[job.index];
      let haystack = job.sourceHaystacks[job.index] ?? entries.get(prompt)?.haystack;
      let cwd = cwds.get(prompt.cwd);
      const normalizing =
        (haystack === undefined ? Math.min(prompt.text.length, MAX_SEARCH_CHARS) : 0) +
        (cwd === undefined ? Math.min(prompt.cwd.length, MAX_SEARCH_CHARS) : 0);
      if (job.index > first && chars + normalizing > FILTER_STEP_CHARS) break;
      chars += normalizing;
      if (haystack === undefined) {
        haystack = searchText(prompt);
        entry(prompt).haystack = haystack;
      }
      job.sourceHaystacks[job.index] = haystack;
      if (cwd === undefined) {
        cwd = searchDirectory(prompt.cwd);
        cwds.set(prompt.cwd, cwd);
      }
      // Lowercasing can lengthen text, so matching is charged by the lowercased lengths.
      const matching = job.terms.length * (haystack.length + cwd.length);
      if (job.index > first && chars + matching > FILTER_STEP_CHARS) break;
      chars += matching;
      if (matchesTerms([haystack, cwd], job.terms)) {
        job.matches.push(prompt);
        job.matchHaystacks.push(haystack);
      }
    }
    return job.index === job.source.length;
  };

  const apply = (job: FilterJob) => {
    pending = undefined;
    filtered = job;
    const current = moved ? matches[selected] : undefined;
    matches = job.matches;
    const kept = current ? matches.findIndex((p) => samePrompt(p, current)) : -1;
    selected = kept === -1 ? 0 : kept;
    moved = kept !== -1;
  };

  const resume = (job: FilterJob) =>
    schedule(() => {
      if (pending !== job) return;
      if (!advance(job, FILTER_CHUNK)) return resume(job);
      apply(job);
      tui.requestRender();
    });

  /** Filters `prompts` by `query`, narrowing the last result when it can; large lists finish asynchronously. */
  const refilter = () => {
    const terms = queryTerms(query);
    const base = filtered?.prompts === prompts && narrows(filtered.terms, terms) ? filtered : undefined;
    const job: FilterJob = {
      prompts,
      terms,
      source: base ? base.matches : prompts,
      sourceHaystacks: base ? base.matchHaystacks : haystacks,
      index: 0,
      matches: [],
      matchHaystacks: [],
    };
    pending = job;
    if (terms.length === 0) {
      // Everything matches; search texts are built only once a query needs them, keeping those already built.
      job.matches = [...job.source];
      job.matchHaystacks = job.sourceHaystacks;
      apply(job);
    } else if (job.source.length <= SYNC_FILTER_LIMIT && advance(job, Infinity)) apply(job);
    else resume(job);
  };

  /** Inserts sanitized pasted text, cut to the room the query has left. */
  const insertPaste = (raw: string) => {
    const text = cutToUnits(sanitizePaste(raw), MAX_QUERY_CHARS - input.getValue().length);
    // The text has no line break or tab left for the Input's own paste handling to change.
    if (text) input.handleInput(PASTE_START + text + PASTE_END);
  };

  /** Key input other than a paste; it is dropped, or undone, when it would take the query past MAX_QUERY_CHARS. */
  const insertKeys = (data: string) => {
    if (!data) return;
    const before = input.getValue();
    // A key the Input inserts, plain or Kitty-encoded, is rejected before it records an undo step for it; a key bound
    // to an editing action is that action even when it is printable, as in the Input.
    const bound = INPUT_BINDINGS.some((binding) => keybindings.matches(data, binding));
    const inserted = bound ? '' : insertedText(data);
    if (inserted !== '' && before.length + inserted.length > MAX_QUERY_CHARS) return;
    const undo = getKeybindings().matches(data, 'tui.editor.undo');
    input.handleInput(data);
    if (undo) {
      // A rolled-back yank leaves two steps in the Input's history, the value before it and the rejected value;
      // undo passes over both. It stops once a step changes nothing, when the history is exhausted.
      for (let value = input.getValue(); value.length > MAX_QUERY_CHARS || value === before; ) {
        input.handleInput(data);
        if (input.getValue() === value) break;
        value = input.getValue();
      }
    } else if (input.getValue().length > MAX_QUERY_CHARS) {
      // A yank can insert past the cap; setValue restores the value before it, with the cursor at the end.
      input.setValue(before);
    }
  };

  /** Routes input to the query, taking bracketed pastes out so that only their sanitized text reaches the Input. */
  const feed = (data: string): void => {
    if (pasteBuffer === undefined) {
      const start = data.indexOf(PASTE_START);
      if (start === -1) return insertKeys(data);
      insertKeys(data.slice(0, start));
      pasteBuffer = '';
      data = data.slice(start + PASTE_START.length);
    }
    const end = data.indexOf(PASTE_END);
    if (end === -1) {
      pasteBuffer = (pasteBuffer + data).slice(0, MAX_PASTE_BUFFER_CHARS);
      return;
    }
    const raw = (pasteBuffer + data.slice(0, end)).slice(0, MAX_PASTE_BUFFER_CHARS);
    pasteBuffer = undefined;
    insertPaste(raw);
    feed(data.slice(end + PASTE_END.length));
  };

  const handleQueryInput = (data: string) => {
    feed(data);
    if (input.getValue() !== query) {
      query = input.getValue();
      selected = 0;
      moved = false;
      refilter();
    }
  };

  const close = (prompt: SavedPrompt | undefined) => {
    pending = undefined;
    done(prompt);
  };

  refilter();

  const move = (delta: number) => {
    if (pending || matches.length === 0) return;
    moved = true;
    selected = (((selected + delta) % matches.length) + matches.length) % matches.length;
  };

  const jump = (delta: number) => {
    if (pending || matches.length === 0) return;
    moved = true;
    selected = Math.max(0, Math.min(matches.length - 1, selected + delta));
  };

  function rows(width: number): string[] {
    // The previous result does not answer the query as typed, so none of it is shown or selectable.
    if (pending) return [];
    if (matches.length === 0) return loading ? [] : [theme.fg('warning', '  No matching prompts')];
    const start = Math.max(0, Math.min(selected - Math.floor(MAX_VISIBLE / 2), matches.length - MAX_VISIBLE));
    const lines = matches.slice(start, start + MAX_VISIBLE).map((prompt, i) => {
      const cached = entry(prompt);
      if (!cached.row) {
        // One read of the text, which can be long, serves both.
        const copy = { ...prompt };
        cached.row = { ...promptRow(copy), command: runsAsCommand(copy.text) };
      }
      const isSelected = start + i === selected;
      const line = layoutRow(isSelected ? '→ ' : '  ', cached.row, width);
      return isSelected ? theme.fg('accent', line) : line;
    });
    if (matches.length > MAX_VISIBLE) lines.push(theme.fg('dim', `  (${selected + 1}/${matches.length})`));
    return lines;
  }

  return {
    get focused() {
      return input.focused;
    },
    set focused(value: boolean) {
      input.focused = value;
    },
    render(width: number) {
      const count = pending ? `…/${prompts.length}` : `${matches.length}/${prompts.length}`;
      const title = `Search prompts (${count})${pending ? ' · filtering…' : loading ? ' · loading…' : ''}`;
      return [
        theme.fg('accent', theme.bold(titleLine(title, partial, width))),
        ...input.render(width),
        ...rows(width),
        theme.fg('dim', truncateToWidth(HELP, width)),
      ];
    },
    invalidate() {
      input.invalidate();
    },
    setPrompts(next: readonly SavedPrompt[], complete: boolean, isPartial = false) {
      if (next !== prompts) haystacks = [];
      prompts = next;
      loading = !complete;
      partial = isPartial;
      refilter();
      tui.requestRender();
    },
    handleInput(data: string) {
      if (pasteBuffer !== undefined) {
        // The rest of a paste is text, not keys.
        handleQueryInput(data);
        tui.requestRender();
        return;
      }
      if (keybindings.matches(data, 'tui.select.cancel')) return close(undefined);
      if (keybindings.matches(data, 'tui.select.confirm')) {
        // Until the query as typed has a result, there is nothing it could confirm.
        const prompt = pending ? undefined : matches[selected];
        if (prompt) close(prompt);
        return;
      }
      if (keybindings.matches(data, 'tui.select.up')) move(-1);
      else if (keybindings.matches(data, 'tui.select.down')) move(1);
      else if (keybindings.matches(data, 'tui.select.pageUp')) jump(-MAX_VISIBLE);
      else if (keybindings.matches(data, 'tui.select.pageDown')) jump(MAX_VISIBLE);
      else handleQueryInput(data);
      tui.requestRender();
    },
  };
}
