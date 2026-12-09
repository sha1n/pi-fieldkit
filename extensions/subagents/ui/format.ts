import { visibleWidth } from '@earendil-works/pi-tui';
import { singleLine, stripAnsi, stripControlCharsByLine } from '../../../lib/terminal.ts';

export { compactCount } from '../../../lib/format.ts';
export { singleLine, stripControlCharsByLine } from '../../../lib/terminal.ts';

/** Untrusted multi-line text for pi's components, which expand tabs themselves: line breaks and tabs are kept, other controls removed. */
export function displayText(text: string): string {
  return stripControlCharsByLine(text, { keepTabs: true });
}

/** Untrusted text for pi's editor: line endings normalized as the editor does, tabs kept, other controls removed. */
export function editorText(text: string): string {
  return displayText(text.replace(/\r\n?/g, '\n'));
}

/** Safe single-line labels for untrusted options, nonempty and distinct so each row maps back to one option. */
export function selectLabels(options: readonly string[]): string[] {
  const used = new Set<string>();
  /** The first suffix not yet probed per base; labels are never released, so smaller ones stay taken. */
  const nextSuffix = new Map<string, number>();
  return options.map((option) => {
    const base = singleLine(option) || '(empty)';
    let label = base;
    if (used.has(label)) {
      let n = nextSuffix.get(base) ?? 2;
      while (used.has(`${base} (${n})`)) n++;
      label = `${base} (${n})`;
      nextSuffix.set(base, n + 1);
    }
    used.add(label);
    return label;
  });
}

/** Cells a key label may take; longer than any key id pi parses. */
const MAX_KEY_LABEL_CELLS = 64;

/** A key id from settings as a safe single-line label: escape sequences and controls removed, cut to a bounded width. */
export function keyLabel(key: string): string {
  return cutToWidth(singleLine(stripAnsi(key)), MAX_KEY_LABEL_CELLS);
}

/** Pads `text` with spaces to `width` terminal cells. */
export function padToWidth(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - visibleWidth(text)));
}

const graphemes = new Intl.Segmenter();

/** Plain `text` cut to at most `width` terminal cells, ending in `…` when cut; unlike `truncateToWidth`, it adds no escape sequences. */
export function cutToWidth(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  if (width <= 0) return '';
  let cut = '';
  let room = width - 1;
  for (const { segment } of graphemes.segment(text)) {
    const cells = visibleWidth(segment);
    if (cells > room) break;
    cut += segment;
    room -= cells;
  }
  return `${cut}…`;
}
