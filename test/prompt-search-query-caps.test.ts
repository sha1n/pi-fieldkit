import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, describe, it } from 'node:test';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides these packages at runtime; tests run without pi installed.
const PI_TUI = module(`
export class Input {
  constructor() { this.value = ''; this.focused = false; }
  getValue() { return this.value; }
  setValue(value) { this.value = value; }
  handleInput(data) { if (!data.startsWith('\\x1b') && data >= ' ') this.value += data; }
  invalidate() {}
  render() { return ['> ' + this.value]; }
}
export const truncateToWidth = (text, width) => text.slice(0, width);
export const getKeybindings = () => ({ matches: () => false });
export const decodePrintableKey = () => undefined;
export const visibleWidth = (text) => text.length;
`);
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-tui') return { url: PI_TUI, shortCircuit: true };
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const prompts = await import('../extensions/prompt-search/prompts.ts');
const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');
const { queryTerms, searchText, filterPrompts } = prompts;

type SavedPrompt = Parameters<typeof createPromptPicker>[0]['prompts'][number];

/** Terms of a query that are used: the first ones, in query order. */
const MAX_QUERY_TERMS = 32;
/** UTF-16 units of a query kept before it is lowercased and split. */
const MAX_QUERY_CHARS = 1024;
/** UTF-16 units of a prompt's text, and of its working directory, that are lowercased and searched. */
const MAX_SEARCH_CHARS = 64 * 1024;
/** Search work the picker may do in one event-loop turn when it handles more than one prompt. */
const FILTER_STEP_CHARS = 1024 * 1024;
// U+0130 is the only character whose lowercase form is longer in V8: one unit becomes two ('i' and U+0307).
const EXPANDING = '\u0130';

/**
 * The string work of one event-loop turn of the picker: every string it lowercases, the length of every string it
 * searches (String includes/indexOf, RegExp exec input) and the number of includes calls of any length. Strings no
 * longer than the query are left out of `lowered` and `searched`, so normalizing the query is not counted.
 */
type Turn = { lowered: string[]; searched: number[]; includesCalls: number };
let turn: Turn | undefined;
let queryLength = 0;
const originals = {
  toLowerCase: String.prototype.toLowerCase,
  toLocaleLowerCase: String.prototype.toLocaleLowerCase,
  includes: String.prototype.includes,
  indexOf: String.prototype.indexOf,
  exec: RegExp.prototype.exec,
};
function patch() {
  String.prototype.toLowerCase = function (this: string) {
    if (turn && this.length > queryLength) turn.lowered.push(this);
    return originals.toLowerCase.call(this);
  };
  String.prototype.toLocaleLowerCase = function (this: string, ...args: [string?]) {
    if (turn && this.length > queryLength) turn.lowered.push(this);
    return originals.toLocaleLowerCase.apply(this, args);
  };
  String.prototype.includes = function (this: string, search: string, position?: number) {
    if (turn) {
      turn.includesCalls++;
      if (this.length > queryLength) turn.searched.push(this.length);
    }
    return originals.includes.call(this, search, position);
  };
  String.prototype.indexOf = function (this: string, search: string, position?: number) {
    if (turn && this.length > queryLength) turn.searched.push(this.length);
    return originals.indexOf.call(this, search, position);
  };
  RegExp.prototype.exec = function (this: RegExp, input: string) {
    if (turn && String(input).length > queryLength) turn.searched.push(String(input).length);
    return originals.exec.call(this, input);
  };
}
function unpatch() {
  Object.assign(String.prototype, {
    toLowerCase: originals.toLowerCase,
    toLocaleLowerCase: originals.toLocaleLowerCase,
    includes: originals.includes,
    indexOf: originals.indexOf,
  });
  RegExp.prototype.exec = originals.exec;
}
afterEach(unpatch);

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const work = (t: Turn) => sum(t.lowered.map((s) => s.length)) + sum(t.searched);

const saved = (text: string, cwd: string, i: number): SavedPrompt => ({
  text,
  timestamp: new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString(),
  cwd,
  sessionId: 's',
  sessionFile: '/sessions/s.jsonl',
});

type Picker = ReturnType<typeof createPromptPicker>;

/** A picker filtering `list`, with each construction, keystroke and scheduled task recorded as one turn. */
function recordedPicker(list: SavedPrompt[], query: string) {
  const queue: (() => void)[] = [];
  const turns: Turn[] = [];
  const inTurn = (task: () => void) => {
    turn = { lowered: [], searched: [], includesCalls: 0 };
    turns.push(turn);
    patch();
    try {
      task();
    } finally {
      unpatch();
      turn = undefined;
    }
  };
  const drain = () => {
    while (queue.length > 0) {
      assert.ok(turns.length < 10_000, 'the picker keeps scheduling work');
      inTurn(queue.shift()!);
    }
  };
  queryLength = Math.max(query.length, 1);
  let picker: Picker | undefined;
  inTurn(() => {
    picker = createPromptPicker({
      prompts: list,
      query,
      tui: { requestRender: () => {} },
      theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
      keybindings: { matches: () => false },
      done: () => {},
      schedule: (task) => void queue.push(task),
    });
  });
  drain();
  const title = () => picker!.render(200)[0];
  const type = (key: string) => {
    inTurn(() => picker!.handleInput(key));
    drain();
  };
  return { turns, title, type };
}

/** The prompt texts lowercased in `t`: lowercasing of the working directory `cwd` is not a prompt. */
const promptsTouched = (t: Turn, cwd: string) => t.lowered.filter((s) => s !== cwd).length;

describe('prompt-search query and search text caps', () => {
  it('exports the caps from prompts.ts', () => {
    const exported = prompts as Record<string, unknown>;
    assert.equal(exported.MAX_QUERY_TERMS, MAX_QUERY_TERMS);
    assert.equal(exported.MAX_QUERY_CHARS, MAX_QUERY_CHARS);
    assert.equal(exported.MAX_SEARCH_CHARS, MAX_SEARCH_CHARS);
  });

  it('cuts a query to its first 1024 units, then keeps its first 32 terms in query order', () => {
    const many = Array.from({ length: 200 }, (_, i) => `T${i}`).join(' ');
    assert.deepEqual(
      queryTerms(many),
      Array.from({ length: MAX_QUERY_TERMS }, (_, i) => `t${i}`),
    );
    const long = `Alpha ${'b'.repeat(1010)} cut ${'z'.repeat(1000)}`;
    assert.deepEqual(queryTerms(long), long.slice(0, MAX_QUERY_CHARS).toLowerCase().split(/\s+/).filter(Boolean));
    assert.ok(!queryTerms(long).includes('z'.repeat(1000)), 'precondition: the cut drops the last term');
    // Lowercasing comes after the cut, so an expanding character counts once against it.
    const expanding = `${EXPANDING.repeat(MAX_QUERY_CHARS)} tail`;
    assert.deepEqual(queryTerms(expanding), [EXPANDING.repeat(MAX_QUERY_CHARS).toLowerCase()]);
  });

  it('filters by a 2000-character query as by its 1024-unit cut', () => {
    const list = [saved('alpha beta gamma', '/work/a', 0), saved('alpha only', '/work/a', 1)];
    // Only 'alpha' lies within the first 1024 units; the terms after the cut match no prompt.
    const query = `alpha${' '.repeat(1100)}nomatch ${'z'.repeat(1000)}`.slice(0, 2000);
    assert.equal(query.length, 2000, 'precondition: a 2000-character query');
    const cut = query.slice(0, MAX_QUERY_CHARS);

    const full = recordedPicker(list, query).title();

    assert.equal(full, recordedPicker(list, cut).title());
    assert.match(full, /\(2\/2\)/);
    assert.deepEqual(filterPrompts(list, query), list);
  });

  it('ignores terms after the 32nd', () => {
    const list = [saved('alpha beta gamma', '/work/a', 0)];
    const query = `${Array.from({ length: MAX_QUERY_TERMS }, () => 'alpha').join(' ')} nomatch`;
    assert.match(recordedPicker(list, query).title(), /\(1\/1\)/);
    assert.deepEqual(filterPrompts(list, query), list);
  });

  it('lowercases and searches only the first 64 Ki units of a prompt and of its working directory', () => {
    const before = saved(`headterm ${'a'.repeat(70_000)}`, '/work/a', 0);
    const after = saved(`${'a'.repeat(70_000)} tailterm`, '/work/a', 1);
    const cwdAfter = saved('plain text', `/work/${'c'.repeat(70_000)}cwdtail`, 2);
    const list = [before, after, cwdAfter];

    assert.equal(searchText(after), after.text.slice(0, MAX_SEARCH_CHARS).toLowerCase());
    const expanding = saved(EXPANDING.repeat(70_000), '/work/a', 3);
    assert.equal(searchText(expanding), expanding.text.slice(0, MAX_SEARCH_CHARS).toLowerCase());
    assert.match(recordedPicker(list, 'headterm').title(), /\(1\/3\)/);
    assert.match(recordedPicker(list, 'tailterm').title(), /\(0\/3\)/);
    assert.match(recordedPicker(list, 'cwdtail').title(), /\(0\/3\)/);
    assert.deepEqual(filterPrompts(list, 'tailterm'), []);
    assert.deepEqual(filterPrompts(list, 'cwdtail'), []);
    assert.deepEqual(filterPrompts(list, 'headterm'), [before]);
    for (const t of recordedPicker(list, 'tailterm').turns) {
      for (const s of t.lowered) assert.ok(s.length <= MAX_SEARCH_CHARS, `lowercased ${s.length} units at once`);
      for (const n of t.searched) assert.ok(n <= 2 * MAX_SEARCH_CHARS, `searched a ${n}-unit string`);
    }
  });
});

describe('prompt picker per-turn charge with capped inputs', () => {
  // The work one prompt may take on its own: its text and working directory lowercased, and every used term searched
  // in both, after a lowercase that can double the length.
  const SINGLE_PROMPT_WORK = 2 * MAX_SEARCH_CHARS + MAX_QUERY_TERMS * 2 * (2 * MAX_SEARCH_CHARS);

  const assertTurns = (turns: Turn[], cwd: string) => {
    for (const [i, t] of turns.entries()) {
      const touched = promptsTouched(t, cwd);
      if (touched > 1) assert.ok(work(t) <= FILTER_STEP_CHARS, `turn ${i} handled ${touched} prompts with ${work(t)} units of work`);
      else assert.ok(work(t) <= SINGLE_PROMPT_WORK, `turn ${i} did ${work(t)} units of work on one prompt`);
    }
  };

  it('bounds the work of a pasted 200-term query on an ordinary first prompt', () => {
    const cwd = '/work/project';
    const terms = Array.from({ length: 200 }, (_, i) => `t${i}`);
    // Every term is present, near the end of a text within MAX_SEARCH_CHARS, so each search reads nearly all of it.
    const first = saved(`${'a'.repeat(60_000)} ${terms.join(' ')}`, cwd, 0);
    const list = [first, ...Array.from({ length: 10 }, (_, i) => saved(`small ${i} ${'s'.repeat(500)}`, cwd, i + 1))];

    const { turns, title } = recordedPicker(list, terms.join(' '));

    assert.match(title(), /\(1\/11\)/);
    assertTurns(turns, cwd);
  });

  it('charges the lowercased length of text that lowercasing expands', () => {
    const cwd = '/work/project';
    const terms = Array.from({ length: 9 }, (_, i) => `k${i}`);
    // 60,000 units that lowercase to 120,000; nine terms at the end make each search read all of them.
    const first = saved(`${EXPANDING.repeat(60_000)} ${terms.join(' ')}`, cwd, 0);
    assert.equal(first.text.toLowerCase().length - first.text.length, 60_000, 'precondition: lowercasing expands the text');
    const list = [first, ...Array.from({ length: 10 }, (_, i) => saved(`small ${i} ${'s'.repeat(1000)}`, cwd, i + 1))];

    const { turns, title } = recordedPicker(list, terms.join(' '));

    assert.match(title(), /\(1\/11\)/);
    assert.equal(promptsTouched(turns[0], cwd), 1, 'the expanded prompt fills its turn on its own');
    assertTurns(turns, cwd);
  });

  it('compares at most 32 terms when checking whether a pasted query narrows the last one', () => {
    const list = [saved('alpha', '/work/a', 0)];
    const query = Array.from({ length: 1024 }, (_, i) => `n${i}`).join(' ');
    const picker = recordedPicker(list, query);

    picker.type('x');

    const keystroke = picker.turns.at(-1)!;
    const bound = MAX_QUERY_TERMS * MAX_QUERY_TERMS + 2 * MAX_QUERY_TERMS * list.length;
    assert.ok(keystroke.includesCalls <= bound, `the keystroke made ${keystroke.includesCalls} includes calls; the bound is ${bound}`);
  });
});
