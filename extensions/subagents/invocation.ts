import { existsSync } from 'node:fs';
import type { ToolInfo } from '@earendil-works/pi-coding-agent';
import { basename, dirname, join } from 'node:path';
import { isPlainToolName } from './argv-values.ts';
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
  /** Registered tools the main session calls through a tool that reaches others, not by declaration (`parentToolReach`). */
  indirectTools?: string[];
  /** Tools that reach other tools (`reachesTools`), such as `codemode` and `tool_search` (`parentToolReach`). */
  reachingTools?: string[];
  /** `mcp__` names whose operation in the child depends on server connection order (`parentToolReach`). */
  ambiguousMcpTools?: string[];
  /** Undefined when the main session is not persisted. */
  sessionFile?: string;
  /** Someone decided to trust the project (`projectTrustDecided`); the child gets `--approve` only then. */
  projectTrustDecided: boolean;
  /**
   * `ctx.isProjectTrusted()` in the main session: whether its MCP servers were loaded with the project's
   * `.pi/mcp.json`. Absent means equal to `projectTrustDecided`.
   */
  projectTrusted?: boolean;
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

export interface ParentToolReach {
  /** Tools with `codemode` or `deferred` exposure: callable through a reaching tool whether active or not. */
  indirectTools: string[];
  /** Tools whose `ToolInfo` has `reachesTools`. */
  reachingTools: string[];
  /** `mcp__` names in a set pi disambiguated, with their suffixed siblings (`ambiguousMcpNames`). */
  ambiguousMcpTools: string[];
}

/** The length of the prefix pi keeps when it disambiguates an MCP tool name as `<prefix>_<8 hex>`. */
const MCP_HASHED_PREFIX_LENGTH = 55;

const MCP_HASH_SUFFIX = /_[0-9a-f]{8}$/;

/**
 * pi gives a taken MCP tool name to the first registrant and `<name[0, 55)>_<8 hex>` to later ones, in
 * the order servers connect. A child connects its servers itself, and a server may offer a tool whose
 * literal name equals another server's disambiguated name, so connection order decides what both the
 * plain name and every suffixed sibling select. Siblings chain (a suffixed name may itself be taken), so
 * the whole set is withheld, read from the full listing so the result does not depend on listing order.
 * A real tool named like a sibling is a false positive: the name is withheld, never misbound.
 */
function ambiguousMcpNames(names: readonly string[]): string[] {
  const siblings = new Map<string, string[]>();
  for (const name of new Set(names)) {
    if (!isMcpServerTool(name) || !MCP_HASH_SUFFIX.test(name)) continue;
    const prefix = name.slice(0, -9);
    if (prefix.length <= MCP_HASHED_PREFIX_LENGTH) siblings.set(prefix, [...(siblings.get(prefix) ?? []), name]);
  }
  const siblingsOf = (name: string) =>
    isMcpServerTool(name) ? (siblings.get(name.slice(0, MCP_HASHED_PREFIX_LENGTH)) ?? []).filter((sibling) => sibling !== name) : [];
  const withheld = new Set([...new Set(names)].filter((name) => siblingsOf(name).length > 0));
  for (const name of withheld) for (const sibling of siblingsOf(name)) withheld.add(sibling);
  return [...withheld];
}

/**
 * Reads, from `pi.getAllTools()`, which tools the main session can call without declaring them
 * (pi's `docs/extensions.md`, tool exposure). `hidden`, `model-only` and inactive `direct` tools are
 * not callable that way, so they are never indirect.
 */
export function parentToolReach(allTools: readonly ToolInfo[]): ParentToolReach {
  return {
    indirectTools: allTools.filter((tool) => tool.exposure === 'codemode' || tool.exposure === 'deferred').map((tool) => tool.name),
    reachingTools: allTools.filter((tool) => tool.reachesTools !== undefined).map((tool) => tool.name),
    ambiguousMcpTools: ambiguousMcpNames(allTools.map((tool) => tool.name)),
  };
}

/**
 * The child's tools: the main session's active tools, plus the indirect tools it calls through an
 * active reaching tool, narrowed to those the definition's `tools` entries select when it lists any,
 * without `disallowedTools` and the subagent tools. Indirect tools stay only when the child keeps a
 * reaching tool, since nothing else can call them. A child never gets a tool the main session cannot call.
 */
export function computeToolSet(
  definition: AgentDefinition,
  parentActiveTools: readonly string[],
  parentIndirectTools: readonly string[] = [],
  reachingTools: readonly string[] = [],
): string[] {
  const isDisallowed = toolNameMatcher(definition.disallowedTools ?? []);
  const isSelected = definition.tools ? toolNameMatcher(definition.tools) : () => true;
  const keep = (tool: string) => isSelected(tool) && !isDisallowed(tool) && !EXCLUDED_TOOLS.has(tool);
  const active = [...new Set(parentActiveTools)];
  const direct = active.filter(keep);
  if (!direct.some((tool) => reachingTools.includes(tool))) return direct;
  const indirect = parentIndirectTools.filter((tool) => !active.includes(tool) && keep(tool));
  return [...new Set([...direct, ...indirect])];
}

/**
 * A name pi's `--tools` reads back as that exact name: it splits the value on commas and trims
 * entries, reads a leading `+`/`-` as a modifier and an entry with `*` as a pattern.
 */
const REPRESENTABLE_TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

function isRepresentableToolName(name: string): boolean {
  return REPRESENTABLE_TOOL_NAME.test(name);
}

/**
 * pi classifies these as MCP tools by name, whichever extension registers them. A child never gets one:
 * they read every enabled resource server in the child, including one the parent could not reach at
 * spawn, and pi offers no per-server scope for them.
 */
const MCP_RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];

const isMcpServerTool = (tool: string) => tool.startsWith('mcp__');

const selectsMcpTool = (tools: readonly string[]) => tools.some(isMcpServerTool);

/**
 * The child reads the project's `.pi/mcp.json` only under `--approve`, and a project server replaces the
 * user-level server of the same name. When the main session loaded its servers under a different trust
 * state, an MCP tool name can bind to another server definition under the same server name in the child,
 * and pi offers no way to verify before spawn which server a name will select there, so the child gets no
 * `mcp__` tool.
 */
function mcpBindingMatches(parent: ParentState): boolean {
  return (parent.projectTrusted ?? parent.projectTrustDecided) === parent.projectTrustDecided;
}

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
 * MCP tools. A child without an `mcp__` tool, `--no-tools` included, gets `--no-mcp` so the built-in
 * MCP extension connects no server.
 */
function toolSelectionArgs(tools: readonly string[], parentNoMcp: boolean): string[] {
  const args = tools.length === 0 ? ['--no-tools'] : ['--tools', (needsMcpSentinel(tools) ? [...tools, MCP_SENTINEL] : tools).join(',')];
  if (!parentNoMcp && !selectsMcpTool(tools)) args.push('--no-mcp');
  return args;
}

/**
 * Entries may be pi tool-name patterns; pi applies them before the `--tools` allowlist, so a pattern in `tools` cannot re-admit them.
 * The MCP resource tools are always excluded; without a selected `mcp__` tool, the MCP namespace and
 * `MCP_SENTINEL` are too.
 */
export function computeExcludedTools(definition: AgentDefinition, childTools: readonly string[]): string[] {
  const mcp = selectsMcpTool(childTools)
    ? MCP_RESOURCE_TOOLS
    : ['mcp__*', ...MCP_RESOURCE_TOOLS, ...(needsMcpSentinel(childTools) ? [MCP_SENTINEL] : [])];
  return [...new Set([...(definition.disallowedTools ?? []), ...EXCLUDED_TOOLS, ...mcp])];
}

/**
 * The tools the child's argv carries. Undeliverable names are dropped before `computeToolSet`, so its
 * reaching-tool check and the `--no-mcp` decision see only names that reach the child.
 */
function childToolSet(definition: AgentDefinition, parent: ParentState): string[] {
  const bindingMatches = mcpBindingMatches(parent);
  const ambiguous = new Set(parent.ambiguousMcpTools ?? []);
  const deliverable = (tool: string) =>
    isRepresentableToolName(tool) &&
    !MCP_RESOURCE_TOOLS.includes(tool) &&
    (bindingMatches || !isMcpServerTool(tool)) &&
    !ambiguous.has(tool);
  return computeToolSet(
    definition,
    parent.activeTools.filter(deliverable),
    (parent.indirectTools ?? []).filter(deliverable),
    parent.reachingTools,
  );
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

/**
 * Cap on the UTF-8 bytes of a child's `--tools` and `--exclude-tools` values together. Windows caps a
 * whole command line at 32,767 characters; the rest stays for the executable, paths, the name and flags.
 * UTF-8 bytes are never fewer than UTF-16 code units, so the measure is conservative there.
 */
export const CHILD_TOOL_ARGS_MAX_BYTES = 24 * 1024;

// Constant text: the error reaches the model, so it lists no tool names.
const CHILD_TOOL_ARGS_TOO_LARGE =
  `The subagent cannot start: the tool names passed to it exceed ${CHILD_TOOL_ARGS_MAX_BYTES} bytes. ` +
  "They are the main session's callable tools that the agent definition's `tools` field selects (all of them, including MCP tools, when it lists none), plus the entries of its `disallowedTools` field. " +
  'Narrow whichever list is long: list only the tools it needs in `tools`, exclude fewer tools in `disallowedTools`, or expose fewer MCP tools to the main session (for example with `hidden` exposure).';

/** Fails rather than dropping names or widening the allowlist to a pattern, either of which changes the child's tools. */
function assertToolArgsFit(toolArgs: readonly string[]): void {
  let bytes = 0;
  for (let index = 0; index < toolArgs.length; index++) {
    if (toolArgs[index] === '--tools' || toolArgs[index] === '--exclude-tools')
      bytes += Buffer.byteLength(toolArgs[index + 1] ?? '', 'utf8');
  }
  if (bytes > CHILD_TOOL_ARGS_MAX_BYTES) throw new Error(CHILD_TOOL_ARGS_TOO_LARGE);
}

const OPTION_LIKE_MODEL_ARGUMENT = 'The subagent cannot start: its model, provider or thinking level begins with "-".';
const UNPLAIN_TOOL_NAME =
  'The subagent cannot start: its definition lists a tool name with a control character, whitespace, a comma, or a leading + or -.';

/**
 * A value after `--provider`, `--model` or `--thinking`. Pi 1.8.0 takes the next argument as the value even when it
 * begins with `-`; refusing such a value is this package's policy, so no value reads as an option to any parser.
 */
function optionValue(value: string): string {
  if (value.startsWith('-')) throw new Error(OPTION_LIKE_MODEL_ARGUMENT);
  return value;
}

/**
 * The loader admits only plain tool names; a definition built elsewhere is held to the same rule, since
 * `disallowedTools` entries reach `--exclude-tools` verbatim.
 */
function assertPlainToolNames(definition: AgentDefinition): void {
  for (const entry of [...(definition.tools ?? []), ...(definition.disallowedTools ?? [])]) {
    if (!isPlainToolName(entry)) throw new Error(UNPLAIN_TOOL_NAME);
  }
}

/** The task itself is never an argument; it is sent with the `prompt` RPC command. */
export function buildChildInvocation(input: ChildInvocationInput): ChildInvocation {
  const { definition, parent } = input;
  const args = ['--mode', 'rpc'];

  const definitionModel = definition.model === 'inherit' ? undefined : definition.model;
  if (input.modelOverride !== undefined && input.modelProvider !== undefined) {
    args.push('--provider', optionValue(input.modelProvider), '--model', optionValue(input.modelOverride));
  } else {
    const model = input.modelOverride ?? definitionModel ?? parent.model;
    if (model) args.push('--model', optionValue(model));
  }

  if (definition.thinking !== undefined || !definition.thinkingIgnored) {
    args.push('--thinking', optionValue(definition.thinking ?? parent.thinkingLevel));
  }
  assertPlainToolNames(definition);
  const tools = childToolSet(definition, parent);
  const toolArgs = [
    ...toolSelectionArgs(tools, parent.cli.noMcp === true),
    '--exclude-tools',
    computeExcludedTools(definition, tools).join(','),
  ];
  assertToolArgsFit(toolArgs);
  args.push(...toolArgs);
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
