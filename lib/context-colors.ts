/** A theme colour token for context bars; every value exists in pi's theme. */
export type ContextColor = 'error' | 'warning' | 'success' | 'dim';

/** The theme colour of the empty cells of a context bar. */
export const EMPTY_CELL: ContextColor = 'dim';

/** The theme colour of a context bar that is `percent` full (0 to 100). */
export function contextBand(percent: number): ContextColor {
  return percent >= 50 ? 'error' : percent >= 20 ? 'warning' : 'success';
}
