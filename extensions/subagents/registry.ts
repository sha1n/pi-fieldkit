import { randomBytes } from 'node:crypto';
import { MAX_NAME_CHARS, NAME_PATTERN } from './definitions.ts';
import { createFifo } from './fifo.ts';
import { MAX_OUTPUT_BYTES, formatNotification, type RunStatus, type RunSummary } from './output.ts';
import { lingeringCount, onLingeringExit } from './lingering.ts';
import {
  createLaunchOrder,
  createRun,
  isModelName,
  type ChildLaunch,
  type ChildModel,
  type LaunchInput,
  type LaunchOrder,
  type Run,
  type RunOptions,
  type SessionFileClaims,
  type RunState,
} from './run.ts';
import {
  SESSION_FILE_OF_ANOTHER_RUN,
  resolveSessionFile,
  subagentSessionFile,
  type ResolvedSessionFile,
  type SessionFileGuard,
} from './session-file.ts';
import { addCount, createTranscript, headBytes, type Transcript, type UsageTotals } from './transcript.ts';

export const SUBAGENT_RUN_ENTRY = 'subagent-run';

/** The persisted record of a run, written when it starts and when it reaches a terminal state. */
export interface SubagentRunRecord {
  agentId: string;
  type: string;
  description: string;
  background: boolean;
  status: RunState;
  sessionFile: string | undefined;
  model: string | undefined;
  /** The provider `model` was resolved against; absent when the run was started without one. */
  modelProvider?: string;
  /** The model id the child last reported; absent when it never reported one. Display only, never launched with. */
  observedModel?: string;
  usage: UsageTotals;
  turns: number;
  startedAt: number | undefined;
  endedAt: number | undefined;
  /**
   * The explicit turn cap of every start and resume; absent when each attempt uses its definition's cap.
   * Records of earlier versions stored the definition's cap here too, which is then kept as explicit.
   */
  maxTurns?: number;
}

/** A background run that ended, for delivery to the main agent. */
export interface Notification {
  content: string;
  summary: RunSummary;
}

export interface RunView {
  agentId: string;
  type: string;
  description: string;
  background: boolean;
  state: RunState;
  /** The model override the run was started with; undefined when it uses its definition's or the parent's model. */
  model: string | undefined;
  /** The model id the child reports running on, else `model` until it reports one; bounded, free of control characters. */
  displayModel?: string;
  sessionFile: string | undefined;
  reason: string | undefined;
  /** Totals over every start and resume of the run. */
  usage: UsageTotals;
  /**
   * The current or last attempt's own usage (`transcript.usage`) when it started in, resumed in or moved to the
   * background; set only for such an attempt. What it spends after this point is recorded through
   * `recordBackgroundUsage` when it ends.
   */
  backgroundSince?: UsageTotals;
  turns: number;
  activity: string[];
  startedAt: number | undefined;
  endedAt: number | undefined;
  /** The live transcript of the current start or resume; released once it ends. */
  transcript: Transcript;
  /** `transcript.contextTokens` when the view was taken. */
  contextTokens: number | undefined;
  /** The context window of the child's model; undefined until the child reports it, and for a restored run. */
  contextWindow: number | undefined;
  /** Pids of children that did not exit after SIGKILL; set only when there are any, and the run then holds its slot. */
  lingeringPids?: readonly number[];
}

/** `aborted`: the caller's signal aborted and the run did not end within the wait's abort grace; it is being stopped. */
export type WaitOutcome =
  /** `duplicate`: another caller already reports this end, so this one should not repeat it. */
  /** `ended`: the run as its ended attempt left it, which a resume started since then does not change. */
  { kind: 'terminal'; summary: RunSummary; ended: RunView; duplicate?: true } | { kind: 'background' } | { kind: 'aborted' };

export interface WaitOptions {
  signal?: AbortSignal;
  /** Waits for the terminal outcome of a background run too, instead of resolving with `background`. */
  untilTerminal?: boolean;
  /** How long an aborted wait gives the stop to end the run; defaults to `ABORTED_WAIT_GRACE_MS`. */
  abortGraceMs?: number;
}

/** How long an aborted `wait` gives the stop it requested to end the run before it returns `aborted`. */
export const ABORTED_WAIT_GRACE_MS = 500;

export interface ChildSpec {
  systemPrompt: string;
  buildLaunch: (input: LaunchInput) => ChildLaunch;
  /** Answers this run's dialogs; defaults to `runDefaults.onUiRequest`. */
  onUiRequest?: RunOptions['onUiRequest'];
}

export type RunDefaults = Omit<
  RunOptions,
  | 'agentId'
  | 'type'
  | 'description'
  | 'prompt'
  | 'systemPrompt'
  | 'buildLaunch'
  | 'signal'
  | 'maxTurns'
  | 'onChange'
  | 'restored'
  | 'queueResumes'
  | 'launchOrder'
  | 'sessionFiles'
>;

export interface RegistryOptions {
  /**
   * Runs holding a slot at once: starting, running, or ended with a child that has not exited yet.
   * Further starts and resumes wait as `queued`, first in first out.
   */
  maxConcurrent: number;
  /** Resolves the child of a run; called when the run is added, or when a restored run is first resumed. */
  resolveChild: (run: { agentId: string; type: string; model: string | undefined; modelProvider: string | undefined }) => ChildSpec;
  runDefaults: RunDefaults;
  /** Persists a record; called only while the runtime is current. */
  appendEntry: (customType: string, data: SubagentRunRecord) => void;
  /**
   * Delivers the end of a run that no waiter reports, such as a background run; called only while
   * the runtime is current.
   */
  notify: (notification: Notification) => void;
  /**
   * Records the usage a background attempt spent after it started in, resumed in or moved to the background,
   * once per attempt when it ends, whatever ends it; not called when it spent none. Called only while the
   * runtime is current.
   */
  recordBackgroundUsage?: (usage: BackgroundUsage) => void;
  /** Reports a degraded condition, such as a child that may still be alive; also called during shutdown. */
  warn?: (message: string) => void;
  /** False once the runtime that owns the registry was replaced. */
  isCurrent: () => boolean;
  createAgentId?: () => string;
  /** Orders the spawns of this registry's runs and resumes; defaults to a new `createLaunchOrder()`. */
  launchOrder?: LaunchOrder;
  /**
   * Whether pi's model registry knows a provider and model id a child reports. Only a known pair is written to a run
   * record, as a child could report arbitrary text, such as a credential; without this option none is written.
   */
  isKnownModel?: (provider: string, id: string) => boolean;
}

export interface BackgroundUsage {
  agentId: string;
  type: string;
  /** The child's model as it reported it; undefined when it did not. */
  childModel: ChildModel | undefined;
  /** The attempt's own usage when it ended. */
  usage: UsageTotals;
  /** The attempt's own usage when it went to the background; zero when it started or resumed there. */
  since: UsageTotals;
}

export interface StartRequest {
  type: string;
  description: string;
  prompt: string;
  model?: string;
  /** The provider `model` was resolved against; the child is launched constrained to it. */
  modelProvider?: string;
  background?: boolean;
  /** An explicit turn cap for every start and resume; without one, each attempt uses its definition's cap. */
  maxTurns?: number;
}

export interface Registry {
  /** Adds a run, queued until a slot is free. Throws after shutdown or when `MAX_QUEUED_RUNS` runs are queued. */
  start(request: StartRequest): RunView;
  get(agentId: string): RunView | undefined;
  /** Runs in the order they were restored or added. */
  list(): RunView[];
  /** Calls the listener on every added run, state change, child event, and background move. */
  subscribe(listener: (view: RunView) => void): () => void;
  /**
   * Resolves with the terminal outcome, or `background` once the run is (or is moved) in the background.
   * An aborted signal stops the run, and resolves with the terminal outcome without waiting for its
   * publication, or with `aborted` when the run did not end within `ABORTED_WAIT_GRACE_MS`; the run
   * then reports its end through `notify`.
   */
  wait(agentId: string, options?: WaitOptions): Promise<WaitOutcome>;
  /** Moves a non-terminal run to the background; false for an unknown or terminal run. */
  moveToBackground(agentId: string): boolean;
  /** Stops the run and resolves with its terminal state. */
  stop(agentId: string): Promise<RunState>;
  /** Steers a running run, or resumes a terminal one on its session file. */
  sendMessage(agentId: string, message: string, options?: { background?: boolean }): Promise<void>;
  /**
   * Queues a resume of a terminal run on its session file and returns at once, like `start`.
   * Throws for a non-terminal run, a run without a session, a full queue (`MAX_QUEUED_RUNS`), or after shutdown; a resume that
   * never starts ends the run in a terminal state, reported through `wait` or the notification.
   */
  resume(agentId: string, message: string, options: { background: boolean }): RunView;
  /** Rebuilds runs from session entries; a run without a terminal record becomes `interrupted`. */
  restore(entries: readonly unknown[]): void;
  /** What the run `agentId` may read of the session files the runs of this registry claim. */
  sessionFileGuard(agentId: string): SessionFileGuard;
  /** Persists `interrupted` for every non-terminal run, then ends all of them and waits for their children to exit. */
  shutdown(): Promise<void>;
}

const TERMINAL_STATES: ReadonlySet<RunState> = new Set(['completed', 'failed', 'stopped', 'interrupted']);
const isTerminal = (state: RunState) => TERMINAL_STATES.has(state);
const isActive = (state: RunState) => state === 'starting' || state === 'running';

interface Totals {
  usage: UsageTotals;
  turns: number;
}

/** Who reports the end of one attempt: the first caller to receive its summary, otherwise a notification. */
interface Reporting {
  /** The summary as it was at the end, before the stderr written while closing. */
  readonly summary: RunSummary;
  /** The view at the end; its transcript is the ended attempt's. */
  readonly ended: RunView;
  /** Set once a caller took the summary; later callers get it as a duplicate. */
  reported: boolean;
  /** Set when a caller gave up on this attempt before its end: it is notified even if the run was resumed meanwhile. */
  readonly owed: boolean;
}

/** The terminal summary of an ended attempt, until the child has exited. */
interface Publication extends Reporting {
  readonly promise: Promise<RunSummary>;
}

interface Waiter {
  /** Set for a waiter that a move to the background does not settle. */
  untilTerminal: boolean;
  /** Set once the caller's signal aborted: the terminal outcome is taken without waiting for its publication. */
  aborted: boolean;
  /** Detaches the waiter from the attempt at once. */
  settle: (outcome: WaitOutcome | Publication) => void;
}

interface Entry {
  /** A restored run stays a `restoredRun` placeholder until it is resumed. */
  run: Run;
  model: string | undefined;
  modelProvider: string | undefined;
  /** The last valid model id a child reported, kept through attempts that report none; restored from the run record. */
  observedModel: string | undefined;
  /**
   * The last reported model id `isKnownModel` accepted, the only one a run record carries. A restored `observedModel`
   * is shown but never written back: the session file it came from can hold any text there.
   */
  recordedModel: string | undefined;
  background: boolean;
  lastState: RunState;
  /** Totals of the starts and resumes before the current one. */
  prior: Totals;
  /** Totals when the run last ended; the view's totals while it is terminal. */
  ended: Totals | undefined;
  /** The published end of the run's last attempt, while the run is terminal. */
  published: { summary: RunSummary; ended: RunView } | undefined;
  waiters: Set<Waiter>;
  /** The summary of the attempt that ended last, until it is published. */
  publication: Publication | undefined;
  /** The explicit turn cap, as requested or restored. */
  maxTurns: number | undefined;
  /** Set while the run is a restored placeholder: builds its run machinery on the first resume. */
  materialize: (() => void) | undefined;
  /** Set from the end of an attempt until its child has exited: the run still holds its slot. */
  retiring: Promise<void> | undefined;
  /** Whether the entry is counted in `heldSlots`. */
  holdsSlot: boolean;
  /** Set when an aborted waiter gave up before the end of the current attempt; moved to its `Reporting` at the end. */
  owesReport: boolean;
  /** The lingering pids already warned about. */
  warnedPids: ReadonlySet<number>;
  /**
   * `RunView.backgroundSince`. Per attempt, so a lifetime counter saturated by an earlier attempt cannot hide what
   * this one spends.
   */
  backgroundSince: UsageTotals | undefined;
}

const zeroUsage = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

function addTotals(a: Totals, transcript: Transcript): Totals {
  const u = transcript.usage;
  return {
    usage: {
      input: addCount(a.usage.input, u.input),
      output: addCount(a.usage.output, u.output),
      cacheRead: addCount(a.usage.cacheRead, u.cacheRead),
      cacheWrite: addCount(a.usage.cacheWrite, u.cacheWrite),
      cost: addCount(a.usage.cost, u.cost),
    },
    turns: a.turns + transcript.turns,
  };
}

/** How long a terminal summary waits for the child to exit, so that its last stderr is reported. */
const STDERR_DRAIN_GRACE_MS = 500;

/** Bytes kept of a run's description, a short label for display; longer ones are cut when a run starts or is restored. */
export const MAX_DESCRIPTION_BYTES = 512;
/** Runs and resumes that may wait for a slot at once; `start` and `resume` throw beyond it. */
export const MAX_QUEUED_RUNS = 64;

/** Terminal text kept per run: enough for the result to show its own truncation. */
const RETAINED_TEXT_BYTES = 2 * MAX_OUTPUT_BYTES;

/**
 * Output bytes the terminal runs of a registry keep together: final text, stderr tail, reason, the transcript's last
 * text and activity. Beyond it the oldest terminal run's output is released first; a run that has not ended is never released.
 */
export const TERMINAL_OUTPUT_BUDGET_BYTES = 8 * 1024 * 1024;
/** The final text a terminal run reports once its output was released for the budget. */
export const RELEASED_OUTPUT_TEXT = '[output released from memory]';

/**
 * A restored run before it is resumed: the record's fields and a released transcript, with no child
 * resolved and no run machinery. The registry replaces it with a real run before resuming it.
 */
function restoredRun(record: SubagentRunRecord): Run {
  const state: RunState = isTerminal(record.status) ? record.status : 'interrupted';
  const transcript = createTranscript();
  transcript.release();
  return {
    agentId: record.agentId,
    type: record.type,
    description: record.description,
    state,
    reason: undefined,
    transcript,
    sessionFile: record.sessionFile,
    contextWindow: undefined,
    childModel: undefined,
    stderrTail: '',
    lingeringPids: [],
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    start: () => {},
    stop: () => Promise.resolve(state),
    interrupt: () => state,
    releaseOutput: () => transcript.release(true),
    sendMessage: () => Promise.reject(new Error(`agent ${record.agentId} was not materialized before its resume`)),
    whenTerminal: () => Promise.resolve(state),
    whenClosed: () => Promise.resolve(),
    currentAttempt: () => ({ closed: Promise.resolve(), stderrTail: '', releaseStderr: () => {} }),
  };
}

const defaultAgentId = () => randomBytes(3).toString('hex');

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** How far past the restore time a restored timestamp may lie, as the clocks of the writing and the reading process may differ. */
export const MAX_RESTORED_CLOCK_SKEW_MS = 5 * 60_000;

/** A count as a safe non-negative integer, else 0; `-0` becomes `0`. */
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) + 0 : 0);
/** A timestamp from 0 up to `latest`, else undefined. */
const timestamp = (value: unknown, latest: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= latest ? value + 0 : undefined;

function readUsage(value: unknown): UsageTotals {
  const u = isObject(value) ? value : {};
  return {
    input: addCount(0, u.input),
    output: addCount(0, u.output),
    cacheRead: addCount(0, u.cacheRead),
    cacheWrite: addCount(0, u.cacheWrite),
    cost: addCount(0, u.cost),
  };
}

const ALL_STATES: ReadonlySet<string> = new Set(['queued', 'starting', 'running', ...TERMINAL_STATES]);

/** Wider than the ids this package generates, and safe as part of a file name. */
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The largest run record, serialized, that is written: room for every field at its own cap, including a description
 * and a session file path whose characters JSON escapes at six bytes each.
 */
export const MAX_RUN_RECORD_BYTES = 64 * 1024;

const MAX_MODEL_CHARS = 256;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/;

/** Whether a stored model or provider can be the value of `--model` or `--provider` without being read as an option. */
function isModelArgument(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MODEL_CHARS &&
    !value.startsWith('-') &&
    !WHITESPACE_OR_CONTROL.test(value)
  );
}

/** The stored model and provider, or neither when one of them is unusable or a provider came without a model. */
function readModel(model: unknown, modelProvider: unknown): Pick<SubagentRunRecord, 'model' | 'modelProvider'> {
  const none = { model: undefined, modelProvider: undefined };
  if (model === undefined) return none;
  if (!isModelArgument(model)) return none;
  if (modelProvider === undefined) return { model, modelProvider: undefined };
  return isModelArgument(modelProvider) ? { model, modelProvider } : none;
}

/**
 * A run record from a session file, which is untrusted: a record whose id, type or status is malformed is
 * dropped, and a field that reaches a path or a command line is kept only when it is valid for that use. Only the
 * known fields are read, each once and by name, so an unknown field of any size or shape is neither traversed nor
 * retained. A property read may throw (a getter); the caller drops the record then.
 */
function readRecord(entry: unknown, sessionDir: string | undefined, restoredAt: number): SubagentRunRecord | undefined {
  if (!isObject(entry) || entry.type !== 'custom' || entry.customType !== SUBAGENT_RUN_ENTRY) return undefined;
  const data = entry.data;
  if (!isObject(data)) return undefined;
  const agentId = data.agentId;
  if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId)) return undefined;
  const type = data.type;
  if (typeof type !== 'string' || type.length > MAX_NAME_CHARS || !NAME_PATTERN.test(type)) return undefined;
  const status = data.status;
  if (typeof status !== 'string' || !ALL_STATES.has(status)) return undefined;
  const description = data.description;
  const maxTurns = data.maxTurns;
  const observedModel = data.observedModel;
  return {
    agentId,
    type,
    description: typeof description === 'string' ? headBytes(description, MAX_DESCRIPTION_BYTES) : '',
    background: data.background === true,
    status: status as RunState,
    sessionFile: subagentSessionFile(sessionDir, data.sessionFile),
    ...readModel(data.model, data.modelProvider),
    ...(isModelName(observedModel) ? { observedModel } : {}),
    usage: readUsage(data.usage),
    turns: count(data.turns),
    startedAt: timestamp(data.startedAt, restoredAt + MAX_RESTORED_CLOCK_SKEW_MS),
    endedAt: timestamp(data.endedAt, restoredAt + MAX_RESTORED_CLOCK_SKEW_MS),
    maxTurns: Number.isSafeInteger(maxTurns) && (maxTurns as number) > 0 ? (maxTurns as number) : undefined,
  };
}

/** `readRecord`, dropping a record whose property read throws, so it cannot abort restoring the others. */
function tryReadRecord(entry: unknown, sessionDir: string | undefined, restoredAt: number): SubagentRunRecord | undefined {
  try {
    return readRecord(entry, sessionDir, restoredAt);
  } catch {
    return undefined;
  }
}

export function createRegistry(options: RegistryOptions): Registry {
  const createAgentId = options.createAgentId ?? defaultAgentId;
  const entries = new Map<string, Entry>();
  const listeners = new Set<(view: RunView) => void>();
  /** Set when shutdown begins: nothing starts or notifies any more. */
  let shuttingDown = false;
  /** Set once shutdown has persisted the interrupted runs: nothing is persisted any more. */
  let closed = false;
  let shutdownPromise: Promise<void> | undefined;
  const launchOrder = options.launchOrder ?? createLaunchOrder();
  let pumping = false;
  /** Runs and resumes waiting for a slot, in the order they were queued. */
  const queue = createFifo<Entry>();
  /** Queue slots held by starts and resumes whose child is still resolving; `resolveChild` may re-enter `start`. */
  let reservedQueueSlots = 0;
  /** Entries holding a slot; kept by `syncSlot` whenever a state, a lingering pid or retirement changes. */
  let heldSlots = 0;
  const stopPumpingOnLingeringExit = onLingeringExit(() => pump());
  /**
   * The run that claimed each session file path, as `subagentSessionFile` canonicalizes it. The first claim wins, so no
   * run loads or appends to the session of another.
   */
  const sessionOwners = new Map<string, string>();
  /** The device and inode of each file a run was resumed on, so the file stays that run's under any other path. */
  const resumedFiles = new Map<string, string>();
  /**
   * Reported paths whose check is pending, by the report that arrived first: a later report of the path by another run
   * is refused while that report's attempt is live, so the earlier report wins whichever check completes first.
   */
  const pendingReports = new Map<string, { agentId: string; live: () => boolean }>();
  const fileKey = (file: ResolvedSessionFile) => `${file.stats.dev}:${file.stats.ino}`;
  /** Published terminal runs whose output counts toward `TERMINAL_OUTPUT_BUDGET_BYTES`, oldest first, with their bytes. */
  const retainedOutput = new Map<Entry, number>();
  let retainedOutputBytes = 0;

  function claimPath(agentId: string, file: string): void {
    if (!sessionOwners.has(file)) sessionOwners.set(file, agentId);
  }

  function claimedByAnother(agentId: string, path: string): boolean {
    const owner = sessionOwners.get(path);
    return owner !== undefined && owner !== agentId;
  }

  function isOthers(agentId: string, file: ResolvedSessionFile): boolean {
    const owner = resumedFiles.get(fileKey(file));
    return claimedByAnother(agentId, file.path) || (owner !== undefined && owner !== agentId);
  }

  function sessionFileGuard(agentId: string): SessionFileGuard {
    return {
      claimedByAnother: (path) => claimedByAnother(agentId, path),
      check: (file) => {
        if (isOthers(agentId, file)) throw new Error(SESSION_FILE_OF_ANOTHER_RUN);
      },
    };
  }

  /**
   * The claims of the run `agentId`. Each decision compares and records in one synchronous step after its file system
   * reads, so two decisions cannot both take one file; another run's claimed path is never read.
   */
  function sessionFileClaims(agentId: string): SessionFileClaims {
    const guard = sessionFileGuard(agentId);
    return {
      ...guard,
      claimReported: async (file, report) => {
        // Liveness, the claim and the run's own record of the file change together, so they cannot disagree.
        const decide = (kept: boolean) => {
          if (!report.live()) return;
          if (kept) claimPath(agentId, file);
          report.settle(kept);
        };
        const { sessionDir } = options.runDefaults;
        if (sessionDir === undefined || claimedByAnother(agentId, file)) return decide(false);
        const pending = pendingReports.get(file);
        if (pending !== undefined && pending.agentId !== agentId && pending.live()) return decide(false);
        const reservation = { agentId, live: () => report.live() };
        pendingReports.set(file, reservation);
        try {
          let resolved: ResolvedSessionFile | undefined;
          try {
            resolved = await resolveSessionFile(sessionDir, file, guard.claimedByAnother);
          } catch (error) {
            // A file the child has not written yet is claimed by its path alone; any other refusal keeps none.
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return decide(false);
          }
          decide(!claimedByAnother(agentId, file) && (resolved === undefined || !isOthers(agentId, resolved)));
        } finally {
          if (pendingReports.get(file) === reservation) pendingReports.delete(file);
        }
      },
      claimResume: (file) => {
        guard.check(file);
        claimPath(agentId, file.path);
        if (!resumedFiles.has(fileKey(file))) resumedFiles.set(fileKey(file), agentId);
      },
    };
  }

  /** Observer failures must not keep a run from settling, closing, or freeing its slot. */
  function guarded(callback: () => void): void {
    try {
      callback();
    } catch {
      // Ignored: see above.
    }
  }

  function totalsOf(entry: Entry): Totals {
    if (isTerminal(entry.run.state) && entry.ended) return entry.ended;
    return addTotals(entry.prior, entry.run.transcript);
  }

  function viewOf(entry: Entry): RunView {
    const { run } = entry;
    const totals = totalsOf(entry);
    return {
      agentId: run.agentId,
      type: run.type,
      description: run.description,
      background: entry.background,
      state: run.state,
      model: entry.model,
      displayModel: observedModelOf(entry) ?? entry.model,
      sessionFile: run.sessionFile,
      reason: run.reason,
      usage: totals.usage,
      ...(entry.backgroundSince ? { backgroundSince: { ...entry.backgroundSince } } : {}),
      turns: totals.turns,
      activity: [...run.transcript.activity],
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      transcript: run.transcript,
      contextTokens: run.transcript.contextTokens,
      contextWindow: run.contextWindow,
      ...(run.lingeringPids.length > 0 ? { lingeringPids: run.lingeringPids } : {}),
    };
  }

  function observedModelOf(entry: Entry): string | undefined {
    const reported = entry.run.childModel?.id;
    return isModelName(reported) ? reported : entry.observedModel;
  }

  function recordedModelOf(entry: Entry): string | undefined {
    const reported = entry.run.childModel;
    return reported !== undefined && isModelName(reported.id) && isKnownModel(reported.provider, reported.id)
      ? reported.id
      : entry.recordedModel;
  }

  /** `options.isKnownModel`, where a throw counts as unknown so that persisting the record goes on. */
  function isKnownModel(provider: string, id: string): boolean {
    try {
      return options.isKnownModel?.(provider, id) === true;
    } catch {
      return false;
    }
  }

  /** Keeps the current attempt's report, so a later attempt that reports no valid model does not erase it. */
  function retainObservedModel(entry: Entry): void {
    entry.observedModel = observedModelOf(entry);
    entry.recordedModel = recordedModelOf(entry);
  }

  function emit(entry: Entry): void {
    if (listeners.size === 0) return;
    const view = viewOf(entry);
    for (const listener of [...listeners]) guarded(() => listener(view));
  }

  function persist(entry: Entry): void {
    if (closed || !options.isCurrent()) return;
    const { run } = entry;
    const totals = totalsOf(entry);
    const { model, modelProvider } = readModel(entry.model, entry.modelProvider);
    const record: SubagentRunRecord = {
      agentId: run.agentId,
      type: run.type,
      description: run.description,
      background: entry.background,
      status: run.state,
      sessionFile: run.sessionFile,
      model,
      usage: { ...totals.usage },
      turns: totals.turns,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
    };
    if (modelProvider !== undefined) record.modelProvider = modelProvider;
    const recordedModel = recordedModelOf(entry);
    if (isModelName(recordedModel)) record.observedModel = recordedModel;
    if (entry.maxTurns !== undefined) record.maxTurns = entry.maxTurns;
    // Every field is capped, the models and provider by the checks restore applies, so serializing the record to measure it is bounded.
    if (Buffer.byteLength(JSON.stringify(record), 'utf8') > MAX_RUN_RECORD_BYTES) return;
    guarded(() => options.appendEntry(SUBAGENT_RUN_ENTRY, record));
  }

  function outputBytes(entry: Entry, summary: RunSummary): number {
    const { transcript } = entry.run;
    return (
      Buffer.byteLength(summary.finalText, 'utf8') +
      Buffer.byteLength(summary.stderrTail ?? '', 'utf8') +
      Buffer.byteLength(summary.reason ?? '', 'utf8') +
      Buffer.byteLength(transcript.lastAssistantText ?? '', 'utf8') +
      Buffer.byteLength(transcript.activity.join('\n'), 'utf8')
    );
  }

  /**
   * Counts the output of a run that was just published, then releases the oldest runs' output while the total is over
   * the budget. The released text is one shared string, so a released run counts for nothing.
   */
  function retainOutput(entry: Entry): void {
    const published = entry.published;
    if (!published) return;
    const bytes = outputBytes(entry, published.summary);
    retainedOutput.set(entry, bytes);
    retainedOutputBytes += bytes;
    for (const oldest of retainedOutput.keys()) {
      if (retainedOutputBytes <= TERMINAL_OUTPUT_BUDGET_BYTES) break;
      releaseOutput(oldest);
    }
  }

  function releaseOutput(entry: Entry): void {
    retainedOutputBytes -= retainedOutput.get(entry) ?? 0;
    retainedOutput.delete(entry);
    entry.run.releaseOutput();
    const summary = entry.published?.summary;
    if (summary)
      entry.published = {
        summary: { ...summary, finalText: RELEASED_OUTPUT_TEXT, stderrTail: undefined, reason: undefined },
        ended: viewOf(entry),
      };
    // Subscribers such as the panel and the widget replace the view they cached, which still holds the output.
    emit(entry);
  }

  /** Stops counting a run's output, as its resume starts a new attempt. */
  function forgetOutput(entry: Entry): void {
    retainedOutputBytes -= retainedOutput.get(entry) ?? 0;
    retainedOutput.delete(entry);
  }

  function summarize(entry: Entry): RunSummary {
    const { run } = entry;
    const totals = totalsOf(entry);
    const u = totals.usage;
    return {
      agentId: run.agentId,
      type: run.type,
      description: run.description,
      status: run.state as RunStatus,
      turns: totals.turns,
      tokens: [u.input, u.output, u.cacheRead, u.cacheWrite].reduce(addCount, 0),
      cost: u.cost,
      finalText: headBytes(run.transcript.lastAssistantText ?? '', RETAINED_TEXT_BYTES),
      sessionFile: run.sessionFile ?? '',
      reason: run.reason,
      stderrTail: run.stderrTail || undefined,
    };
  }

  function settleWaiters(entry: Entry, outcome: WaitOutcome | Publication): void {
    const background = 'kind' in outcome && outcome.kind === 'background';
    for (const waiter of [...entry.waiters]) {
      if (background && waiter.untilTerminal) continue;
      entry.waiters.delete(waiter);
      waiter.settle(outcome);
    }
  }

  function warnLingering(entry: Entry): void {
    const pids = entry.run.lingeringPids;
    const added = pids.filter((pid) => !entry.warnedPids.has(pid));
    entry.warnedPids = new Set(pids);
    if (added.length === 0 || !options.warn) return;
    const { agentId, type } = entry.run;
    const processes = `process ${added.join(', ')}`;
    const message = shuttingDown
      ? `Subagent ${agentId} (${type}): ${processes} did not exit after SIGKILL and may still be running.`
      : `Subagent ${agentId} (${type}): ${processes} did not exit after SIGKILL and may still be running; ` +
        `its slot stays reserved until it exits, so ${Math.max(0, options.maxConcurrent - lingeringCount())} of ${options.maxConcurrent} slots are usable.`;
    const warn = options.warn;
    guarded(() => warn(message));
  }

  function handleChange(entry: Entry): void {
    retainObservedModel(entry);
    const previous = entry.lastState;
    const current = entry.run.state;
    entry.lastState = current;
    // The warning callback may start a run, so the slot count must already reflect a new lingering pid.
    syncSlot(entry);
    warnLingering(entry);
    if (current !== 'queued') queue.delete(entry);
    if (previous !== current && isTerminal(previous) && !isTerminal(current)) {
      forgetOutput(entry);
      entry.prior = entry.ended ?? entry.prior;
      entry.ended = undefined;
      entry.published = undefined;
      entry.publication = undefined;
      if (current === 'queued') queue.add(entry);
    }
    // Written at the actual start, once the child's session file is known.
    if (previous !== current && current === 'running') persist(entry);
    if (previous !== current && !isTerminal(previous) && isTerminal(current)) {
      const ended = addTotals(entry.prior, entry.run.transcript);
      entry.ended = ended;
      const summary = summarize(entry);
      persist(entry);
      recordBackgroundUsage(entry);
      entry.run.transcript.release();
      // Bound to the ended attempt before listeners run, since a listener may resume the run.
      retire(entry);
      const reporting: Reporting = { summary, ended: viewOf(entry), reported: false, owed: entry.owesReport };
      entry.owesReport = false;
      const publication: Publication = Object.assign(reporting, { promise: publishWhenClosed(entry, ended, reporting) });
      entry.publication = publication;
      settleWaiters(entry, publication);
      emit(entry);
      pump();
      return;
    }
    emit(entry);
    if (current === 'queued') pump();
  }

  /**
   * Publishes the terminal summary once the child has exited, with the stderr it wrote while
   * closing, or after `STDERR_DRAIN_GRACE_MS` for a child slow to exit. A resume in the meantime
   * keeps the summary from becoming the run's current one.
   */
  function publishWhenClosed(entry: Entry, ended: Totals, publication: Reporting): Promise<RunSummary> {
    const attempt = entry.run.currentAttempt();
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, STDERR_DRAIN_GRACE_MS)));
    return Promise.race([attempt.closed, grace]).then(() => {
      clearTimeout(timer);
      const summary: RunSummary = { ...publication.summary, stderrTail: attempt.stderrTail || undefined };
      // The summary's copy is the only stderr the run keeps; a lingering child's later stderr is not kept either.
      attempt.releaseStderr();
      const current = entry.ended === ended;
      if (current) {
        entry.published = { summary, ended: publication.ended };
        entry.publication = undefined;
        retainOutput(entry);
      }
      const notifies = !publication.reported && ((current && entry.background) || publication.owed);
      if (notifies && !shuttingDown && options.isCurrent()) {
        guarded(() => options.notify({ content: formatNotification(summary), summary }));
      }
      return summary;
    });
  }

  function recordBackgroundUsage(entry: Entry): void {
    const since = entry.backgroundSince;
    const usage = entry.run.transcript.usage;
    const record = options.recordBackgroundUsage;
    if (!since || !record || closed || !options.isCurrent()) return;
    const spent =
      usage.input > since.input ||
      usage.output > since.output ||
      usage.cacheRead > since.cacheRead ||
      usage.cacheWrite > since.cacheWrite ||
      usage.cost > since.cost;
    if (!spent) return;
    const { agentId, type, childModel } = entry.run;
    guarded(() => record({ agentId, type, childModel, usage: { ...usage }, since: { ...since } }));
  }

  /** Sets whether the run is in the background; an attempt going there counts its usage from now on. */
  function setBackground(entry: Entry, background: boolean): void {
    entry.background = background;
    if (!background) {
      entry.backgroundSince = undefined;
    } else if (!entry.backgroundSince || isTerminal(entry.run.state)) {
      // A terminal run's next attempt starts with a fresh transcript.
      entry.backgroundSince = isTerminal(entry.run.state) ? zeroUsage() : { ...entry.run.transcript.usage };
    }
  }

  function retire(entry: Entry): void {
    const closed = entry.run.currentAttempt().closed;
    entry.retiring = closed;
    syncSlot(entry);
    const release = () => {
      if (entry.retiring !== closed) return;
      entry.retiring = undefined;
      syncSlot(entry);
      pump();
    };
    closed.then(release, release);
  }

  /** A lingering child holds its slot in the process-wide count instead, so it is not counted twice. */
  function syncSlot(entry: Entry): void {
    const holds = isActive(entry.run.state) || (entry.retiring !== undefined && entry.run.lingeringPids.length === 0);
    if (holds === entry.holdsSlot) return;
    entry.holdsSlot = holds;
    heldSlots += holds ? 1 : -1;
  }

  /** Lingering children are counted once, process-wide, including those of earlier registries. */
  function slotsInUse(): number {
    return lingeringCount() + heldSlots;
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      while (!shuttingDown && slotsInUse() < options.maxConcurrent) {
        const next = queue.shift();
        if (!next) break;
        next.run.start();
      }
    } finally {
      pumping = false;
    }
  }

  function newAgentId(): string {
    for (;;) {
      const id = createAgentId();
      if (!entries.has(id)) return id;
    }
  }

  interface EntryFields {
    agentId: string;
    type: string;
    description: string;
    model: string | undefined;
    modelProvider?: string;
    observedModel?: string;
    background: boolean;
    maxTurns?: number;
  }

  function newEntry(run: Run, fields: EntryFields, ended: Totals | undefined): Entry {
    return {
      run,
      model: fields.model,
      modelProvider: fields.modelProvider,
      observedModel: fields.observedModel,
      recordedModel: undefined,
      background: fields.background,
      lastState: run.state,
      prior: { usage: zeroUsage(), turns: 0 },
      ended,
      published: undefined,
      waiters: new Set(),
      publication: undefined,
      maxTurns: fields.maxTurns,
      materialize: undefined,
      retiring: undefined,
      holdsSlot: false,
      owesReport: false,
      warnedPids: new Set(),
      backgroundSince: undefined,
    };
  }

  /** Resolves the child and creates the run machinery; a restored run is created in its ended state. */
  function createEntryRun(getEntry: () => Entry, fields: EntryFields, prompt: string, restored?: SubagentRunRecord): Run {
    const child = options.resolveChild({
      agentId: fields.agentId,
      type: fields.type,
      model: fields.model,
      modelProvider: fields.modelProvider,
    });
    return createRun({
      ...options.runDefaults,
      agentId: fields.agentId,
      type: fields.type,
      description: fields.description,
      prompt,
      // Only an explicit cap; the definition's comes with each launch, so a resume after a reload uses the current one.
      maxTurns: fields.maxTurns,
      queueResumes: true,
      launchOrder,
      systemPrompt: child.systemPrompt,
      buildLaunch: child.buildLaunch,
      onUiRequest: child.onUiRequest ?? options.runDefaults.onUiRequest,
      onChange: () => handleChange(getEntry()),
      sessionFiles: sessionFileClaims(fields.agentId),
      restored: restored && {
        state: restored.status,
        sessionFile: restored.sessionFile,
        startedAt: restored.startedAt,
        endedAt: restored.endedAt,
      },
    });
  }

  function addEntry(fields: EntryFields, prompt: string): Entry {
    let entry!: Entry;
    const run = createEntryRun(() => entry, fields, prompt);
    entry = newEntry(run, fields, undefined);
    entries.set(fields.agentId, entry);
    if (run.state === 'queued') queue.add(entry);
    return entry;
  }

  function addRestoredEntry(record: SubagentRunRecord): Entry {
    const entry = newEntry(restoredRun(record), record, { usage: { ...record.usage }, turns: record.turns });
    entry.materialize = () => {
      entry.run = createEntryRun(() => entry, record, '', record);
      entry.materialize = undefined;
    };
    entry.published = { summary: summarize(entry), ended: viewOf(entry) };
    entries.set(record.agentId, entry);
    retainOutput(entry);
    return entry;
  }

  function entryOf(agentId: string): Entry {
    const entry = entries.get(agentId);
    if (!entry) throw new Error(`unknown agent id ${agentId}`);
    return entry;
  }

  /** Runs `operation` holding one queue slot, so a start it re-enters cannot take the last one. */
  function withQueueSlot<T>(operation: () => T): T {
    if (queue.size + reservedQueueSlots >= MAX_QUEUED_RUNS) {
      throw new Error(`the subagent queue is full (${MAX_QUEUED_RUNS} runs waiting); try again when a run finishes`);
    }
    reservedQueueSlots++;
    try {
      return operation();
    } finally {
      reservedQueueSlots--;
    }
  }

  function start(request: StartRequest): RunView {
    if (shuttingDown) throw new Error('the subagent registry has shut down');
    const fields: EntryFields = {
      agentId: newAgentId(),
      type: request.type,
      description: headBytes(request.description, MAX_DESCRIPTION_BYTES),
      model: request.model,
      modelProvider: request.modelProvider,
      background: request.background ?? false,
      maxTurns: request.maxTurns,
    };
    const entry = withQueueSlot(() => addEntry(fields, request.prompt));
    if (entry.background) setBackground(entry, true);
    emit(entry);
    pump();
    return viewOf(entry);
  }

  function wait(agentId: string, waitOptions: WaitOptions = {}): Promise<WaitOutcome> {
    let entry: Entry;
    try {
      entry = entryOf(agentId);
    } catch (error) {
      return Promise.reject(error);
    }
    return waitFor(entry, waitOptions.signal, {
      untilTerminal: waitOptions.untilTerminal ?? false,
      abortGraceMs: waitOptions.abortGraceMs ?? ABORTED_WAIT_GRACE_MS,
    });
  }

  function waitFor(
    entry: Entry,
    signal: AbortSignal | undefined,
    waitOptions: { untilTerminal: boolean; abortGraceMs: number },
  ): Promise<WaitOutcome> {
    if (isTerminal(entry.run.state)) {
      if (entry.published) return Promise.resolve({ kind: 'terminal', ...entry.published });
      // The ended attempt's summary waits for its child to exit; a later resume does not settle it.
      if (entry.publication) return report(entry.publication, signal, false);
    }
    if (!waitOptions.untilTerminal && entry.background && !isTerminal(entry.run.state)) {
      return Promise.resolve({ kind: 'background' });
    }
    return new Promise<WaitOutcome>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const giveUp = () => {
        entry.waiters.delete(waiter);
        entry.owesReport = true;
        resolve({ kind: 'aborted' });
      };
      const onAbort = () => {
        waiter.aborted = true;
        void entry.run.stop('stopped by the user');
        if (!entry.waiters.has(waiter)) return;
        if (waitOptions.abortGraceMs <= 0) giveUp();
        else timer = setTimeout(giveUp, waitOptions.abortGraceMs);
      };
      const waiter: Waiter = {
        untilTerminal: waitOptions.untilTerminal,
        aborted: false,
        settle: (outcome) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve('kind' in outcome ? outcome : report(outcome, signal, waiter.aborted));
        },
      };
      entry.waiters.add(waiter);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /** The first caller owns the report, later ones get a duplicate; an abort takes the summary at once instead of the published one. */
  function report(publication: Publication, signal: AbortSignal | undefined, aborted: boolean): Promise<WaitOutcome> {
    const duplicate = publication.reported;
    publication.reported = true;
    const { ended } = publication;
    const outcome = (summary: RunSummary): WaitOutcome =>
      duplicate ? { kind: 'terminal', summary, ended, duplicate } : { kind: 'terminal', summary, ended };
    const atEnd = outcome(publication.summary);
    if (aborted || signal?.aborted) return Promise.resolve(atEnd);
    return new Promise<WaitOutcome>((resolve) => {
      const onAbort = () => resolve(atEnd);
      signal?.addEventListener('abort', onAbort, { once: true });
      void publication.promise.then((summary) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(outcome(summary));
      });
    });
  }

  function moveToBackground(agentId: string): boolean {
    const entry = entries.get(agentId);
    if (!entry || isTerminal(entry.run.state)) return false;
    if (!entry.background) {
      setBackground(entry, true);
      emit(entry);
    }
    settleWaiters(entry, { kind: 'background' });
    return true;
  }

  async function stop(agentId: string): Promise<RunState> {
    return entryOf(agentId).run.stop('stopped by request');
  }

  async function sendMessage(agentId: string, message: string, sendOptions: { background?: boolean } = {}): Promise<void> {
    const entry = entryOf(agentId);
    if (isTerminal(entry.run.state)) {
      checkResumable(entry, agentId);
      withQueueSlot(() => entry.materialize?.());
      setBackground(entry, sendOptions.background ?? entry.background);
    }
    await entry.run.sendMessage(message);
  }

  function checkResumable(entry: Entry, agentId: string): void {
    if (shuttingDown) throw new Error('the subagent registry has shut down');
    if (entry.run.sessionFile === undefined) throw new Error(`agent ${agentId} has no session to resume`);
  }

  function resume(agentId: string, message: string, resumeOptions: { background: boolean }): RunView {
    const entry = entryOf(agentId);
    if (!isTerminal(entry.run.state)) throw new Error(`agent ${agentId} has not finished`);
    checkResumable(entry, agentId);
    // Throws when the child cannot be resolved, before anything about the run changes.
    withQueueSlot(() => entry.materialize?.());
    setBackground(entry, resumeOptions.background);
    // The resume is queued synchronously; a non-accept ends the run, which reports it.
    entry.run.sendMessage(message).catch(() => {});
    return viewOf(entry);
  }

  function restore(sessionEntries: readonly unknown[]): void {
    const latest = new Map<string, SubagentRunRecord>();
    const restoredAt = options.runDefaults.now?.() ?? Date.now();
    for (const sessionEntry of sessionEntries) {
      const record = tryReadRecord(sessionEntry, options.runDefaults.sessionDir, restoredAt);
      if (!record || entries.has(record.agentId)) continue;
      if (record.sessionFile !== undefined) claimPath(record.agentId, record.sessionFile);
      latest.set(record.agentId, record);
    }
    for (const record of latest.values()) {
      const { sessionFile } = record;
      const owned = sessionFile === undefined || sessionOwners.get(sessionFile) === record.agentId;
      emit(addRestoredEntry(owned ? record : { ...record, sessionFile: undefined }));
    }
  }

  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    stopPumpingOnLingeringExit();
    const all = [...entries.values()];
    for (const entry of all) entry.run.interrupt('the session ended');
    closed = true;
    shutdownPromise = Promise.all(all.map((entry) => entry.run.whenClosed())).then(() => {
      listeners.clear();
    });
    return shutdownPromise;
  }

  return {
    start,
    get: (agentId) => {
      const entry = entries.get(agentId);
      return entry && viewOf(entry);
    },
    list: () => [...entries.values()].map(viewOf),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    wait,
    moveToBackground,
    stop,
    sendMessage,
    resume,
    restore,
    shutdown,
    sessionFileGuard,
  };
}
