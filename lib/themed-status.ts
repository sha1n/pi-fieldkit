import type { Theme } from '@earendil-works/pi-coding-agent';

/**
 * `pi.events` channel for a footer status drawn with theme colors. `setStatus` takes a finished string, which keeps
 * the colors of the theme it was built with; the footer redraws the status with `build` and the current theme for
 * as long as the status set under `key` still equals `text`.
 */
export const THEMED_STATUS = 'footer:themed-status';

export type ThemedStatus = {
  key: string;
  /** The text passed to `setStatus` with it. */
  text: string;
  /** Runs during a footer render, possibly after the publishing session ended; it must not read `ctx`. */
  build(theme: Theme): string;
};

export function isThemedStatus(data: unknown): data is ThemedStatus {
  if (typeof data !== 'object' || data === null) return false;
  const { key, text, build } = data as Record<string, unknown>;
  return typeof key === 'string' && typeof text === 'string' && typeof build === 'function';
}
