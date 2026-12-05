import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPasteExpander } from '../extensions/paste-expand/expander.ts';

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');
const KEY_RELEASE = '\x1b[97;1:3u';

function fakeEditor() {
  const editor = {
    text: '',
    getTextCalls: 0,
    setTextCalls: [] as string[],
    getText: () => {
      editor.getTextCalls++;
      return editor.text;
    },
    setText: (text: string) => {
      editor.setTextCalls.push(text);
      editor.text = text;
    },
  };
  return editor;
}

// Mirrors pi applying input the listener let through: typed text and pastes (with CRLF
// normalized, collapsed or not) reach the editor; other escape sequences do not.
function send(listener: (data: string) => unknown, editor: ReturnType<typeof fakeEditor>, data: string) {
  const result = listener(data);
  if (result !== undefined) return result;
  if (data.startsWith('\x1b[200~')) editor.text += data.slice(6, -6).replace(/\r\n?/g, '\n');
  else if (!data.startsWith('\x1b')) editor.text += data;
  return result;
}

function setup() {
  const editor = fakeEditor();
  const expansions: string[] = [];
  const releaseChecks: string[] = [];
  const listener = createPasteExpander(editor, {
    isKeyRelease: (data) => {
      releaseChecks.push(data);
      return data === KEY_RELEASE;
    },
    onExpand: () => expansions.push(editor.text),
  });
  return { editor, expansions, releaseChecks, listener, send: (data: string) => send(listener, editor, data) };
}

describe('createPasteExpander', () => {
  it('lets the first large paste through', () => {
    const { editor, send } = setup();
    assert.equal(send(paste(lines(11))), undefined);
    assert.deepEqual(editor.setTextCalls, []);
  });

  it('consumes an identical large paste that follows immediately and expands the editor text', () => {
    const { editor, send } = setup();
    send('a');
    send(paste(lines(11)));
    assert.deepEqual(send(paste(lines(11))), { consume: true });
    assert.deepEqual(editor.setTextCalls, [`a${lines(11)}`]);
  });

  it('reports each expansion after the editor text is set', () => {
    const { expansions, send } = setup();
    send(paste(lines(11)));
    assert.deepEqual(expansions, []);
    send(paste(lines(11)));
    assert.deepEqual(expansions, [lines(11)]);
    send(paste(lines(10)));
    send(paste(lines(10)));
    assert.deepEqual(expansions, [lines(11)]);
  });

  it('treats a paste of more than 1000 characters as collapsed', () => {
    const { send } = setup();
    send(paste('x'.repeat(1001)));
    assert.deepEqual(send(paste('x'.repeat(1001))), { consume: true });
  });

  it('lets a repeated paste through when pi would not have collapsed it', () => {
    for (const text of [lines(10), 'x'.repeat(1000)]) {
      const { editor, send } = setup();
      send(paste(text));
      assert.equal(send(paste(text)), undefined);
      assert.deepEqual(editor.setTextCalls, []);
    }
  });

  it('counts lines after normalizing CRLF line endings', () => {
    const { send } = setup();
    const text = lines(11).replaceAll('\n', '\r\n');
    send(paste(text));
    assert.deepEqual(send(paste(text)), { consume: true });
  });

  it('lets a different second paste through', () => {
    const { send } = setup();
    send(paste(lines(11)));
    assert.equal(send(paste(lines(12))), undefined);
  });

  it('lets the repeat through when other input came between the pastes', () => {
    const { send } = setup();
    send(paste(lines(11)));
    send('a');
    assert.equal(send(paste(lines(11))), undefined);
  });

  it('ignores key release events between the pastes', () => {
    const { send } = setup();
    send(paste(lines(11)));
    send(KEY_RELEASE);
    assert.deepEqual(send(paste(lines(11))), { consume: true });
  });

  it('lets a third identical paste through after expanding', () => {
    const { send } = setup();
    send(paste(lines(11)));
    send(paste(lines(11)));
    assert.equal(send(paste(lines(11))), undefined);
  });

  it('lets the repeat through when the first paste did not reach the editor', () => {
    const editor = fakeEditor();
    const listener = createPasteExpander(editor, { isKeyRelease: () => false, onExpand: () => {} });
    listener(paste(lines(11)));
    assert.equal(listener(paste(lines(11))), undefined);
    assert.deepEqual(editor.setTextCalls, []);
  });

  it('does not read the editor on a first large paste', () => {
    const { editor, send } = setup();
    send('a');
    send(paste(lines(11)));
    assert.equal(editor.getTextCalls, 0);
  });

  it('does not read the editor on a large paste that differs from the previous one', () => {
    const { editor, send } = setup();
    send(paste(lines(11)));
    send(paste(lines(12)));
    assert.equal(editor.getTextCalls, 0);
  });

  it('does not run release detection on a complete paste frame', () => {
    const { releaseChecks, send } = setup();
    send(paste(lines(11)));
    send(paste('x'));
    assert.deepEqual(releaseChecks, []);
  });

  it('drops control characters other than newlines before the size check', () => {
    const { send } = setup();
    const text = `${'\x07'.repeat(5)}${'x'.repeat(996)}`;
    send(paste(text));
    assert.equal(send(paste(text)), undefined);
  });

  it('decodes CSI-u Ctrl+J into a newline before counting lines', () => {
    const { editor, listener } = setup();
    const text = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join('\x1b[106;5u');
    listener(paste(text));
    editor.text = lines(11);
    assert.deepEqual(listener(paste(text)), { consume: true });
  });
});
