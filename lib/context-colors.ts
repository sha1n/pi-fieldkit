/** A theme colour token for context bars; every value exists in pi's theme. */
export type ContextColor = 'error' | 'warning' | 'success' | 'dim';

/** The theme colour of the empty cells of a context bar. */
export const EMPTY_CELL: ContextColor = 'dim';

/** The theme colour of a context bar that is `percent` full (0 to 100). */
export function contextBand(percent: number): ContextColor {
  return percent >= 50 ? 'error' : percent >= 20 ? 'warning' : 'success';
}

const INVERSE_ON = '\x1b[7m';
const INVERSE_OFF = '\x1b[27m';

/**
 * `text` in inverse video, to paint inside a theme colour so the colour fills the background: a context chip.
 * Inverse video swaps only the colours the theme sets, so the chip follows the theme.
 */
export function contextChip(text: string): string {
  return `${INVERSE_ON}${text}${INVERSE_OFF}`;
}

/** `line` with inverse video turned off at its end, when cutting it may have dropped the end of a context chip. */
export function closeContextChip(line: string): string {
  return line.includes(INVERSE_ON) ? line + INVERSE_OFF : line;
}
