import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { Input } from '@earendil-works/pi-tui';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// Only pi-coding-agent is replaced; the picker's query is the real pi-tui Input.
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');

type SavedPrompt = Parameters<typeof createPromptPicker>[0]['prompts'][number];

/** UTF-16 units the picker's query input holds; pasted or typed text beyond it is dropped. */
const MAX_QUERY_INPUT_CHARS = 1024;
const WIDE = 4096;

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const keybindings = { matches: () => false };

const prompt = (text: string): SavedPrompt => ({
  text,
  timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  cwd: '/work/project',
  sessionId: 's',
  sessionFile: '/sessions/s.jsonl',
});

function picker(prompts: SavedPrompt[] = [], query = '') {
  const p = createPromptPicker({ prompts, query, tui: { requestRender() {} }, theme: plainTheme, keybindings, done() {} });
  p.focused = true;
  return p;
}

// Pi 1.8.0 assembles a bracketed paste in its stdin buffer and hands it to the focused component as one event,
// re-wrapped in the paste markers (pi-tui dist/terminal.js:180-182, dist/stdin-buffer.js:290-335).
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

/** The line a real pi-tui Input renders when `value` was pasted into it. */
function expectedInputLine(value: string, width = WIDE): string {
  const input = new Input();
  input.focused = true;
  if (value) input.handleInput(paste(value));
  return input.render(width)[0].trimEnd();
}

const inputLine = (p: ReturnType<typeof picker>, width = WIDE) => p.render(width)[1].trimEnd();

describe('prompt picker paste', () => {
  const cases: [string, string, string][] = [
    ['an SGR CSI sequence', 'red \x1b[31mtext\x1b[0m here', 'red text here'],
    ['a cursor-moving CSI sequence', 'a\x1b[2J\x1b[Hb', 'ab'],
    ['an 8-bit CSI introducer', 'a\x9b31mb', 'ab'],
    ['an OSC 8 hyperlink', 'see \x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\ now', 'see link now'],
    ['an OSC 52 clipboard write', 'x\x1b]52;c;aGVsbG8=\x07y', 'xy'],
    ['an 8-bit OSC introducer ended by ST', 'x\x9d0;title\x9cy', 'xy'],
    ['an unterminated OSC string', 'x\x1b]0;title', 'x]0;title'],
    ['a trailing lone ESC', 'ab\x1b', 'ab'],
    ['C0 controls', 'a\x00\x07\x08\x0bb', 'ab'],
    ['DEL and C1 controls', 'a\x7f\x85\x90\x9fb', 'ab'],
  ];
  for (const [name, pasted, value] of cases) {
    it(`removes ${name} from pasted text before it reaches the query`, () => {
      const p = picker();
      p.handleInput(paste(pasted));
      // Equal to pi-tui's own rendering of the clean value, so no pasted control byte reaches the line.
      assert.equal(inputLine(p), expectedInputLine(value));
    });
  }

  it('turns each pasted line break and tab into one space', () => {
    const p = picker();
    p.handleInput(paste('one\r\ntwo\rthree\nfour\tfive'));
    assert.equal(inputLine(p), expectedInputLine('one two three four five'));
  });

  it('keeps ordinary pasted text, including non-ASCII, unchanged', () => {
    const p = picker();
    p.handleInput(paste('plain café 😀 [31m ~'));
    assert.equal(inputLine(p), expectedInputLine('plain café 😀 [31m ~'));
  });

  it('filters prompts by the sanitized query', () => {
    const p = picker([prompt('alpha beta'), prompt('gamma')]);
    p.handleInput(paste('al\x1b[31mpha\x9b0m'));
    assert.match(p.render(WIDE)[0], /\(1\/2\)/);
  });

  it('sanitizes a paste followed by typed input in the same event', () => {
    const p = picker();
    p.handleInput(`${paste('a\x1b[31mb')}c`);
    assert.equal(inputLine(p), expectedInputLine('abc'));
  });

  it(`holds at most ${MAX_QUERY_INPUT_CHARS} units: a longer paste is cut to fit`, () => {
    const p = picker();
    p.handleInput(paste('x'.repeat(MAX_QUERY_INPUT_CHARS + 500)));
    assert.equal(inputLine(p), expectedInputLine('x'.repeat(MAX_QUERY_INPUT_CHARS)));
  });

  it('cuts a paste to the room left after the existing query', () => {
    const p = picker([], 'abc');
    p.handleInput(paste('y'.repeat(MAX_QUERY_INPUT_CHARS)));
    assert.equal(inputLine(p), expectedInputLine(`abc${'y'.repeat(MAX_QUERY_INPUT_CHARS - 3)}`));
  });

  it('does not split a surrogate pair at the cap', () => {
    const p = picker();
    p.handleInput(paste(`${'x'.repeat(MAX_QUERY_INPUT_CHARS - 1)}😀`));
    assert.equal(inputLine(p), expectedInputLine('x'.repeat(MAX_QUERY_INPUT_CHARS - 1)));
  });

  it('ignores typed characters once the query is full', () => {
    const p = picker();
    p.handleInput(paste('x'.repeat(MAX_QUERY_INPUT_CHARS)));
    p.handleInput('y');
    assert.equal(inputLine(p), expectedInputLine('x'.repeat(MAX_QUERY_INPUT_CHARS)));
  });

  it('caps the initial query', () => {
    const p = picker([], 'q'.repeat(MAX_QUERY_INPUT_CHARS * 2));
    assert.equal(inputLine(p), expectedInputLine('q'.repeat(MAX_QUERY_INPUT_CHARS)));
  });
});
