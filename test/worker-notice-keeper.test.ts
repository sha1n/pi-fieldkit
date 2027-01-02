import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AutocompleteProvider } from '@earendil-works/pi-tui';
import { createDraftKeeper } from '../extensions/worker-notice/keeper.ts';
import { editorTui } from './helpers/editor-tui.ts';
import { orcaNotice, orcaRepeatNotice, rexNotice } from './helpers/worker-notices.ts';

const ENTER = '\r';
const LEFT = '\x1b[D';
const BACKSPACE = '\x7f';
const REX = rexNotice();
const ORCA = orcaNotice();
const ORCA_REPEAT = orcaRepeatNotice();
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const PASTED_NOTICE = paste(REX);
/** Inputs that reach pi as one sequence instead of one character at a time. */
const SEQUENCES: ReadonlySet<string> = new Set([ENTER, LEFT, BACKSPACE, PASTED_NOTICE]);
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');
const NOTICE_PLACES = { start: `${REX} fix the footer`, middle: `fix the${REX} footer`, end: `fix the footer${REX}` };
const isSubmit = (data: string) => data === ENTER;

/** Resolves after every microtask queued so far has run. */
const microtask = () => Promise.resolve();

function fakeSetup(text: string) {
  const editor = {
    text,
    getTextCalls: 0,
    setTextCalls: [] as string[],
    getText: () => {
      editor.getTextCalls++;
      return editor.text;
    },
    setText: (value: string) => {
      editor.setTextCalls.push(value);
      // As pi-tui's Editor does, so the text read back can differ from the text set.
      editor.text = value.replaceAll('\t', '    ');
    },
  };
  const submitted: string[] = [];
  const listener = createDraftKeeper(editor, { isSubmit });
  /**
   * Enter as pi handles it when the editor has focus: the listener runs, then the editor clears and submits.
   * `left` is the text the submit handler sets in the editor.
   */
  const enter = (left = '') => {
    assert.equal(listener(ENTER), undefined);
    const value = editor.text.trim();
    editor.text = left;
    submitted.push(value);
  };
  /** Typed text as pi handles it when the editor has focus: each character passes the listener, then is inserted. */
  const type = (typed: string) => {
    for (const char of typed) {
      assert.equal(listener(char), undefined);
      editor.text += char;
    }
  };
  return { editor, listener, submitted, enter, type };
}

describe('createDraftKeeper with a fake editor', () => {
  it('submits only the notice and puts the draft back', async () => {
    const { editor, submitted, enter } = fakeSetup(`fix the${REX} footer`);
    enter();
    await microtask();
    assert.deepEqual(submitted, [REX]);
    assert.deepEqual(editor.setTextCalls, [REX, 'fix the footer']);
  });

  it('passes the draft back with its tabs, spaces and newlines', async () => {
    const { editor, enter } = fakeSetup(`  a\tb \n\n${ORCA}\n\tc  \n`);
    enter();
    await microtask();
    assert.deepEqual(editor.setTextCalls, [ORCA, '  a\tb \n\tc  \n']);
  });

  it('submits several notices as one text, in order', async () => {
    const { editor, submitted, enter } = fakeSetup(`one ${REX}two\n${ORCA}\n three\n${ORCA_REPEAT}\n`);
    enter();
    await microtask();
    assert.deepEqual(submitted, [`${REX}\n${ORCA}\n${ORCA_REPEAT}`]);
    assert.equal(editor.text, 'one two three');
  });

  it('leaves the editor untouched when it holds a notice alone or with whitespace', async () => {
    for (const text of [REX, `\n${ORCA}\n`, ` \t\n${REX}\n  `, `${REX}\n${ORCA}\n`]) {
      const { editor, submitted, enter } = fakeSetup(text);
      enter();
      await microtask();
      assert.deepEqual(editor.setTextCalls, []);
      assert.deepEqual(submitted, [text.trim()]);
      assert.equal(editor.text, '');
    }
  });

  it('leaves the editor untouched when it holds no notice', async () => {
    for (const text of ['', 'fix the footer', '!echo hi', `draft ${rexNotice({ event: 'started' })}`]) {
      const { editor, enter } = fakeSetup(text);
      enter();
      await microtask();
      assert.deepEqual(editor.setTextCalls, []);
    }
  });

  it('does not read the editor on a key that does not submit', async () => {
    const { editor, listener } = fakeSetup(`draft${REX}`);
    for (const data of ['a', '\n', '\x1b[A', '\x1b[13;1:3u', paste(REX)]) assert.equal(listener(data), undefined);
    await microtask();
    assert.equal(editor.getTextCalls, 0);
    assert.deepEqual(editor.setTextCalls, []);
  });

  it('strips control characters from the notice and the draft, keeping tabs and newlines', async () => {
    const { editor, enter } = fakeSetup(`a\x9b31m\tb\x7f\n${rexNotice({ title: 'Fix\x07 the\x1b[2J footer' })}\x00c`);
    enter();
    await microtask();
    assert.deepEqual(editor.setTextCalls, [rexNotice({ title: 'Fix the[2J footer' }), 'a31m\tb\nc']);
  });

  it('strips control characters from the original text it puts back when nothing was submitted', async () => {
    const { editor, listener } = fakeSetup(`a\x9b31m\tb${REX}\x7fc`);
    listener(ENTER);
    await microtask();
    assert.deepEqual(editor.setTextCalls, [REX, `a31m\tb${REX}c`]);
  });

  it('puts the original text back when the editor changed the notice text it was given', async () => {
    const notice = rexNotice({ title: 'Fix\tthe footer' });
    const { editor, listener } = fakeSetup(`draft${notice}`);
    listener(ENTER);
    await microtask();
    assert.deepEqual(editor.setTextCalls, [notice, `draft${notice}`]);
  });

  it('strips control characters from text that submitting left in the editor', async () => {
    const { editor, enter } = fakeSetup(`draft${REX}`);
    enter(' more\x9b');
    await microtask();
    assert.equal(editor.setTextCalls.at(-1), 'draft more');
  });

  for (const [place, original] of Object.entries(NOTICE_PLACES)) {
    it(`leaves the editor alone when a dialog restored a text with the notice at its ${place}`, async () => {
      const { editor, listener } = fakeSetup(original);
      listener(ENTER);
      editor.text = original;
      await microtask();
      assert.deepEqual(editor.setTextCalls, [REX]);
      assert.equal(editor.text, original);
    });
  }

  for (const [name, data] of [
    ['a letter', 'a'],
    ['an arrow key', LEFT],
    ['a key release', '\x1b[13;1:3u'],
    ['a paste', PASTED_NOTICE],
  ]) {
    it(`puts the draft back once, before ${name} that follows Enter is handled`, async () => {
      const { editor, listener, enter } = fakeSetup(`draft${REX}`);
      enter();
      assert.equal(listener(data), undefined);
      assert.deepEqual(editor.setTextCalls, [REX, 'draft']);
      await microtask();
      assert.deepEqual(editor.setTextCalls, [REX, 'draft']);
    });
  }

  it('does not read the editor again after the input that follows Enter put the draft back', async () => {
    const { editor, enter, type } = fakeSetup(`draft${REX}`);
    enter();
    type('a');
    const { getTextCalls } = editor;
    type('b');
    await microtask();
    assert.equal(editor.getTextCalls, getTextCalls);
    assert.equal(editor.text, 'draftab');
  });

  it('puts the draft back once, before it reads the editor for the next Enter', async () => {
    const { editor, submitted, enter, type } = fakeSetup(`draft${REX}`);
    enter();
    type(`more${REX}`);
    enter();
    await microtask();
    assert.deepEqual(submitted, [REX, REX]);
    assert.deepEqual(editor.setTextCalls, [REX, 'draft', REX, 'draftmore']);
  });

  it('does not put the draft back again after the next Enter submitted it', async () => {
    const { editor, submitted, enter } = fakeSetup(`draft${REX}`);
    enter();
    enter();
    await microtask();
    assert.deepEqual(submitted, [REX, 'draft']);
    assert.deepEqual(editor.setTextCalls, [REX, 'draft']);
    assert.equal(editor.text, '');
  });

  it('leaves pure Rex batches and whitespace-only residual drafts untouched', async () => {
    const rexA = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
    const rexB = rexNotice({ event: 'blocked', title: 'Worker B', pane: 'block:2' });
    for (const text of [`${rexA} ${rexB}`, `${rexA}\n${rexB}`, `  ${rexA} ${rexB}\n`, `\t${rexA}\n${rexB}  `]) {
      const { editor, submitted, enter } = fakeSetup(text);
      enter();
      await microtask();
      assert.deepEqual(editor.setTextCalls, []);
      assert.deepEqual(submitted, [text.trim()]);
      assert.equal(editor.text, '');
    }
  });

  it('isolates a space-separated or LF-separated Rex batch once and restores the draft without the separator', async () => {
    const rexA = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
    const rexB = rexNotice({ event: 'gone', title: 'Worker B', pane: 'block:2' });
    for (const separator of [' ', '\n']) {
      const { editor, submitted, enter } = fakeSetup(`foo${rexA}${separator}${rexB}bar`);
      enter();
      await microtask();
      assert.deepEqual(submitted, [`${rexA}\n${rexB}`]);
      assert.deepEqual(editor.setTextCalls, [`${rexA}\n${rexB}`, 'foobar']);
    }
  });

  it('isolates urgent and repeated Rex notices out of a shell-like draft', async () => {
    const blocked = rexNotice({ event: 'blocked', title: 'Worker B', pane: 'block:2' });
    const error = rexNotice({ event: 'error', title: 'Worker C', pane: 'block:3' });
    const { editor, submitted, enter } = fakeSetup(`!echo hi${blocked} ${error} ${blocked}`);
    enter();
    await microtask();
    assert.deepEqual(submitted, [`${blocked}\n${error}\n${blocked}`]);
    assert.deepEqual(editor.setTextCalls, [`${blocked}\n${error}\n${blocked}`, '!echo hi']);
  });

  it('preserves non-batch gaps when restoring a draft around consecutive Rex notices', async () => {
    const rexA = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
    const rexB = rexNotice({ event: 'timeout', title: 'Worker B', pane: 'block:2' });
    for (const gap of ['  ', '\t']) {
      const { editor, submitted, enter } = fakeSetup(`foo${rexA}${gap}${rexB}bar`);
      enter();
      await microtask();
      assert.deepEqual(submitted, [`${rexA}\n${rexB}`]);
      assert.deepEqual(editor.setTextCalls, [`${rexA}\n${rexB}`, `foo${gap}bar`]);
    }
  });

  it('strips control characters from a Rex batch and its restored draft while keeping tabs and newlines', async () => {
    const dirtyA = rexNotice({ event: 'settled', title: 'Fix\x07 A', pane: 'block:1' });
    const dirtyB = rexNotice({ event: 'error', title: 'Fix\x1b[2J B', pane: 'block:2' });
    const cleanA = rexNotice({ event: 'settled', title: 'Fix A', pane: 'block:1' });
    const cleanB = rexNotice({ event: 'error', title: 'Fix[2J B', pane: 'block:2' });
    const { editor, enter } = fakeSetup(`a\x9b31m\t\n${dirtyA} ${dirtyB}\x7fb`);
    enter();
    await microtask();
    assert.deepEqual(editor.setTextCalls, [`${cleanA}\n${cleanB}`, 'a31m\t\nb']);
  });
});

function realSetup() {
  const tui = editorTui();
  const results: unknown[] = [];
  /** Texts the keeper set, in order. */
  const setTextCalls: string[] = [];
  const access = {
    getText: tui.access.getText,
    setText: (text: string) => {
      setTextCalls.push(text);
      tui.access.setText(text);
    },
  };
  const listener = createDraftKeeper(access, { isSubmit });
  tui.addInputListener((data) => {
    const result = listener(data);
    results.push(result);
    return result;
  });
  return { ...tui, results, setTextCalls };
}

describe("createDraftKeeper with pi-tui's editor", () => {
  for (const [name, notice, typed] of [
    ['a Rex notice', REX, REX],
    ['an Orca notice', ORCA, `\n${ORCA}\n`],
    ['an Orca notice after an unacknowledged delivery', ORCA_REPEAT, `\n${ORCA_REPEAT}\n`],
  ]) {
    it(`submits only ${name} typed into a draft and keeps the draft`, async () => {
      const { editor, submitted, type, press } = realSetup();
      type('first line\nsecond line');
      type(typed);
      press(ENTER);
      await microtask();
      assert.deepEqual(submitted, [notice]);
      assert.equal(editor.getText(), 'first line\nsecond line');
    });

    it(`submits ${name} alone and leaves the editor empty`, async () => {
      const { editor, submitted, type, press } = realSetup();
      type(typed);
      press(ENTER);
      await microtask();
      assert.deepEqual(submitted, [notice]);
      assert.equal(editor.getText(), '');
    });

    for (const draft of ['!echo hi', '!!echo hi', '/model', '/compact keep the plan']) {
      it(`keeps the draft "${draft}" out of the submission of ${name}`, async () => {
        const { editor, submitted, type, press } = realSetup();
        type(draft);
        type(typed);
        press(ENTER);
        await microtask();
        assert.deepEqual(submitted, [notice]);
        assert.equal(editor.getText(), draft);
      });
    }
  }

  it('keeps a draft when the notice was typed at a cursor inside it', async () => {
    const { editor, submitted, type, press } = realSetup();
    type('fix the footer');
    for (let i = 0; i < 'footer'.length; i++) press('\x1b[D');
    type(REX);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [REX]);
    assert.equal(editor.getText(), 'fix the footer');
  });

  it('submits the kept draft on the next Enter', async () => {
    const { editor, submitted, type, press } = realSetup();
    type(`fix the footer${REX}`);
    press(ENTER);
    await microtask();
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [REX, 'fix the footer']);
    assert.equal(editor.getText(), '');
  });

  it('keeps the draft through notices that arrive one after the other', async () => {
    const { editor, submitted, type, press } = realSetup();
    type('fix the footer');
    for (const typed of [REX, `\n${ORCA}\n`]) {
      type(typed);
      press(ENTER);
      await microtask();
    }
    assert.deepEqual(submitted, [REX, ORCA]);
    assert.equal(editor.getText(), 'fix the footer');
  });

  it('appends text typed after Enter in the same input chunk to the draft', async () => {
    const { editor, submitted, type, press } = realSetup();
    type(`fix the${REX}`);
    press(ENTER);
    type(' footer');
    await microtask();
    assert.deepEqual(submitted, [REX]);
    assert.equal(editor.getText(), 'fix the footer');
  });

  it('keeps the draft when a second notice and its Enter arrive in the same input chunk', async () => {
    const { editor, submitted, type, press } = realSetup();
    type(`fix the footer${REX}`);
    press(ENTER);
    type(`\n${ORCA}\n`);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [REX, ORCA]);
    assert.equal(editor.getText(), 'fix the footer');
  });

  it('lets a focused dialog have the Enter and puts the original editor text back', async () => {
    const { editor, submitted, type, press, openDialog } = realSetup();
    const original = `fix the${REX} footer`;
    type(original);
    const received = openDialog();
    press(ENTER);
    await microtask();
    assert.deepEqual(received, [ENTER]);
    assert.deepEqual(submitted, []);
    assert.equal(editor.getText(), original);
  });

  it('keeps text that reaches the editor after Enter closed a dialog', async () => {
    const { editor, submitted, type, press, openDialog, focusEditor } = realSetup();
    const original = `fix the footer${REX}`;
    type(original);
    openDialog(focusEditor);
    press(ENTER);
    type(' now');
    await microtask();
    assert.deepEqual(submitted, []);
    assert.equal(editor.getText(), `${original} now`);
  });

  for (const [place, original] of Object.entries(NOTICE_PLACES)) {
    it(`leaves the text a closing dialog restored with the notice at its ${place}`, async () => {
      const { editor, submitted, setTextCalls, type, press, openRestoringDialog } = realSetup();
      type(original);
      const received = openRestoringDialog();
      press(ENTER);
      await microtask();
      assert.deepEqual(received, [ENTER]);
      assert.deepEqual(submitted, []);
      assert.equal(editor.getText(), original);
      assert.deepEqual(setTextCalls, [REX]);
    });
  }

  it('keeps text typed after a closing dialog restored the editor', async () => {
    const { editor, submitted, setTextCalls, type, press, openRestoringDialog } = realSetup();
    const original = `${REX} fix the footer`;
    type(original);
    openRestoringDialog();
    press(ENTER);
    type(' now');
    await microtask();
    assert.deepEqual(submitted, []);
    assert.equal(editor.getText(), `${original} now`);
    assert.deepEqual(setTextCalls, [REX]);
  });

  for (const [name, input, expected] of [
    ['a second notice after more text', [`draft${REX}`, ENTER, 'more', REX, ENTER], { submitted: [REX, REX], text: 'draftmore' }],
    ['three notices', ['a', REX, ENTER, 'b', REX, ENTER, 'c', REX, ENTER], { submitted: [REX, REX, REX], text: 'abc' }],
    ['more text and Enter without a notice', [`draft${REX}`, ENTER, ' more', ENTER], { submitted: [REX, 'draft more'], text: '' }],
    ['a second Enter alone', [`draft${REX}`, ENTER, ENTER], { submitted: [REX, 'draft'], text: '' }],
    ['the same draft and notice twice', ['a', REX, ENTER, 'a', REX, ENTER], { submitted: [REX, REX], text: 'aa' }],
    ['the same draft and notice again without Enter', ['a', REX, ENTER, 'a', REX, 'b'], { submitted: [REX], text: `aa${REX}b` }],
    ['the same notice again without Enter', [`fix the${REX} footer`, ENTER, REX], { submitted: [REX], text: `fix the footer${REX}` }],
    ['the same notice and more text without Enter', [`${REX}draft`, ENTER, REX, ' more'], { submitted: [REX], text: `draft${REX} more` }],
    ['the same notice pasted without Enter', [`${REX}draft`, ENTER, PASTED_NOTICE], { submitted: [REX], text: `draft${REX}` }],
    ['a cursor key and more text', [`draft${REX}`, ENTER, LEFT, 'X'], { submitted: [REX], text: 'drafXt' }],
    ['a backspace', [`draft${REX}`, ENTER, BACKSPACE], { submitted: [REX], text: 'draf' }],
  ] as const) {
    for (const chunks of ['one input chunk', 'separate input chunks']) {
      it(`handles ${name} in ${chunks}`, async () => {
        const { editor, submitted, type, press } = realSetup();
        for (const data of input) {
          if (SEQUENCES.has(data)) press(data);
          else type(data);
          if (chunks === 'separate input chunks') await microtask();
        }
        await microtask();
        assert.deepEqual({ submitted, text: editor.getText() }, expected);
      });
    }
  }

  it('puts the original text back before a dialog that stays open gets the next input', async () => {
    const { editor, submitted, setTextCalls, type, press, openDialog } = realSetup();
    const original = `${REX} fix the footer`;
    type(original);
    const received = openDialog();
    press(ENTER);
    press('x');
    assert.equal(editor.getText(), original);
    await microtask();
    assert.deepEqual(received, [ENTER, 'x']);
    assert.deepEqual(submitted, []);
    assert.equal(editor.getText(), original);
    assert.deepEqual(setTextCalls, [REX, original]);
  });

  for (const [name, left] of [
    ['the notice', `${REX} again`],
    ['the original text', `${REX} draft again`],
  ]) {
    it(`puts the draft before text that submitting left in the editor when it starts with ${name}`, async () => {
      const { editor, submitted, type, press } = realSetup();
      type(`${REX} draft`);
      editor.onSubmit = (text) => {
        submitted.push(text);
        editor.setText(left);
      };
      press(ENTER);
      await microtask();
      assert.deepEqual(submitted, [REX]);
      assert.equal(editor.getText(), ` draft${left}`);
    });
  }

  it('submits a text whose only worker suffix follows a blank title unchanged', async () => {
    const { editor, submitted, setTextCalls, type, press } = realSetup();
    const text = 'draft [rex-worker] settled: secret [rex-worker] error: (worker p)';
    type(text);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [text]);
    assert.equal(editor.getText(), '');
    assert.deepEqual(setTextCalls, []);
  });

  it('puts the original text back when submitting is disabled', async () => {
    const { editor, submitted, type, press } = realSetup();
    const original = `fix the\n${ORCA}\n footer`;
    type(original);
    editor.disableSubmit = true;
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, []);
    assert.equal(editor.getText(), original);
  });

  it('submits the notice instead of applying an open autocomplete suggestion', async () => {
    const { editor, submitted, type, press } = realSetup();
    const provider: AutocompleteProvider = {
      getSuggestions: async () => ({ prefix: 'sr', items: ['src/', 'srv/'].map((value) => ({ value, label: value })) }),
      applyCompletion: () => ({ lines: ['completed'], cursorLine: 0, cursorCol: 9 }),
    };
    editor.setAutocompleteProvider(provider);
    type(`${REX} look at sr`);
    press('\t');
    await new Promise(setImmediate);
    assert.equal(editor.isShowingAutocomplete(), true);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [REX]);
    assert.equal(editor.getText(), ' look at sr');
    assert.equal(editor.isShowingAutocomplete(), false);
  });

  it('puts the full text of a collapsed paste back into the draft', async () => {
    const { editor, submitted, type, press } = realSetup();
    type('see ');
    press(paste(lines(20)));
    assert.match(editor.getText(), /^see \[paste #1 /);
    type(REX);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [REX]);
    assert.equal(editor.getText(), `see ${lines(20)}`);
  });

  it('never consumes or replaces input', async () => {
    const { results, type, press, openDialog } = realSetup();
    type(`draft${REX}`);
    press(ENTER);
    await microtask();
    press(ENTER);
    type(REX);
    press(ENTER);
    press(paste(`draft${REX}`));
    openDialog();
    press(ENTER);
    await microtask();
    assert.ok(results.length > 0);
    assert.ok(results.every((result) => result === undefined));
  });

  it('isolates a space-separated Rex batch typed at a cursor inside a draft', async () => {
    const rexA = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
    const rexB = rexNotice({ event: 'blocked', title: 'Worker B', pane: 'block:2' });
    const { editor, submitted, type, press } = realSetup();
    type('foobar');
    for (let i = 0; i < 'bar'.length; i++) press(LEFT);
    type(`${rexA} ${rexB}`);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [`${rexA}\n${rexB}`]);
    assert.equal(editor.getText(), 'foobar');
  });

  it('submits a pure Rex batch unchanged and leaves the editor empty', async () => {
    const rexA = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
    const rexB = rexNotice({ event: 'gone', title: 'Worker B', pane: 'block:2' });
    const { editor, submitted, setTextCalls, type, press } = realSetup();
    type(`${rexA} ${rexB}`);
    press(ENTER);
    await microtask();
    assert.deepEqual(submitted, [`${rexA} ${rexB}`]);
    assert.equal(editor.getText(), '');
    assert.deepEqual(setTextCalls, []);
  });

  it('lets a focused dialog take Enter on a draft with a Rex batch and restores the original text', async () => {
    const rexA = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
    const rexB = rexNotice({ event: 'error', title: 'Worker B', pane: 'block:2' });
    const { editor, submitted, type, press, openDialog } = realSetup();
    const original = `foo${rexA} ${rexB}bar`;
    type(original);
    const received = openDialog();
    press(ENTER);
    await microtask();
    assert.deepEqual(received, [ENTER]);
    assert.deepEqual(submitted, []);
    assert.equal(editor.getText(), original);
  });
});
