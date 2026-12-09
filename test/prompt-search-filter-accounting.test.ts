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

const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');

type SavedPrompt = Parameters<typeof createPromptPicker>[0]['prompts'][number];

/** Search-text characters the picker may normalize and test in one event-loop turn. */
const FILTER_STEP_CHARS = 1024 * 1024;

/**
 * The string work of one event-loop turn of the picker: the length of every string it lowercases (normalization) and
 * of every string it searches (matching), whichever string or RegExp method it uses. Strings no longer than the query
 * are left out, so that normalizing the query itself is not counted.
 */
type Turn = { lowered: number[]; searched: number[] };
let turn: Turn | undefined;
let queryLength = 0;
const record = (kind: keyof Turn, length: number) => {
  if (turn && length > queryLength) turn[kind].push(length);
};
const originals = {
  toLowerCase: String.prototype.toLowerCase,
  toLocaleLowerCase: String.prototype.toLocaleLowerCase,
  includes: String.prototype.includes,
  indexOf: String.prototype.indexOf,
  exec: RegExp.prototype.exec,
};
function patch() {
  String.prototype.toLowerCase = function (this: string) {
    record('lowered', this.length);
    return originals.toLowerCase.call(this);
  };
  String.prototype.toLocaleLowerCase = function (this: string, ...args: [string?]) {
    record('lowered', this.length);
    return originals.toLocaleLowerCase.apply(this, args);
  };
  String.prototype.includes = function (this: string, search: string, position?: number) {
    record('searched', this.length);
    return originals.includes.call(this, search, position);
  };
  String.prototype.indexOf = function (this: string, search: string, position?: number) {
    record('searched', this.length);
    return originals.indexOf.call(this, search, position);
  };
  RegExp.prototype.exec = function (this: RegExp, input: string) {
    record('searched', String(input).length);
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

/** Filters `prompts` by `query` in a new picker, one recorded turn for the construction and one per scheduled task. */
function filterTurns(prompts: SavedPrompt[], query: string): { turns: Turn[]; title: string } {
  const queue: (() => void)[] = [];
  const turns: Turn[] = [];
  const inTurn = (work: () => void) => {
    turn = { lowered: [], searched: [] };
    turns.push(turn);
    try {
      work();
    } finally {
      turn = undefined;
    }
  };
  queryLength = query.length;
  patch();
  let picker: ReturnType<typeof createPromptPicker> | undefined;
  try {
    inTurn(() => {
      picker = createPromptPicker({
        prompts,
        query,
        tui: { requestRender: () => {} },
        theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
        keybindings: { matches: () => false },
        done: () => {},
        schedule: (task) => void queue.push(task),
      });
    });
    while (queue.length > 0) {
      assert.ok(turns.length < 10_000, 'the picker keeps scheduling work');
      inTurn(queue.shift()!);
    }
  } finally {
    unpatch();
  }
  return { turns, title: picker!.render(200)[0] };
}

const saved = (text: string, cwd: string, i: number): SavedPrompt => ({
  text,
  timestamp: new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString(),
  cwd,
  sessionId: 's',
  sessionFile: '/sessions/s.jsonl',
});

describe('prompt picker filter accounting with a long shared working directory', () => {
  const cwd = `/work/${'D'.repeat(200_000)}`;
  const prompts = Array.from({ length: 300 }, (_, i) => saved(`Prompt ${i} ${i % 100 === 0 ? 'NEEDLE ' : ''}${'x'.repeat(100)}`, cwd, i));
  const textChars = sum(prompts.map((p) => p.text.length));

  for (const [query, count] of [
    ['needle', 3],
    ['dddd', 300],
  ] as const) {
    it(`normalizes the shared directory once and charges each turn before its work (query ${query})`, () => {
      const { turns, title } = filterTurns(prompts, query);

      assert.match(title, new RegExp(`\\(${count}/300\\)`));
      const lowered = sum(turns.flatMap((t) => t.lowered));
      assert.ok(
        lowered <= textChars + cwd.length,
        `lowercased ${lowered} characters; the texts and one directory are ${textChars + cwd.length}`,
      );
      const longest = Math.max(...turns.flatMap((t) => t.searched));
      assert.ok(longest <= cwd.length, `searched a ${longest}-character string, longer than the directory: text and directory were joined`);
      for (const [i, t] of turns.entries()) {
        const work = sum(t.lowered) + sum(t.searched);
        assert.ok(work <= FILTER_STEP_CHARS, `turn ${i} normalized and searched ${work} characters`);
      }
    });
  }
});

describe('prompt picker filter accounting with an oversized first candidate', () => {
  it('processes only that candidate in its turn, and keeps later turns within the step', () => {
    const cwd = '/work/Project';
    // Within the search cap, but twenty terms each searching all of it charge the step more than 1 MiB.
    const terms = ['needle', ...Array.from({ length: 19 }, (_, i) => `q${i}`)];
    const big = `${'B'.repeat(60_000)} ${terms.join(' ').toUpperCase()}`;
    assert.ok(terms.length * big.length > FILTER_STEP_CHARS && big.length < 64 * 1024, 'precondition: an oversized charge');
    const prompts = [
      saved(big, cwd, 0),
      ...Array.from({ length: 20 }, (_, i) =>
        saved(`Small ${i} ${i % 5 === 0 ? `${terms.join(' ')} ` : ''}${'y'.repeat(1000)}`, cwd, i + 1),
      ),
    ];

    const { turns, title } = filterTurns(prompts, terms.join(' '));

    assert.match(title, /\(5\/21\)/);
    const [first, ...rest] = turns;
    assert.ok(
      sum(first.lowered) <= big.length + cwd.length,
      `the first turn lowercased ${JSON.stringify(first.lowered)}: more than the oversized prompt and its directory`,
    );
    assert.ok(first.lowered.includes(big.length), 'the oversized prompt is normalized in the first turn');
    assert.ok(Math.max(...first.searched) >= big.length, 'the oversized prompt is tested in the first turn');
    for (const [i, t] of rest.entries()) {
      const work = sum(t.lowered) + sum(t.searched);
      assert.ok(work <= FILTER_STEP_CHARS, `turn ${i + 1} normalized and searched ${work} characters`);
    }
  });
});
