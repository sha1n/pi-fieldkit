import { rawKeyHint, type AgentToolResult, type AgentToolUpdateCallback, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { singleLine } from '../../lib/terminal.ts';
import { BUILT_IN_DEFINITIONS, findDefinition, MAX_NAME_CHARS, type AgentDefinition } from './definitions.ts';
import {
  formatAgentType,
  fitOutput,
  fitSingleLine,
  formatBackgroundStarted,
  formatRunResult,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  type RunSummary,
} from './output.ts';
import { MAX_LISTED_MODELS, resolveModel } from './model.ts';
import type { Registry, RunView } from './registry.ts';
import { rpcErrorMessage } from './rpc-child.ts';
import { STEER_ACK_TIMEOUT_MS, type RunState } from './run.ts';
import type { SubagentsSettings } from './settings.ts';
import { addCount, headBytes, type UsageTotals } from './transcript.ts';
import { createCoalescer } from './ui/coalesce.ts';
import { keyLabel } from './ui/format.ts';
import { renderAgentCall, renderAgentResult } from './ui/render.ts';

const DEFAULT_TYPE = 'general-purpose';
const TERMINAL_STATES: ReadonlySet<RunState> = new Set(['completed', 'failed', 'stopped', 'interrupted']);
const OUTPUT_LIMIT = `Output is capped at ${MAX_OUTPUT_BYTES / 1024} KiB / ${MAX_OUTPUT_LINES} lines.`;

/** The requested type on one line, cut to the longest valid name so the header stays small. */
function echoType(requestedType: string): string {
  const chars = Array.from(singleLine(requestedType));
  return chars.length > MAX_NAME_CHARS ? chars.slice(0, MAX_NAME_CHARS).join('') + ELLIPSIS : chars.join('');
}

/**
 * Lists the entries that fit within the stated output cap, skipping any that do not,
 * and counts the skipped ones on a final line reserved within both caps.
 */
function unknownTypeError(requestedType: string, definitions: readonly AgentDefinition[]): string {
  const header = `Unknown subagent_type "${echoType(requestedType)}". Available types:`;
  if (definitions.length === 0) return `${header} (none)`;
  const entries = definitions.map((d) => `\n  - ${d.name}: ${d.description}`);
  const omissionNote = (count: number) => `\n  ... and ${count} more`;
  const fits = (bytes: number, lines: number) => bytes <= MAX_OUTPUT_BYTES && lines <= MAX_OUTPUT_LINES;
  const entryBytes = entries.map((entry) => byteLength(entry));
  const entryLines = entries.map((entry) => entry.split('\n').length - 1);
  const headerBytes = byteLength(header);
  const headerLines = header.split('\n').length;
  const totalBytes = entryBytes.reduce((sum, b) => sum + b, headerBytes);
  const totalLines = entryLines.reduce((sum, l) => sum + l, headerLines);
  if (fits(totalBytes, totalLines)) return header + entries.join('');

  // The note's width grows with the count; reserve for the largest count it can show.
  let bytes = headerBytes + byteLength(omissionNote(entries.length));
  let lines = headerLines + 1;
  const listed: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const nextBytes = bytes + entryBytes[index]!;
    const nextLines = lines + entryLines[index]!;
    if (!fits(nextBytes, nextLines)) continue;
    bytes = nextBytes;
    lines = nextLines;
    listed.push(entry);
  }
  return header + listed.join('') + omissionNote(entries.length - listed.length);
}

/** Tool result details of `Agent` and `SendMessage`: for rendering and restore, not sent to the model. */
export interface AgentToolDetails {
  agentId: string;
  type: string;
  description: string;
  status: RunState;
  background: boolean;
  /** Totals over every start and resume of the run. */
  usage: UsageTotals;
  turns: number;
  model: string | undefined;
  sessionFile: string | undefined;
  startedAt: number | undefined;
  endedAt: number | undefined;
  /** The latest activity lines of the current start or resume; only while the run is in progress. */
  activity?: string[];
  /** Tool calls of the current start or resume; only while the run is in progress. */
  toolCalls?: number;
}

export interface SubagentToolsOptions {
  registry: Registry;
  /** The current agent definitions; the prompt guidelines list the ones present when the tools are created. */
  definitions: () => readonly AgentDefinition[];
  settings: () => SubagentsSettings;
  /** True in print and JSON mode, where background runs cannot deliver their notification. */
  foregroundOnly: () => boolean;
}

const agentParameters = Type.Object({
  description: Type.String({ description: 'A short (3-5 word) description of the task, shown in the UI.' }),
  prompt: Type.String({ description: 'The complete, self-contained task for the subagent.' }),
  subagent_type: Type.Optional(Type.String({ description: `The agent type to use. Default: ${DEFAULT_TYPE}.` })),
  run_in_background: Type.Optional(
    Type.Boolean({
      description: "Return at once instead of waiting for the agent. Default: the agent type's setting, else false.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        'Model override: provider/id, or a bare id (session provider first). ' +
        `Unknown or ambiguous values are rejected, listing up to ${MAX_LISTED_MODELS} models.`,
    }),
  ),
});

const sendMessageParameters = Type.Object({
  to: Type.String({ description: 'The agent_id of the agent to message.' }),
  message: Type.String({ description: 'The message for the agent.' }),
  run_in_background: Type.Optional(
    Type.Boolean({
      description: 'Only for a finished agent: resume it in the background. Default: false.',
    }),
  ),
});

const taskStopParameters = Type.Object({
  task_id: Type.String({ description: 'The agent_id of the agent to stop.' }),
});

interface AgentParams {
  description: string;
  prompt: string;
  subagent_type?: string;
  run_in_background?: boolean;
  model?: string;
}

interface SendMessageParams {
  to: string;
  message: string;
  run_in_background?: boolean;
}

interface TaskStopParams {
  task_id: string;
}

export interface SubagentTools {
  agent: ToolDefinition<typeof agentParameters, AgentToolDetails | undefined>;
  sendMessage: ToolDefinition<typeof sendMessageParameters, AgentToolDetails | undefined>;
  taskStop: ToolDefinition<typeof taskStopParameters, AgentToolDetails | undefined>;
}

type Result = AgentToolResult<AgentToolDetails | undefined>;
type Update = AgentToolUpdateCallback<AgentToolDetails | undefined> | undefined;

class InvalidParams extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.trim() === '') throw new InvalidParams(`"${key}" must be a non-empty string.`);
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new InvalidParams(`"${key}" must be a non-empty string when given.`);
  return value;
}

/** Like `optionalString`, but keeps a blank string so the caller can reject it with domain context. */
function optionalAnyString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new InvalidParams(`"${key}" must be a string when given.`);
  return value;
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new InvalidParams(`"${key}" must be a boolean when given.`);
  return value;
}

function paramsObject(params: unknown): Record<string, unknown> {
  if (!isObject(params)) throw new InvalidParams('The parameters must be an object.');
  return params;
}

function textResult(text: string, details: AgentToolDetails | undefined, isError = false): Result {
  return { content: [{ type: 'text', text }], details, ...(isError ? { isError: true } : {}) };
}

const errorResult = (text: string) => textResult(text, undefined, true);

/** Upper bound, in UTF-8 bytes, on an Agent prompt and a SendMessage message. */
export const MAX_INPUT_BYTES = 1024 * 1024;
const exceedsInputBudget = (text: string) => Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES;
/** Bytes of an unknown agent id echoed in the error. */
const ECHOED_ID_BYTES = 256;

/** `<prefix>: <error>`, within the tool-result caps, since the error can carry a subagent's text. */
const failureText = (prefix: string, error: unknown) => fitOutput(`${prefix}: ${rpcErrorMessage(error)}`);

const ABORTED = Symbol('aborted');
const TIMED_OUT = Symbol('timed out');

/**
 * Settles like `promise`, or with `ABORTED` once the signal aborts, or with `TIMED_OUT` after
 * `timeoutMs`; in either of the latter cases the promise itself keeps going.
 */
function waitBounded<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T | typeof ABORTED | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const settle = (settler: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settler();
    };
    const onAbort = () => settle(() => resolve(ABORTED));
    promise.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => settle(() => resolve(TIMED_OUT)), timeoutMs);
  });
}

const isTerminal = (state: RunState) => TERMINAL_STATES.has(state);

function progressDetailsOf(view: RunView, toolCalls: number): AgentToolDetails {
  return { ...detailsOf(view), activity: [...view.activity], toolCalls };
}

function detailsOf(view: RunView): AgentToolDetails {
  return {
    agentId: view.agentId,
    type: view.type,
    description: view.description,
    status: view.state,
    background: view.background,
    usage: { ...view.usage },
    turns: view.turns,
    model: view.model,
    sessionFile: view.sessionFile,
    startedAt: view.startedAt,
    endedAt: view.endedAt,
  };
}

export function usageDelta(after: UsageTotals, before: UsageTotals): NonNullable<Result['usage']> {
  const input = Math.max(0, after.input - before.input);
  const output = Math.max(0, after.output - before.output);
  const cacheRead = Math.max(0, after.cacheRead - before.cacheRead);
  const cacheWrite = Math.max(0, after.cacheWrite - before.cacheWrite);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: [input, output, cacheRead, cacheWrite].reduce(addCount, 0),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: Math.max(0, after.cost - before.cost) },
  };
}

export const ZERO_USAGE: UsageTotals = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export const CATALOG_DESCRIPTION_BYTES = 200;
/** Every request carries the catalog. */
export const CATALOG_BYTES = 4 * 1024;
/** Kept for described entries even when the names past them then only fit as a count. */
const DESCRIBED_BYTES = CATALOG_BYTES / 2;
const LISTED_IDS = 10;

const CATALOG_HEADER = 'Agent subagent_type values:';
const CATALOG_NOTE = `For the full descriptions, call Agent with subagent_type "?"; the error lists the types that fit within ${MAX_OUTPUT_BYTES / 1024} KiB / ${MAX_OUTPUT_LINES} lines, skipping any that do not, and counts the rest.`;
const ELLIPSIS = '…';
const BUILT_IN_NAMES = new Set(BUILT_IN_DEFINITIONS.map((d) => d.name));

const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');

function clip(text: string, maxBytes: number): { text: string; clipped: boolean } {
  if (byteLength(text) <= maxBytes) return { text, clipped: false };
  return { text: headBytes(text, maxBytes - byteLength(ELLIPSIS)).trimEnd() + ELLIPSIS, clipped: true };
}

/**
 * The agent types within CATALOG_BYTES, built-in types first. Types past the budget are named
 * without a description, then only counted, and the catalog says how to get the full descriptions.
 */
function agentCatalog(definitions: readonly AgentDefinition[]): string {
  const ordered = [...definitions.filter((d) => BUILT_IN_NAMES.has(d.name)), ...definitions.filter((d) => !BUILT_IN_NAMES.has(d.name))];
  const entries = ordered.map((d) => {
    const description = clip(d.description.replace(/\s+/g, ' ').trim(), CATALOG_DESCRIPTION_BYTES);
    return { name: d.name, line: `  - ${d.name}: ${description.text}`, clipped: description.clipped };
  });
  const render = (described: number, named: number): string => {
    const lines = [CATALOG_HEADER, ...entries.slice(0, described).map((e) => e.line)];
    const names = entries.slice(described, described + named).map((e) => e.name);
    const counted = entries.length - described - named;
    if (names.length > 0 || counted > 0) {
      const more = counted > 0 ? [`and ${counted} more`] : [];
      lines.push(`  Also: ${[...names, ...more].join(', ')}`);
    }
    if (described < entries.length || entries.slice(0, described).some((e) => e.clipped)) lines.push(CATALOG_NOTE);
    return lines.join('\n');
  };
  const fits = (text: string, maxBytes = CATALOG_BYTES) => byteLength(text) <= maxBytes;

  let described = 0;
  while (described < entries.length && fits(render(described + 1, 0), DESCRIBED_BYTES)) described++;
  while (described < entries.length && fits(render(described + 1, entries.length - described - 1))) described++;
  let named = 0;
  while (described + named < entries.length && fits(render(described, named + 1))) named++;
  return render(described, named);
}

function promptGuidelines(definitions: readonly AgentDefinition[]): string[] {
  return [
    "Use Agent to delegate a self-contained task (broad searches, multi-step research, independent changes) to a subagent with its own context; do it yourself when the task is small or needs this conversation's context.",
    'The Agent prompt must be self-contained: the subagent sees nothing of this conversation, so include the goal, relevant paths, constraints, and the expected shape of the answer.',
    'To run several subagents in parallel, make several Agent calls in one message.',
    'An Agent call with run_in_background returns at once and its result arrives on its own as a notification; do not wait, poll, or sleep for it.',
    'Use SendMessage with an agent_id to continue an agent or steer a running one, and TaskStop to stop one.',
    agentCatalog(definitions),
  ];
}

export function createSubagentTools(options: SubagentToolsOptions): SubagentTools {
  const { registry } = options;

  function viewerHint(): string {
    const shortcut = options.settings().shortcut;
    return shortcut === null ? '/agents to open the viewer' : rawKeyHint(keyLabel(shortcut), 'to open the viewer');
  }

  /** Waits for a foreground start or resume, reporting progress, and returns its tool result. */
  async function follow(agentId: string, signal: AbortSignal | undefined, onUpdate: Update, backgroundIgnored: boolean): Promise<Result> {
    let toolCalls = 0;
    let latest: RunView | undefined;
    let published: string | undefined;
    const publish = createCoalescer(() => {
      if (!onUpdate || !latest || isTerminal(latest.state)) return;
      const details = progressDetailsOf(latest, toolCalls);
      const { activity, status, startedAt, usage } = details;
      const visible = JSON.stringify({ activity, status, toolCalls: details.toolCalls, startedAt, usage });
      if (visible === published) return;
      published = visible;
      onUpdate({ content: [{ type: 'text', text: latest.activity.at(-1) ?? '' }], details });
    });
    const update = (view: RunView) => {
      if (view.agentId !== agentId) return;
      if (!view.transcript.released) toolCalls = view.transcript.toolCallCount;
      latest = view;
      if (onUpdate) publish.request();
    };
    const unsubscribe = registry.subscribe(update);
    try {
      const current = registry.get(agentId);
      if (current) update(current);
      // The first progress is shown at once; later events are coalesced.
      publish.flush();
      const outcome = await registry.wait(agentId, { signal });
      if (outcome.kind === 'terminal') {
        const formatted = formatRunResult(outcome.summary, { backgroundIgnored });
        return {
          ...textResult(formatted.text, detailsOf(outcome.ended), formatted.isError),
          usage: attemptUsage(outcome.ended),
        };
      }
      const view = registry.get(agentId) as RunView;
      if (outcome.kind === 'background') {
        return {
          ...textResult(formatBackgroundStarted({ agentId, type: view.type }), { ...detailsOf(view), background: true }),
          usage: attemptUsage(view),
        };
      }
      return textResult(
        `Agent ${agentId} is being stopped: the call was aborted before it ended. Its result arrives as a notification when it stops.`,
        detailsOf(view),
        true,
      );
    } finally {
      unsubscribe();
      publish.dispose();
    }
  }

  /** The tool result of a start or resume in the background; its usage is what was spent before it went there. */
  function backgroundStarted(view: RunView): Result {
    return {
      ...textResult(formatBackgroundStarted({ agentId: view.agentId, type: view.type }), detailsOf(view)),
      usage: attemptUsage(view),
    };
  }

  /**
   * The usage the attempt's own tool result carries: all of it, or for an attempt in the background, what it spent
   * before going there; the rest is recorded when it ends.
   */
  function attemptUsage(view: RunView): NonNullable<Result['usage']> {
    return usageDelta(view.backgroundSince ?? view.transcript.usage, ZERO_USAGE);
  }

  const agent: SubagentTools['agent'] = {
    name: 'Agent',
    label: 'Agent',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      'Start a subagent, a separate pi process, on a self-contained task. ' +
      'Returns its final answer and an agent_id for SendMessage, or, with run_in_background, returns at once. ' +
      OUTPUT_LIMIT,
    promptSnippet: 'Delegate a task to a subagent, in the foreground or background',
    promptGuidelines: promptGuidelines(options.definitions()),
    parameters: agentParameters,
    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      let params: AgentParams;
      try {
        const p = paramsObject(rawParams);
        params = {
          description: requiredString(p, 'description'),
          prompt: requiredString(p, 'prompt'),
          subagent_type: optionalString(p, 'subagent_type'),
          run_in_background: optionalBoolean(p, 'run_in_background'),
          model: optionalAnyString(p, 'model'),
        };
      } catch (error) {
        if (error instanceof InvalidParams) return errorResult(`Invalid Agent parameters: ${error.message}`);
        throw error;
      }
      if (exceedsInputBudget(params.prompt)) return errorResult('The prompt is larger than 1 MiB.');

      const definitions = options.definitions();
      const requestedType = params.subagent_type ?? DEFAULT_TYPE;
      const definition = findDefinition(definitions, requestedType);
      if (!definition) {
        return errorResult(unknownTypeError(requestedType, definitions));
      }

      let model: string | undefined;
      let modelProvider: string | undefined;
      if (params.model !== undefined) {
        const resolution = resolveModel(params.model, {
          sessionProvider: ctx.model?.provider,
          available: ctx.modelRegistry.getAvailable(),
          all: ctx.modelRegistry.getAll(),
        });
        if (!resolution.ok) return errorResult(resolution.error);
        model = resolution.model;
        modelProvider = resolution.provider;
      }

      const wantsBackground = params.run_in_background ?? definition.background ?? options.settings().defaultBackground;
      const foregroundOnly = options.foregroundOnly();
      const background = wantsBackground && !foregroundOnly;

      let view: RunView;
      try {
        view = registry.start({
          type: definition.name,
          description: params.description,
          prompt: params.prompt,
          model,
          modelProvider,
          background,
        });
      } catch (error) {
        return errorResult(failureText('Could not start the agent', error));
      }

      if (background) return backgroundStarted(view);
      return follow(view.agentId, signal, onUpdate, wantsBackground && foregroundOnly);
    },
    renderCall: (args, theme) => renderAgentCall(args, theme),
    renderResult: resultRenderer(false),
  };

  /** The tool row of a result about one run; `returnsWhileActive` as in {@link renderAgentResult}'s input. */
  function resultRenderer(returnsWhileActive: boolean) {
    return (result: Result, renderOptions: { expanded: boolean; isPartial: boolean }, theme: Parameters<typeof renderAgentResult>[1]) => {
      const first = result.content.find((block) => block.type === 'text');
      return renderAgentResult(
        {
          details: result.details,
          // pi wraps the stored result's content array in a new object on every render.
          source: result.content,
          text: first && first.type === 'text' ? first.text : '',
          isPartial: renderOptions.isPartial,
          expanded: renderOptions.expanded,
          viewerHint: viewerHint(),
          now: Date.now(),
          returnsWhileActive,
        },
        theme,
      );
    };
  }

  function unknownAgent(agentId: string): Result {
    const known = registry
      .list()
      .map((view) => view.agentId)
      .reverse();
    const listed = known.slice(0, LISTED_IDS).join(', ');
    const list =
      known.length === 0
        ? 'No agents have been started in this session.'
        : known.length <= LISTED_IDS
          ? `${known.length} known agent ids, most recent first: ${listed}`
          : `${known.length} known agent ids; the ${LISTED_IDS} most recent: ${listed}`;
    return errorResult(`Unknown agent id "${fitSingleLine(agentId, ECHOED_ID_BYTES)}". ${list}`);
  }

  const sendMessage: SubagentTools['sendMessage'] = {
    name: 'SendMessage',
    label: 'SendMessage',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      'Send a message to a subagent by its agent_id. A running agent receives it as steering and the call returns once the agent acknowledges it; ' +
      'a finished agent resumes with its history and the call behaves like Agent. ' +
      OUTPUT_LIMIT,
    parameters: sendMessageParameters,
    async execute(_toolCallId, rawParams, signal, onUpdate) {
      let params: SendMessageParams;
      try {
        const p = paramsObject(rawParams);
        params = {
          to: requiredString(p, 'to'),
          message: requiredString(p, 'message'),
          run_in_background: optionalBoolean(p, 'run_in_background'),
        };
      } catch (error) {
        if (error instanceof InvalidParams) return errorResult(`Invalid SendMessage parameters: ${error.message}`);
        throw error;
      }
      if (exceedsInputBudget(params.message)) return errorResult('The message is larger than 1 MiB.');

      const view = registry.get(params.to);
      if (!view) return unknownAgent(params.to);

      if (!isTerminal(view.state)) {
        try {
          const sent = await waitBounded(registry.sendMessage(view.agentId, params.message), signal, STEER_ACK_TIMEOUT_MS);
          if (sent === ABORTED) {
            return errorResult(
              `Stopped waiting for agent ${view.agentId} to acknowledge the message: the call was aborted. ` +
                'The message may still be delivered, and the run is not stopped.',
            );
          }
          if (sent === TIMED_OUT) {
            return errorResult(
              `Stopped waiting for agent ${view.agentId} to acknowledge the message: the wait timed out after ${STEER_ACK_TIMEOUT_MS / 1000} s. ` +
                'The message may still be delivered.',
            );
          }
        } catch (error) {
          return errorResult(failureText(`Could not send the message to agent ${view.agentId}`, error));
        }
        return textResult(
          `Message sent to agent ${view.agentId} (${formatAgentType(view.type)}); it will read it before its next step.`,
          progressDetailsOf(view, view.transcript.toolCallCount),
        );
      }

      const foregroundOnly = options.foregroundOnly();
      const wantsBackground = params.run_in_background ?? false;
      const background = wantsBackground && !foregroundOnly;
      let resumed: RunView;
      try {
        resumed = registry.resume(view.agentId, params.message, { background });
      } catch (error) {
        return textResult(failureText(`Could not resume agent ${view.agentId}`, error), detailsOf(view), true);
      }
      if (background) return backgroundStarted(resumed);
      return follow(view.agentId, signal, onUpdate, wantsBackground && foregroundOnly);
    },
    renderResult: resultRenderer(true),
  };

  const taskStop: SubagentTools['taskStop'] = {
    name: 'TaskStop',
    label: 'TaskStop',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: `Stop a running or queued subagent by its agent_id and return its status and last output. ${OUTPUT_LIMIT}`,
    parameters: taskStopParameters,
    async execute(_toolCallId, rawParams, signal) {
      let params: TaskStopParams;
      try {
        params = { task_id: requiredString(paramsObject(rawParams), 'task_id') };
      } catch (error) {
        if (error instanceof InvalidParams) return errorResult(`Invalid TaskStop parameters: ${error.message}`);
        throw error;
      }

      const view = registry.get(params.task_id);
      if (!view) return unknownAgent(params.task_id);

      const wasTerminal = isTerminal(view.state);
      let summary: RunSummary;
      let ended: RunView;
      try {
        // Waiting first counts this call as the reporter of the end that the stop causes.
        const waiting = registry.wait(view.agentId, { signal, untilTerminal: true, abortGraceMs: 0 });
        if (!wasTerminal) registry.stop(view.agentId).catch(() => {});
        const outcome = await waiting;
        if (outcome.kind === 'aborted') {
          return errorResult(
            `Stopped waiting for agent ${view.agentId}: the call was aborted. ` +
              'The stop continues in the background, and its result arrives as a notification.',
          );
        }
        if (outcome.kind !== 'terminal') throw new Error('the agent did not reach a terminal state');
        if (outcome.duplicate) {
          return textResult(
            `Agent ${view.agentId} is ${outcome.summary.status}. Another call reports its result.`,
            detailsOf(outcome.ended),
          );
        }
        summary = outcome.summary;
        ended = outcome.ended;
      } catch (error) {
        return errorResult(failureText(`Could not stop agent ${view.agentId}`, error));
      }
      const headline = wasTerminal
        ? `Agent ${view.agentId} had already ended: ${summary.status}.`
        : `Agent ${view.agentId} is ${summary.status}.`;
      return textResult(formatRunResult(summary, { headline }).text, detailsOf(ended));
    },
    renderResult: resultRenderer(false),
  };

  return { agent, sendMessage, taskStop };
}
