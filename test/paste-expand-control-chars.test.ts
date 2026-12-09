import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPasteExpander } from '../extensions/paste-expand/expander.ts';

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const lines = (count: number, suffix = '') => Array.from({ length: count }, (_, i) => `line ${i + 1}${suffix}`).join('\n');

// Pi 1.8.0's Editor.handlePaste removes code points below 32 except newline (tabs become spaces first) and keeps DEL
// and C1 controls, so marker contents expanded by getText can hold them; surrounding editor text can hold anything.
function setup(initial: string) {
  const editor = {
    text: initial,
    setTextCalls: [] as string[],
    getText: () => editor.text,
    setText: (text: string) => {
      editor.setTextCalls.push(text);
      editor.text = text;
    },
  };
  const listener = createPasteExpander(editor, { isKeyRelease: () => false, onExpand() {} });
  const send = (data: string) => {
    const result = listener(data);
    if (result === undefined && data.startsWith('\x1b[200~')) editor.text += data.slice(6, -6).replace(/\r\n?/g, '\n');
    return result;
  };
  return { editor, send };
}

const CONTROLS_EXCEPT_NEWLINE_AND_TAB = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/;

/** True when every line of `text` is free of controls other than tabs. */
const clean = (text: string) => text.split('\n').every((line) => !CONTROLS_EXCEPT_NEWLINE_AND_TAB.test(line));

describe('paste expansion control characters', () => {
  it('removes DEL and C1 controls of the repeated paste from the expanded editor text', () => {
    const block = lines(11, ' \x7f\x85\x9b31m\x9d0;t\x9c');
    const { editor, send } = setup('');
    send(paste(block));
    assert.deepEqual(send(paste(block)), { consume: true });
    assert.deepEqual(editor.setTextCalls, [lines(11, ' 31m0;t')]);
  });

  it('removes controls that other markers and the surrounding text bring into the expanded editor text', () => {
    const block = lines(11);
    const other = 'other paste\x9b2J\x7fend\n\x1b]52;c;aGk=\x07 next';
    const { editor, send } = setup(`start\x1b[31m ${other}\n`);
    send(paste(block));
    send(paste(block));
    assert.equal(editor.setTextCalls.length, 1);
    const [expanded] = editor.setTextCalls;
    assert.ok(clean(expanded), JSON.stringify(expanded));
    assert.equal(expanded, `start[31m other paste2Jend\n]52;c;aGk= next\n${block}`);
  });

  it('keeps ordinary text, newlines and tabs of the expanded editor text unchanged', () => {
    const block = lines(11, ' café 😀');
    const before = 'intro\twith tab\n\nblank line above\n';
    const { editor, send } = setup(before);
    send(paste(block));
    send(paste(block));
    assert.deepEqual(editor.setTextCalls, [before + block]);
  });

  it('sanitizes the editor text on every expansion, including a later repeat of another paste', () => {
    const first = lines(11, '\x85');
    const second = lines(12, '\x9f');
    const { editor, send } = setup('');
    send(paste(first));
    send(paste(first));
    editor.text += '\x7f';
    send(paste(second));
    send(paste(second));
    assert.equal(editor.setTextCalls.length, 2);
    for (const call of editor.setTextCalls) assert.ok(clean(call), JSON.stringify(call));
    assert.equal(editor.setTextCalls[1], `${lines(11)}${lines(12)}`);
  });
});
