import type { Registry, RunView } from '../../../extensions/subagents/registry.ts';
import type { Transcript, UsageTotals } from '../../../extensions/subagents/transcript.ts';

export const NOW = 1_000_000;

export interface FakeRunInput extends Partial<Omit<RunView, 'transcript'>> {
  toolCalls?: number;
}

function fakeTranscript(toolCalls: number, activity: string[], usage: UsageTotals, contextTokens: number | undefined): Transcript {
  return {
    messages: [],
    omittedMessages: 0,
    firstMessageId: undefined,
    lastOmittedId: undefined,
    streaming: undefined,
    tools: new Map(),
    usage,
    turns: 0,
    toolCallCount: toolCalls,
    contextTokens,
    lastAssistantText: undefined,
    lastStopReason: undefined,
    lastErrorMessage: undefined,
    activity,
    status: undefined,
    extensionErrors: [],
    ignoredRecords: 0,
    released: false,
    apply() {},
    release() {},
  };
}

/**
 * A registry run view; the tool count is the live transcript's `toolCallCount`, and `contextTokens` is also the
 * transcript's, as in the registry. `displayModel` defaults to `model`, as for a run whose child has not reported one.
 */
export function runView(input: FakeRunInput = {}): RunView {
  const { toolCalls = 0, ...overrides } = input;
  const usage = overrides.usage ?? { input: 31_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: 0.21 };
  const activity = overrides.activity ?? [];
  return {
    agentId: 'a1',
    type: 'explore',
    description: 'Find auth code',
    background: false,
    state: 'running',
    model: 'stub/model',
    sessionFile: undefined,
    reason: undefined,
    usage,
    turns: 1,
    activity,
    startedAt: NOW - 48_000,
    endedAt: undefined,
    contextTokens: undefined,
    contextWindow: undefined,
    displayModel: 'model' in overrides ? overrides.model : 'stub/model',
    ...overrides,
    transcript: fakeTranscript(toolCalls, activity, usage, overrides.contextTokens),
  };
}

export interface FakeRegistryControls {
  readonly stopped: string[];
  readonly backgrounded: string[];
  listenerCount(): number;
  /** Replaces the runs and notifies listeners, as the registry does on a change. */
  update(next: readonly RunView[]): void;
}

/** A registry double exposing what the presentation modules use. */
export function fakeRegistry(
  initial: readonly RunView[] = [],
): Pick<Registry, 'list' | 'get' | 'subscribe' | 'stop' | 'moveToBackground'> & FakeRegistryControls {
  let runs = [...initial];
  const listeners = new Set<(view: RunView) => void>();
  const stopped: string[] = [];
  const backgrounded: string[] = [];
  return {
    stopped,
    backgrounded,
    listenerCount: () => listeners.size,
    /** Replaces the runs and notifies listeners, as the registry does on a change. */
    update(next: readonly RunView[]) {
      runs = [...next];
      for (const listener of [...listeners]) listener(runs[runs.length - 1]!);
    },
    list: () => [...runs],
    get: (agentId: string) => runs.find((run) => run.agentId === agentId),
    subscribe(listener: (view: RunView) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop(agentId: string) {
      stopped.push(agentId);
      return Promise.resolve('stopped' as const);
    },
    moveToBackground(agentId: string) {
      backgrounded.push(agentId);
      return true;
    },
  };
}

export const KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  enter: '\r',
  escape: '\x1b',
} as const;

const BINDINGS: Record<string, string> = {
  'tui.select.up': KEYS.up,
  'tui.select.down': KEYS.down,
  'tui.select.confirm': KEYS.enter,
  'tui.select.cancel': KEYS.escape,
};

/** The injected KeybindingsManager, with the default select bindings. */
export const fakeKeybindings = {
  matches: (data: string, id: string) => BINDINGS[id] === data,
};
