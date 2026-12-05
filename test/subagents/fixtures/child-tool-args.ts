/**
 * The one `--tools` entry a child carries, besides its selected tools, when it selects tools but no
 * `mcp__` tool. pi filters MCP-classified tools through the allowlist only when an entry starts with
 * `mcp__` (`dist/core/agent-session.js:236-241`); this entry makes the allowlist do so, so every
 * MCP-classified name it does not list exactly is dropped (`_isAllowedTool`), whatever characters
 * the name holds. The built-in MCP extension names tools `mcp__<server>__<tool>` with a nonempty
 * server (`createMcpToolName`, `validateMcpServerConfig`), so it never produces this name; the
 * child's `--exclude-tools` names it too, so a tool another extension registers under it stays
 * unregistered.
 */
export const MCP_SENTINEL = 'mcp__none';

export const flagValues = (args: readonly string[], flag: string): string[] =>
  args.flatMap((arg, i) => (arg === flag ? [args[i + 1] ?? ''] : []));

const entriesOf = (args: readonly string[], flag: string): string[] =>
  flagValues(args, flag).flatMap((value) => value.split(',').filter(Boolean));

/** Every `--tools` entry, the sentinel included. */
export const toolEntriesOf = (args: readonly string[]): string[] => entriesOf(args, '--tools');

/** The selected tools: the `--tools` entries without the sentinel. */
export const selectedToolsOf = (args: readonly string[]): string[] => toolEntriesOf(args).filter((entry) => entry !== MCP_SENTINEL);

export const excludedOf = (args: readonly string[]): string[] => entriesOf(args, '--exclude-tools');

/** The comma-separated value of a list flag without the sentinel entry. */
export const withoutSentinel = (value: string | undefined): string | undefined =>
  value
    ?.split(',')
    .filter((entry) => entry !== MCP_SENTINEL)
    .join(',');
