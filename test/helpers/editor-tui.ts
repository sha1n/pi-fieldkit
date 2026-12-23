import { type Component, Editor, isKeyRelease, type Terminal, type TuiInputListener, TuiMainScreen } from '@earendil-works/pi-tui';

const plain = (text: string) => text;
const EDITOR_THEME = {
  borderColor: plain,
  selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
};

export interface EditorTui {
  readonly editor: Editor;
  /** Texts the editor submitted, in order. */
  readonly submitted: string[];
  /** The editor access pi gives extensions as `ctx.ui.getEditorText` and `ctx.ui.setEditorText`. */
  readonly access: { getText(): string; setText(text: string): void };
  addInputListener(listener: TuiInputListener): () => void;
  /** Delivers one input sequence as the terminal does: to the input listeners, then to the focused component. */
  press(data: string): void;
  /** Delivers `text` one character at a time, as pi splits typed input that arrives in one chunk. */
  type(text: string): void;
  /** Focuses a component that records its input, as a dialog does, and returns that record. */
  openDialog(onInput?: (data: string) => void): string[];
  /**
   * Opens a dialog as pi's `ctx.ui.custom` does without an overlay: it saves the editor text, and its first input
   * closes it, which focuses the editor and sets the saved text again.
   */
  openRestoringDialog(): string[];
  focusEditor(): void;
}

/** pi-tui's real Editor, focused in a real TUI whose terminal is a fake. The TUI draws nothing. */
export function editorTui(): EditorTui {
  let deliver: (data: string) => void = () => {
    throw new Error('the TUI did not start its terminal');
  };
  const terminal: Terminal = {
    start: (onInput) => {
      deliver = onInput;
    },
    stop() {},
    async drainInput() {},
    write() {},
    columns: 120,
    rows: 40,
    kittyProtocolActive: false,
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  const tui = new TuiMainScreen(terminal);
  const editor = new Editor(tui, EDITOR_THEME);
  const submitted: string[] = [];
  editor.onSubmit = (text) => void submitted.push(text);
  tui.addChild(editor);
  tui.setFocus(editor);
  tui.start();
  // Input is still dispatched after stop(), which only ends drawing and its timers.
  tui.stop();

  const press = (data: string) => deliver(data);
  const openDialog = (onInput?: (data: string) => void) => {
    const received: string[] = [];
    const dialog: Component = {
      render: () => [],
      invalidate() {},
      handleInput: (data) => {
        if (isKeyRelease(data)) return;
        received.push(data);
        onInput?.(data);
      },
    };
    tui.addChild(dialog);
    tui.setFocus(dialog);
    return received;
  };
  return {
    editor,
    submitted,
    access: { getText: () => editor.getExpandedText(), setText: (text) => editor.setText(text) },
    addInputListener: (listener) => tui.addInputListener(listener),
    press,
    type: (text) => {
      for (const char of text) press(char);
    },
    openDialog,
    openRestoringDialog: () => {
      const savedText = editor.getExpandedText();
      return openDialog(() => {
        tui.setFocus(editor);
        editor.setText(savedText);
      });
    },
    focusEditor: () => tui.setFocus(editor),
  };
}
