import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, describe, it } from 'node:test';
import { Input, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';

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

/** UTF-16 units the picker's query input holds. */
const MAX_QUERY_INPUT_CHARS = 1024;
const WIDE = 4096;

// Pi installs its keybinding manager as pi-tui's global one (setKeybindings) and hands the same manager to custom
// components; the Input reads the global one. Printable keys are bound here as a user's keybindings.json could.
const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
  'tui.editor.deleteCharBackward': ['backspace', 'x'],
  'tui.editor.undo': ['ctrl+-', 'u'],
});
setKeybindings(keybindings);
after(() => setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS)));

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

function picker() {
  const p = createPromptPicker({ prompts: [], query: '', tui: { requestRender() {} }, theme: plainTheme, keybindings, done() {} });
  p.focused = true;
  return p;
}

/** The line a real pi-tui Input renders when `value` was pasted into it. */
function line(value: string): string {
  const input = new Input();
  input.focused = true;
  if (value) input.handleInput(paste(value));
  return input.render(WIDE)[0].trimEnd();
}
const inputLine = (p: ReturnType<typeof picker>) => p.render(WIDE)[1].trimEnd();

describe('prompt picker editor bindings at the query cap', () => {
  const full = 'a'.repeat(MAX_QUERY_INPUT_CHARS);

  it('applies a printable key bound to delete-char-backward at the cap', () => {
    const p = picker();
    p.handleInput(paste(full));
    p.handleInput('x');
    assert.equal(inputLine(p), line('a'.repeat(MAX_QUERY_INPUT_CHARS - 1)));
  });

  it('applies a Kitty-encoded printable key bound to delete-char-backward at the cap', () => {
    const p = picker();
    p.handleInput(paste(full));
    p.handleInput('\x1b[120u');
    assert.equal(inputLine(p), line('a'.repeat(MAX_QUERY_INPUT_CHARS - 1)));
  });

  it('applies a printable key bound to undo at the cap', () => {
    const p = picker();
    p.handleInput(paste(full));
    p.handleInput('u');
    assert.equal(inputLine(p), line(''));
  });

  it('still rejects an unbound printable key at the cap', () => {
    const p = picker();
    p.handleInput(paste(full));
    p.handleInput('y');
    p.handleInput('\x1b[121u');
    assert.equal(inputLine(p), line(full));
  });
});
