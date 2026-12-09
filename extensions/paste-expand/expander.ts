import { stripControlCharsByLine } from '../../lib/terminal.ts';

export interface ExpandableEditor {
  /** Editor text with paste markers already replaced by their content. */
  getText(): string;
  /** Replaces the editor text; pi drops its paste markers when the text is set. */
  setText(text: string): void;
}

export interface PasteExpanderOptions {
  isKeyRelease(data: string): boolean;
  /** Called after the editor text is replaced by its expanded form. */
  onExpand(): void;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

// Mirrors the cleanup and size check in pi-tui's Editor.handlePaste. pi exposes no API that
// reports whether a paste was collapsed, so this must follow pi-tui if its rules change.
function editorPasteText(content: string): string {
  return content
    .replace(/\x1b\[(\d+);5u/g, (match, code: string) => {
      const cp = Number(code);
      if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
      if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
      return match;
    })
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\x00-\x09\x0b-\x1f]/g, '');
}

function isCollapsed(text: string): boolean {
  if (text.length > 1000) return true;
  let newlines = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (++newlines >= 10) return true;
  }
  return false;
}

function pasteContent(data: string): string | undefined {
  if (!data.startsWith(PASTE_START) || !data.endsWith(PASTE_END)) return undefined;
  return data.slice(PASTE_START.length, -PASTE_END.length);
}

/**
 * Returns a terminal input listener that expands pi's collapsed paste markers when the same
 * large text is pasted twice in a row: the second paste is swallowed and every marker in the
 * editor is replaced by its content.
 */
export function createPasteExpander(editor: ExpandableEditor, options: PasteExpanderOptions) {
  let lastCollapsed: string | undefined;

  return (data: string): { consume: true } | undefined => {
    const content = pasteContent(data);
    if (content === undefined) {
      if (!options.isKeyRelease(data)) lastCollapsed = undefined;
      return undefined;
    }
    const previous = lastCollapsed;
    lastCollapsed = undefined;

    const text = editorPasteText(content);
    if (!isCollapsed(text)) return undefined;
    // Reading the editor expands every marker in it, so it waits until a repeat is possible.
    if (text === previous) {
      const editorText = editor.getText();
      if (editorText.includes(text)) {
        // pi-tui keeps DEL and C1 controls in pasted text, and other markers or typed text can hold controls too.
        editor.setText(stripControlCharsByLine(editorText, { keepTabs: true }));
        options.onExpand();
        return { consume: true };
      }
    }
    lastCollapsed = text;
    return undefined;
  };
}
