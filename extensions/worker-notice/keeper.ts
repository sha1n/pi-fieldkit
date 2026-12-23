import { stripControlCharsByLine } from '../../lib/terminal.ts';
import { splitWorkerNotices } from './notice.ts';

export interface DraftEditor {
  /** Editor text with paste markers already replaced by their content. */
  getText(): string;
  setText(text: string): void;
}

export interface DraftKeeperOptions {
  /** Whether the terminal input is the key that submits the editor. */
  isSubmit(data: string): boolean;
}

/**
 * Returns a terminal input listener that, when the submit key arrives while the editor holds worker notices and a
 * draft, leaves only the notices for pi to submit and puts the draft back afterwards. It never consumes input.
 */
export function createDraftKeeper(editor: DraftEditor, options: DraftKeeperOptions): (data: string) => undefined {
  const setText = (text: string) => editor.setText(stripControlCharsByLine(text, { keepTabs: true }));

  let restoreDraft: (() => void) | undefined;
  const settle = () => {
    const restore = restoreDraft;
    restoreDraft = undefined;
    restore?.();
  };

  return (data) => {
    // pi dispatches a chunk of input key by key without a microtask in between. Settling before each key means nothing
    // is typed between the submit key and the restore.
    settle();
    if (!options.isSubmit(data)) return;
    const original = editor.getText();
    const { notices, draft } = splitWorkerNotices(original);
    if (notices.length === 0 || draft.trim() === '') return;

    setText(notices.join('\n'));
    // The editor can change the text it is given, such as tabs to spaces.
    const submission = editor.getText();
    // pi hands the key to the focused component right after its listeners and does not tell extensions which one that
    // is. By the restore the editor has cleared itself if it submitted; if not, it still holds the notices.
    restoreDraft = () => {
      const current = editor.getText();
      // A dialog that this key closed can have restored the editor text it saved when it opened.
      if (current === original) return;
      setText(current === submission ? original : draft + current);
    };
    queueMicrotask(settle);
  };
}
