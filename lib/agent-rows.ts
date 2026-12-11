import type { Theme } from '@earendil-works/pi-coding-agent';

/**
 * `pi.events` channel on which the subagents extension publishes its {@link AgentRowsSource}. It publishes on
 * session start and again whenever a host attaches, since extensions load in any order.
 */
export const AGENT_ROWS_SOURCE = 'footer:agent-rows-source';

/**
 * `pi.events` channel on which the footer publishes an {@link AgentRowsHost} when its component mounts, and a
 * value that is not a host (such as `undefined`) when it is disposed.
 */
export const AGENT_ROWS_HOST = 'footer:agent-rows-host';

/** The most cells a model id takes in the footer, the agents widget and the panel; a child reports its model, so an id can be far wider. */
export const MAX_MODEL_WIDTH = 24;

/** One subagent run as the footer draws it. Every string but `mark` is drawn as plain text after `singleLine`. */
export type AgentRow = {
  /** The status mark, pre-styled; drawn as is and measured with the caller's width function. */
  mark: string;
  type: string;
  description: string;
  status: string;
  contextTokens?: number;
  contextWindow?: number;
  model?: string;
  elapsed?: string;
  /** The row the keyboard selection is on. */
  selected?: boolean;
};

export type AgentRows = {
  rows: AgentRow[];
  /** Runs left out of `rows`. */
  hidden: number;
  /** A hint shown while rows are drawn, such as the key that opens the agents panel. */
  hint?: string;
};

export type AgentRowsSource = {
  /**
   * The rows to draw at `now`. Runs during a footer render, possibly after the publishing session ended, when it
   * returns no rows and must not read `ctx`. `theme` is the footer's current theme, for styling `mark`.
   */
  rows(now: number, theme?: Theme): AgentRows;
};

export type AgentRowsHost = {
  /** Asks the footer to draw again, such as after a run changed. */
  requestRender(): void;
};

export function isAgentRowsSource(data: unknown): data is AgentRowsSource {
  return typeof data === 'object' && data !== null && typeof (data as Record<string, unknown>).rows === 'function';
}

const optional = (value: unknown, type: 'string' | 'number' | 'boolean') =>
  value === undefined || (typeof value === type && (type !== 'number' || Number.isFinite(value)));

/** Whether `data` is an {@link AgentRow}: the four text fields are strings, and the optional ones have their types. */
export function isAgentRow(data: unknown): data is AgentRow {
  if (typeof data !== 'object' || data === null) return false;
  const row = data as Record<string, unknown>;
  return (
    typeof row.mark === 'string' &&
    typeof row.type === 'string' &&
    typeof row.description === 'string' &&
    typeof row.status === 'string' &&
    optional(row.contextTokens, 'number') &&
    optional(row.contextWindow, 'number') &&
    optional(row.model, 'string') &&
    optional(row.elapsed, 'string') &&
    optional(row.selected, 'boolean')
  );
}

export function isAgentRowsHost(data: unknown): data is AgentRowsHost {
  return typeof data === 'object' && data !== null && typeof (data as Record<string, unknown>).requestRender === 'function';
}
