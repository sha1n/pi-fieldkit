import type { KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent';
import { Input, truncateToWidth, type Component, type Focusable } from '@earendil-works/pi-tui';
import { stripControlChars } from '../../lib/terminal.ts';
import { matchesTerms, promptRow, queryTerms, searchText, type SavedPrompt } from './prompts.ts';

export interface PromptPickerOptions {
  /** Newest first. */
  prompts: readonly SavedPrompt[];
  /** True while more prompts are expected through `setPrompts`. */
  loading?: boolean;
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
  /** Replaces the listed prompts (newest first); `complete` ends the loading state. */
  setPrompts(prompts: readonly SavedPrompt[], complete: boolean): void;
}

const MAX_VISIBLE = 10;
const HELP = '↑↓ select · enter insert into editor · esc cancel';

// Lists up to this size are filtered within the keystroke; larger ones in chunks between event-loop turns.
const SYNC_FILTER_LIMIT = 10_000;
const FILTER_CHUNK = 10_000;

const samePrompt = (a: SavedPrompt, b: SavedPrompt) =>
  a === b || (a.sessionFile === b.sessionFile && a.timestamp === b.timestamp && a.text === b.text);

/** True when every prompt matching `to` also matches `from`: each `from` term is part of some `to` term. */
const narrows = (from: readonly string[], to: readonly string[]) => from.every((f) => to.some((t) => t.includes(f)));

/** Per-prompt values derived at most once from its text, which can be long, and only when first needed. */
type Entry = { haystack?: string; row?: ReturnType<typeof promptRow> };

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
  const input = new Input();
  // Typed like user input rather than set with setValue(), which would leave the cursor before the query.
  input.handleInput(stripControlChars(options.query));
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

  const entry = (prompt: SavedPrompt) => {
    let found = entries.get(prompt);
    if (!found) {
      found = {};
      entries.set(prompt, found);
    }
    return found;
  };

  /** Advances `job` by up to `limit` prompts; true once it is done. */
  const advance = (job: FilterJob, limit: number) => {
    const end = Math.min(job.source.length, job.index + limit);
    for (; job.index < end; job.index++) {
      const prompt = job.source[job.index];
      let haystack = job.sourceHaystacks[job.index];
      if (haystack == null) {
        const cached = entry(prompt);
        cached.haystack ??= searchText(prompt);
        haystack = cached.haystack;
        job.sourceHaystacks[job.index] = haystack;
      }
      if (matchesTerms(haystack, job.terms)) {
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
    } else if (job.source.length <= SYNC_FILTER_LIMIT) {
      advance(job, Infinity);
      apply(job);
    } else resume(job);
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
      cached.row ??= promptRow(prompt);
      const { when, project, text } = cached.row;
      const isSelected = start + i === selected;
      const line = `${isSelected ? '→ ' : '  '}${when}  ${project}  ${text}`;
      return isSelected ? theme.fg('accent', truncateToWidth(line, width)) : truncateToWidth(line, width);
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
        theme.fg('accent', theme.bold(truncateToWidth(title, width))),
        ...input.render(width),
        ...rows(width),
        theme.fg('dim', truncateToWidth(HELP, width)),
      ];
    },
    invalidate() {
      input.invalidate();
    },
    setPrompts(next: readonly SavedPrompt[], complete: boolean) {
      if (next !== prompts) haystacks = [];
      prompts = next;
      loading = !complete;
      refilter();
      tui.requestRender();
    },
    handleInput(data: string) {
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
      else {
        input.handleInput(data);
        if (input.getValue() !== query) {
          query = input.getValue();
          selected = 0;
          moved = false;
          refilter();
        }
      }
      tui.requestRender();
    },
  };
}
