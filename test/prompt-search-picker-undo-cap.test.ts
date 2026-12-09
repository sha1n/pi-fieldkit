import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { Input } from '@earendil-works/pi-tui';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi-coding-agent is replaced; the picker's lib/terminal.ts import is redirected to a copy that records sanitizer calls.
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
const TERMINAL_SPY = new URL('./fixtures/terminal-spy.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    if (specifier.endsWith('/lib/terminal.ts') && context.parentURL?.endsWith('/extensions/prompt-search/picker.ts')) {
      return { url: TERMINAL_SPY, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');
const { terminalCalls } = await import('./fixtures/terminal-spy.ts');

/** UTF-16 units the picker's query input holds. */
const MAX_QUERY_INPUT_CHARS = 1024;
const WIDE = 4096;
// pi-tui 1.8.0 default keys: ctrl+- undo, ctrl+y yank, ctrl+w delete word backward (legacy encodings).
const UNDO = '\x1f';
const YANK = '\x19';
const DELETE_WORD_BACKWARD = '\x17';
/** `a` as a Kitty CSI-u key event, which pi-tui's Input decodes and inserts. */
const KITTY_A = '\x1b[97u';

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const keybindings = { matches: () => false };
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

function picker(query = '') {
  const p = createPromptPicker({ prompts: [], query, tui: { requestRender() {} }, theme: plainTheme, keybindings, done() {} });
  p.focused = true;
  return p;
}

/** The line a real pi-tui Input renders when `value` was typed into it, cursor at the end. */
function line(value: string): string {
  const input = new Input();
  input.focused = true;
  if (value) input.handleInput(paste(value));
  return input.render(WIDE)[0].trimEnd();
}
const inputLine = (p: ReturnType<typeof picker>) => p.render(WIDE)[1].trimEnd();

/** The query's length as rendered, read from the line between the prompt and pi-tui's cursor marker. */
const queryOf = (p: ReturnType<typeof picker>) => /^> ([^\x1b]*)/.exec(inputLine(p))![1]!;

describe('prompt picker query cap and undo', () => {
  it('rejects a Kitty-encoded key at the cap without touching the undo history', () => {
    const p = picker();
    const full = 'x'.repeat(MAX_QUERY_INPUT_CHARS);
    p.handleInput(paste(full));
    p.handleInput(KITTY_A);
    assert.equal(inputLine(p), line(full));
    p.handleInput(UNDO);
    assert.equal(inputLine(p), line(''));
  });

  it('accepts a Kitty-encoded key below the cap', () => {
    const p = picker();
    p.handleInput(paste('x'.repeat(MAX_QUERY_INPUT_CHARS - 1)));
    p.handleInput(KITTY_A);
    assert.equal(inputLine(p), line(`${'x'.repeat(MAX_QUERY_INPUT_CHARS - 1)}a`));
  });

  it('rejects a typed key at the cap without touching the undo history', () => {
    const p = picker();
    const full = 'x'.repeat(MAX_QUERY_INPUT_CHARS);
    p.handleInput(paste(full));
    p.handleInput('a');
    assert.equal(inputLine(p), line(full));
    p.handleInput(UNDO);
    assert.equal(inputLine(p), line(''));
  });

  it('rolls back a yank past the cap without leaving the rejected value in the undo history', () => {
    const p = picker();
    const word = 'y'.repeat(40);
    p.handleInput(paste(`start ${word}`));
    p.handleInput(DELETE_WORD_BACKWARD);
    const filled = `start ${'z'.repeat(MAX_QUERY_INPUT_CHARS - 'start '.length)}`;
    p.handleInput(paste(filled.slice('start '.length)));
    assert.equal(inputLine(p), line(filled));
    p.handleInput(YANK);
    assert.equal(inputLine(p), line(filled));
    const seen: string[] = [];
    for (let i = 0; i < 8; i++) {
      p.handleInput(UNDO);
      seen.push(queryOf(p));
    }
    for (const value of seen) assert.ok(value.length <= MAX_QUERY_INPUT_CHARS, `undo restored ${value.length} units`);
    assert.equal(seen.at(-1), '');
  });
});

describe('prompt picker paste and initial query cleanup', () => {
  it('turns line breaks and tabs of the initial query into spaces', () => {
    assert.equal(inputLine(picker('one\r\ntwo\rthree\nfour\tfive')), line('one two three four five'));
  });

  it('keeps plain initial queries and removes their controls', () => {
    assert.equal(inputLine(picker('plain café 😀')), line('plain café 😀'));
    assert.equal(inputLine(picker('a\x07b\x7fc\x85d')), line('abcd'));
  });

  it('passes the initial query through stripControlCharsByLine after normalizing its whitespace', () => {
    terminalCalls.length = 0;
    picker('first\nsecond\tthird\x07');
    const calls = terminalCalls.filter((call) => call.name === 'stripControlCharsByLine');
    assert.ok(
      calls.some((call) => call.text.includes('first second third') && !/[\r\n\t]/.test(call.text)),
      JSON.stringify(terminalCalls),
    );
  });

  it('passes pasted text through stripControlCharsByLine after normalizing its whitespace', () => {
    const p = picker();
    terminalCalls.length = 0;
    p.handleInput(paste('alpha\r\nbeta\tgamma\x1b[31m\x07'));
    const calls = terminalCalls.filter((call) => call.name === 'stripControlCharsByLine');
    assert.ok(
      calls.some((call) => call.text.includes('alpha beta gamma') && !/[\r\n\t]/.test(call.text)),
      JSON.stringify(terminalCalls),
    );
    assert.equal(inputLine(p), line('alpha beta gamma'));
  });

  it('keeps plain pasted text', () => {
    const p = picker();
    p.handleInput(paste('plain café 😀 [31m ~'));
    assert.equal(inputLine(p), line('plain café 😀 [31m ~'));
  });
});
