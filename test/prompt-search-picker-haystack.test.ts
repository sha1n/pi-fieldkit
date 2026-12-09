import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides these packages at runtime; tests run without pi installed.
const PI_TUI = module(`
export class Input {
  constructor() { this.value = ''; this.focused = false; }
  getValue() { return this.value; }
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
`);
const PI_CODING_AGENT = module(`
export const getAgentDir = () => '/nonexistent';
export const parseSkillBlock = () => null;
`);
// Counts the search texts the picker builds, through the `searchText` it imports from prompts.ts.
const PROMPTS_URL = new URL('../extensions/prompt-search/prompts.ts', import.meta.url).href;
const built = { calls: 0 };
Object.assign(globalThis, { __built: built });
const COUNTED_PROMPTS = module(`
import * as real from ${JSON.stringify(PROMPTS_URL)};
export * from ${JSON.stringify(PROMPTS_URL)};
export function searchText(prompt) { globalThis.__built.calls++; return real.searchText(prompt); }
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

const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');

const LARGE = 20_000;
const prompts = Array.from({ length: LARGE }, (_, i) => ({
  text: i % 1000 === 0 ? `prompt ${i} zebra` : `prompt ${i} alpha`,
  timestamp: new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString(),
  cwd: '/work/project',
  sessionId: 's1',
  sessionFile: '/sessions/s1.jsonl',
}));

function picker(query: string) {
  const queue: (() => void)[] = [];
  const component = createPromptPicker({
    prompts,
    query,
    tui: { requestRender() {} },
    theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
    keybindings: { matches: () => false },
    done() {},
    schedule: (task: () => void) => void queue.push(task),
  });
  const drain = () => {
    while (queue.length > 0) queue.shift()!();
  };
  const type = (keys: string) => {
    for (const key of keys) component.handleInput(key);
  };
  return { component, drain, type };
}

describe('prompt picker search text', () => {
  it('builds no search text for an empty query, rendered or not', () => {
    built.calls = 0;
    const { component, drain } = picker('');
    drain();
    const lines = component.render(200);
    assert.equal(built.calls, 0, `an empty query built ${built.calls} search texts`);
    assert.ok(lines[0].includes(`(${LARGE}/${LARGE})`), lines[0]);
  });

  it('builds each search text once across queries that return to empty', () => {
    built.calls = 0;
    const { component, drain, type } = picker('');
    type('zebra');
    drain();
    for (let i = 0; i < 5; i++) type('\x7f');
    drain();
    type('zebra');
    drain();
    assert.equal(built.calls, LARGE, `${LARGE} prompts built ${built.calls} search texts`);
    assert.ok(component.render(200)[0].includes(`(${LARGE / 1000}/${LARGE})`));
  });
});
