import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AgentDefinition } from './definitions.ts';
import { sessionStorageId } from './session-file.ts';

export const SUBAGENT_DEPTH_ENV = 'PI_SUBAGENT_DEPTH';

/** Tools a subagent never receives, so subagents cannot spawn or control other runs. */
export const EXCLUDED_TOOLS: ReadonlySet<string> = new Set(['Agent', 'SendMessage', 'TaskStop']);

export const SUBAGENT_ADDENDUM = [
  'You are running as a subagent, started by another agent to carry out one task.',
  'You cannot ask the user questions or wait for clarification: make reasonable assumptions, state them, and finish the task.',
  'Only your final message is returned to the agent that started you; nothing else you write or do is visible to it.',
  'Make that final message complete and self-contained: include every finding, result, and file path the caller needs.',
].join('\n');

export interface PiExecutableEnvironment {
  execPath: string;
  argv1: string | undefined;
  exists: (path: string) => boolean;
}

export interface PiExecutable {
  command: string;
  args: string[];
}

export function resolvePiExecutable(
  environment: PiExecutableEnvironment = {
    execPath: process.execPath,
    argv1: process.argv[1],
    exists: existsSync,
  },
): PiExecutable {
  const { execPath, argv1, exists } = environment;
  // Bun-compiled binaries report their embedded entry as argv[1], which exists only inside Bun.
  const isBunVirtualScript = argv1 !== undefined && (argv1.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(argv1));
  if (argv1 && !isBunVirtualScript && exists(argv1)) return { command: execPath, args: [argv1] };
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(basename(execPath).toLowerCase());
  if (!isGenericRuntime) return { command: execPath, args: [] };
  return { command: 'pi', args: [] };
}

/** Extension and isolation flags from the parent's own command line, as returned by pi's `parseArgs()`. */
export interface ParentCli {
  extensions: string[];
  noExtensions: boolean;
  noMcp?: boolean;
  noSkills?: boolean;
  noContextFiles?: boolean;
}

export interface ParentState {
  /** `provider/id` of the main session's current model. */
  model?: string;
  thinkingLevel: string;
  activeTools: string[];
  /** Undefined when the main session is not persisted. */
  sessionFile?: string;
  /** Someone decided to trust the project (`projectTrustDecided`); the child gets `--approve` only then. */
  projectTrustDecided: boolean;
  cli: ParentCli;
  env: Record<string, string | undefined>;
}

export interface ChildInvocationInput {
  definition: AgentDefinition;
  description: string;
  parent: ParentState;
  systemPromptFile: string;
  modelOverride?: string;
  /** The provider `modelOverride` was resolved against; pins the split of a `provider/id` whose provider or id contains `/`. */
  modelProvider?: string;
  resumeSessionFile?: string;
}

export interface ChildInvocation {
  /** Arguments after the pi executable's own leading arguments from `resolvePiExecutable()`. */
  args: string[];
  env: Record<string, string | undefined>;
}

export function childEnvironment(parentEnv: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...parentEnv, [SUBAGENT_DEPTH_ENV]: '1' };
}

/** Matches tool names as pi matches `--tools` entries: an exact name, or an anchored pattern where `*` matches any characters. */
export function toolNameMatcher(entries: readonly string[]): (name: string) => boolean {
  const names = new Set(entries.filter((entry) => !entry.includes('*')));
  const patterns = entries
    .filter((entry) => entry.includes('*'))
    .map((entry) => new RegExp(`^${entry.split('*').map(escapeRegExp).join('.*')}$`, 's'));
  return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The child's tools: the main session's active tools, narrowed to those the definition's `tools`
 * entries select when it lists any, without `disallowedTools` and the subagent tools. A child never
 * gets a tool that is not active in the main session.
 */
export function computeToolSet(definition: AgentDefinition, parentActiveTools: readonly string[]): string[] {
  const isDisallowed = toolNameMatcher(definition.disallowedTools ?? []);
  const isSelected = definition.tools ? toolNameMatcher(definition.tools) : () => true;
  return [...new Set(parentActiveTools)].filter((tool) => isSelected(tool) && !isDisallowed(tool) && !EXCLUDED_TOOLS.has(tool));
}

/**
 * A name pi's `--tools` reads back as that exact name: it splits the value on commas and trims
 * entries, reads a leading `+`/`-` as a modifier and an entry with `*` as a pattern.
 */
const REPRESENTABLE_TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

function isRepresentableToolName(name: string): boolean {
  return REPRESENTABLE_TOOL_NAME.test(name);
}

/** pi classifies these as MCP tools by name, whichever extension registers them. */
const MCP_RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];

const selectsMcpTool = (tools: readonly string[]) => tools.some((tool) => tool.startsWith('mcp__'));

/**
 * The `--tools` entry a child carries when it selects tools but no `mcp__` tool. pi 1.8.0 filters
 * MCP-classified tools through the allowlist only when an entry starts with `mcp__`, and the
 * `mcp__*` exclusion misses names with line terminators (`*` does not match them); with this entry,
 * pi drops every MCP-classified name the allowlist does not list exactly. The built-in MCP extension
 * never produces it (its server part is nonempty), and `--exclude-tools` names it, so a tool another
 * extension registers under it stays unregistered.
 */
export const MCP_SENTINEL = 'mcp__none';

const needsMcpSentinel = (tools: readonly string[]) => tools.length > 0 && !selectsMcpTool(tools);

/**
 * pi keeps every MCP tool `--tools` does not name unless an entry starts with `mcp__`
 * (`docs/cli.md#mcp-tools`). With such an entry, selected or `MCP_SENTINEL`, the exact names filter
 * MCP tools. `--no-mcp` also keeps the built-in MCP extension from connecting servers the child
 * does not use.
 */
function toolSelectionArgs(tools: readonly string[], parentNoMcp: boolean): string[] {
  if (tools.length === 0) return ['--no-tools'];
  const entries = needsMcpSentinel(tools) ? [...tools, MCP_SENTINEL] : tools;
  const args = ['--tools', entries.join(',')];
  if (!parentNoMcp && !selectsMcpTool(tools)) args.push('--no-mcp');
  return args;
}

/**
 * Entries may be pi tool-name patterns; pi applies them before the `--tools` allowlist, so a pattern in `tools` cannot re-admit them.
 * Without a selected `mcp__` tool, the MCP namespace and `MCP_SENTINEL` are excluded;
 * with one, the MCP resource tools the child does not select are.
 */
export function computeExcludedTools(definition: AgentDefinition, childTools: readonly string[]): string[] {
  const mcp = selectsMcpTool(childTools)
    ? MCP_RESOURCE_TOOLS.filter((tool) => !childTools.includes(tool))
    : ['mcp__*', ...MCP_RESOURCE_TOOLS, ...(needsMcpSentinel(childTools) ? [MCP_SENTINEL] : [])];
  return [...new Set([...(definition.disallowedTools ?? []), ...EXCLUDED_TOOLS, ...mcp])];
}

/**
 * Two levels below the sessions root, so pi's `/resume` does not list child sessions: `<directory of the main
 * session file>/<storage id>/subagents` (`sessionStorageId`). Undefined when the file yields no storage id.
 */
export function subagentSessionDir(mainSessionFile: string): string | undefined {
  const storageId = sessionStorageId(mainSessionFile);
  return storageId === undefined ? undefined : join(dirname(mainSessionFile), storageId, 'subagents');
}

export function buildSystemPrompt(definition: AgentDefinition): string {
  const body = definition.systemPrompt.trim();
  return body.length > 0 ? `${body}\n\n${SUBAGENT_ADDENDUM}\n` : `${SUBAGENT_ADDENDUM}\n`;
}

/** The task itself is never an argument; it is sent with the `prompt` RPC command. */
export function buildChildInvocation(input: ChildInvocationInput): ChildInvocation {
  const { definition, parent } = input;
  const args = ['--mode', 'rpc'];

  const definitionModel = definition.model === 'inherit' ? undefined : definition.model;
  if (input.modelOverride !== undefined && input.modelProvider !== undefined) {
    args.push('--provider', input.modelProvider, '--model', input.modelOverride);
  } else {
    const model = input.modelOverride ?? definitionModel ?? parent.model;
    if (model) args.push('--model', model);
  }

  args.push('--thinking', definition.thinking ?? parent.thinkingLevel);
  const tools = computeToolSet(definition, parent.activeTools).filter(isRepresentableToolName);
  args.push(...toolSelectionArgs(tools, parent.cli.noMcp === true));
  args.push('--exclude-tools', computeExcludedTools(definition, tools).join(','));
  args.push('--append-system-prompt', input.systemPromptFile);

  const sessionDir = parent.sessionFile ? subagentSessionDir(parent.sessionFile) : undefined;
  if (sessionDir) {
    args.push('--session-dir', sessionDir);
    if (input.resumeSessionFile) args.push('--session', input.resumeSessionFile);
  } else {
    args.push('--no-session');
  }

  args.push('--name', `${definition.name}: ${input.description}`);
  args.push(parent.projectTrustDecided ? '--approve' : '--no-approve');

  if (parent.cli.noExtensions) args.push('--no-extensions');
  for (const extension of parent.cli.extensions) args.push('-e', extension);
  if (parent.cli.noMcp) args.push('--no-mcp');
  if (parent.cli.noSkills) args.push('--no-skills');
  if (parent.cli.noContextFiles) args.push('--no-context-files');

  return { args, env: childEnvironment(parent.env) };
}
