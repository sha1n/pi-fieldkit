import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides these packages at runtime; tests run without pi installed.
const PI_TUI = module(`
export class Input {
  constructor() { this.value = ''; this.focused = false; }
  getValue() { return this.value; }
  setValue(value) { this.value = value; }
  handleInput(data) {
    if (data === '\\x7f') this.value = this.value.slice(0, -1);
    else if (!data.startsWith('\\x1b') && data >= ' ') this.value += data;
  }
  invalidate() {}
  render() { return ['> ' + this.value]; }
}
export const truncateToWidth = (text, width) => text.slice(0, width);
export const getKeybindings = () => ({ matches: () => false });
export const decodePrintableKey = () => undefined;
export const visibleWidth = (text) => text.length;
`);
const PI_CODING_AGENT = module(`
export const getAgentDir = () => '/nonexistent';
export const parseSkillBlock = () => null;
`);
// Counts the candidates the picker tests, through the `matchesTerms` it imports from prompts.ts.
const PROMPTS_URL = new URL('../extensions/prompt-search/prompts.ts', import.meta.url).href;
const scan = { calls: 0 };
Object.assign(globalThis, { __scan: scan });
const COUNTED_PROMPTS = module(`
import * as real from ${JSON.stringify(PROMPTS_URL)};
export * from ${JSON.stringify(PROMPTS_URL)};
export function matchesTerms(haystack, terms) { globalThis.__scan.calls++; return real.matchesTerms(haystack, terms); }
`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './prompts.ts' && context.parentURL?.endsWith('/extensions/prompt-search/picker.ts')) {
      return { url: COUNTED_PROMPTS, shortCircuit: true };
    }
    if (specifier === '@earendil-works/pi-tui') return { url: PI_TUI, shortCircuit: true };
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const { promptRow } = await import('../extensions/prompt-search/prompts.ts');
const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');

type SavedPrompt = Parameters<typeof promptRow>[0];

const KEYS = { down: '\x1b[B', enter: '\r', escape: '\x1b', backspace: '\x7f' } as const;
const BINDINGS: Record<string, string> = {
  'tui.select.down': KEYS.down,
  'tui.select.confirm': KEYS.enter,
  'tui.select.cancel': KEYS.escape,
};
const keybindings = { matches: (data: string, id: string) => BINDINGS[id] === data };
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

const prompt = (text: string, i = 0): SavedPrompt => ({
  text,
  timestamp: new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString(),
  cwd: '/work/project',
  sessionId: 's1',
  sessionFile: '/sessions/s1.jsonl',
});

const LARGE = 200_000;
/** `LARGE` prompts: every 1000th says "zebra", every 1000th offset by 500 says "zebrine", the rest neither. */
const largeList = (length = LARGE): SavedPrompt[] =>
  Array.from({ length }, (_, i) =>
    prompt(i % 1000 === 0 ? `prompt ${i} zebra` : i % 1000 === 500 ? `prompt ${i} zebrine` : `prompt ${i} alpha`, i),
  );
const ZEBRA = LARGE / 1000;
const ZEBR = 2 * ZEBRA;

/**
 * Builds a picker whose deferred filter work runs only when the test drains `queue`, through the `schedule` option.
 * `scanned()` counts the candidates tested since the last `resetScan()`.
 */
function picker(options: { prompts: SavedPrompt[]; query?: string; loading?: boolean }) {
  const results: (SavedPrompt | undefined)[] = [];
  const queue: (() => void)[] = [];
  let renders = 0;
  const component = createPromptPicker({
    prompts: options.prompts,
    loading: options.loading,
    query: options.query ?? '',
    tui: { requestRender: () => void renders++ },
    theme: plainTheme,
    keybindings,
    done: (result: SavedPrompt | undefined) => void results.push(result),
    schedule: (task: () => void) => void queue.push(task),
  });
  const lines = () => component.render(200);
  const title = () => lines()[0];
  const type = (keys: string) => {
    for (const key of keys) component.handleInput(key);
  };
  /** Runs scheduled turns, including those they schedule, until none is left; returns how many ran. */
  const drain = () => {
    let turns = 0;
    while (queue.length > 0) {
      assert.ok(++turns < 100_000, 'the picker keeps scheduling work');
      queue.shift()!();
    }
    return turns;
  };
  return { component, results, lines, title, type, drain, queue, renders: () => renders };
}

const resetScan = () => {
  scan.calls = 0;
};
const scanned = () => scan.calls;

const counted = (title: string, matches: number, total: number) => title.includes(`(${matches}/${total})`);
const filtering = (lines: readonly string[]) => lines.some((line) => /filtering/i.test(line));
const highlighted = (lines: readonly string[]) => lines.filter((line) => line.startsWith('→'));

describe('prompt picker filtering cost', () => {
  it('reads each prompt a bounded number of times however many keystrokes and frames follow', () => {
    const reads = new Map<number, number>();
    const prompts = Array.from({ length: 50 }, (_, i) => {
      const p = prompt(`prompt number ${i} about the footer layout`, i);
      const text = p.text;
      Object.defineProperty(p, 'text', {
        enumerable: true,
        get: () => {
          reads.set(i, (reads.get(i) ?? 0) + 1);
          return text;
        },
      });
      return p;
    });
    const { component, title, type, drain } = picker({ prompts });

    for (const key of 'prompt number') {
      type(key);
      component.render(120);
    }
    for (let i = 0; i < 6; i++) {
      type(KEYS.backspace);
      component.render(120);
    }
    for (let frame = 0; frame < 20; frame++) component.render(120);
    drain();
    assert.ok(counted(title(), 50, 50), title());

    const most = Math.max(...reads.values());
    assert.ok(most <= 3, `a prompt's text was read ${most} times across 19 keystrokes and 39 frames`);
  });

  it('tests only the previous matches when a query narrows, without deferring the work', () => {
    const { title, type, drain } = picker({ prompts: largeList(), query: 'zebr' });
    drain();
    assert.ok(counted(title(), ZEBR, LARGE), title());

    resetScan();
    type('a');
    assert.equal(scanned(), ZEBR, `narrowing ${ZEBR} matches of ${LARGE} prompts tested ${scanned()} candidates`);
    assert.equal(drain(), 0, 'narrowing a small candidate set scheduled deferred work');
    assert.ok(counted(title(), ZEBRA, LARGE), title());
  });

  it('rescans a large list in scheduled turns, testing each prompt once, then re-renders with the result', () => {
    const { title, type, drain, queue, renders } = picker({ prompts: largeList(), query: 'zebra' });
    drain();
    assert.ok(counted(title(), ZEBRA, LARGE), title());

    resetScan();
    type(KEYS.backspace);
    assert.ok(queue.length > 0, 'the widened query was not scheduled through the schedule option');
    assert.ok(scanned() < LARGE, `the keystroke tested all ${LARGE} prompts before returning`);

    const before = renders();
    const turns = drain();
    assert.ok(turns >= 2, `a rescan of ${LARGE} prompts ran in ${turns} scheduled turn(s)`);
    assert.equal(scanned(), LARGE, `a rescan of ${LARGE} prompts tested ${scanned()} candidates`);
    assert.ok(counted(title(), ZEBR, LARGE), title());
    assert.ok(renders() > before, 'the picker did not request a render once the result was ready');
  });
});

describe('prompt picker while a filter is pending', () => {
  // The query starts as "zebra"; a backspace widens it to "zebr", whose first match is the newest prompt, "zebra" 0.
  function pendingPicker() {
    const arrived = largeList();
    const p = picker({ prompts: arrived, query: 'zebra' });
    p.drain();
    p.component.handleInput(KEYS.down);
    p.type(KEYS.backspace);
    return { ...p, arrived };
  }

  it('shows that it is filtering and highlights no row', () => {
    const { lines, drain } = pendingPicker();
    assert.ok(filtering(lines()), `no filtering state while a filter is pending:\n${lines().join('\n')}`);
    assert.deepEqual(highlighted(lines()), [], 'a row of the previous result is still highlighted');

    drain();
    assert.ok(!filtering(lines()), `still filtering after the filter finished:\n${lines().join('\n')}`);
    assert.equal(highlighted(lines()).length, 1);
  });

  it('ignores enter, without finishing the filter in the keystroke', () => {
    const { component, results, queue } = pendingPicker();
    resetScan();
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [], 'enter confirmed a prompt while the filter was pending');
    assert.equal(scanned(), 0, `enter tested ${scanned()} candidates in the keystroke`);
    assert.ok(queue.length > 0, 'enter dropped the pending filter');
  });

  it('confirms the first match of the current query once its result is shown', () => {
    const { component, results, drain, arrived } = pendingPicker();
    component.handleInput(KEYS.enter);
    drain();
    assert.deepEqual(results, []);
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [arrived[0]]);
  });

  it('discards the pending filter when the query changes again', () => {
    const { title, type, drain, renders, lines } = pendingPicker();
    resetScan();
    type('i');
    drain();
    // "zebri" narrows neither "zebra" nor the unfinished "zebr", so only its own full scan may run.
    assert.equal(scanned(), LARGE, `the stale filter kept testing candidates: ${scanned()} instead of ${LARGE}`);
    assert.ok(counted(title(), ZEBRA, LARGE), title());
    assert.match(highlighted(lines())[0], /zebrine/);
    const settled = renders();
    assert.equal(drain(), 0);
    assert.equal(renders(), settled);
  });

  it('restarts the pending filter on prompts replaced while it runs', () => {
    const { component, title, drain } = pendingPicker();
    resetScan();
    component.setPrompts(largeList(LARGE / 2), true);
    drain();
    assert.equal(scanned(), LARGE / 2, `filtering the replaced prompts tested ${scanned()} candidates`);
    assert.ok(counted(title(), ZEBR / 2, LARGE / 2), title());
  });

  it('filters prompts that arrive after the user typed, by the query current when they arrive', () => {
    const { component, title, type, drain } = picker({ prompts: [], loading: true });
    type('zebr');
    component.setPrompts(largeList(), false);
    type('a');
    drain();
    assert.ok(counted(title(), ZEBRA, LARGE), title());

    component.setPrompts(largeList(LARGE / 2), true);
    drain();
    assert.ok(counted(title(), ZEBRA / 2, LARGE / 2), title());
  });

  it('confirms a match of a query typed before the prompts arrived', () => {
    const { component, results, type, drain } = picker({ prompts: [], loading: true });
    type('zebra');
    const arrived = largeList();
    component.setPrompts(arrived, true);
    drain();
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [arrived[0]]);
  });
});

describe('promptRow preview', () => {
  it('bounds the sanitized preview of a long prompt', () => {
    const long = `start of a long prompt\n${'word '.repeat(400_000)}`;
    const { text } = promptRow(prompt(long));
    assert.ok(text.startsWith('start of a long prompt word word'), text.slice(0, 80));
    assert.ok(text.length <= 1024, `preview is ${text.length} characters long`);
  });
});
