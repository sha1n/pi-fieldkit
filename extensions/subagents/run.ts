import { randomBytes } from 'node:crypto';
import { mkdir, open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  startRpcChild,
  type ChildExit,
  type RpcChild,
  RpcTimeoutError,
  rpcErrorMessage,
  type RpcEvent,
  type SpawnFunction,
  type UiDialogRequest,
  type UiDialogResult,
} from './rpc-child.ts';
import { trackLingering } from './lingering.ts';
import { MAX_OUTPUT_BYTES } from './output.ts';
import { disownAtExit, identityOf, ownAtExit, removeIfOwned, type OwnedIdentity } from './prompt-cleanup.ts';
import {
  assertPrivateDir,
  resumableSessionFile,
  subagentSessionFile,
  type ResolvedSessionFile,
  type SessionFileGuard,
} from './session-file.ts';
import { createTranscript, headBytes, type Transcript } from './transcript.ts';

export const DEFAULT_ABORT_GRACE_MS = 5_000;
/** How long a running attempt may go without a child event, outside pending dialogs, before it is stopped. */
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 30 * 60_000;
/**
 * How long a caller such as `SendMessage` waits for a steer's acknowledgment before it stops waiting.
 * The steer request itself keeps the request timeout, whose expiry fails the run.
 */
export const STEER_ACK_TIMEOUT_MS = 5_000;

export type RunState = 'queued' | 'starting' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';

/** What the run passes to `buildLaunch` for each child it starts. */
export interface LaunchInput {
  /** The file holding the system prompt addendum; removed when the run ends. */
  systemPromptFile: string;
  /** Set when the run resumes an earlier child session. */
  resumeSessionFile?: string;
}

/** The arguments, or a synchronous builder of them. */
export type LaunchArgs = readonly string[] | (() => readonly string[]);

export interface ChildLaunch {
  command: string;
  /**
   * A function is called when the attempt is next to spawn: after the earlier launches settled and its own prompt
   * file was written. Later launches wait for its result. Throwing or rejecting fails the run; the child is
   * spawned only if the attempt is still starting once it resolves. A function it resolves to is called in the same
   * synchronous step that spawns the child, so what it reads is current at the moment of spawn.
   */
  args: readonly string[] | (() => LaunchArgs | Promise<LaunchArgs>);
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** The system prompt addendum of this attempt; defaults to `RunOptions.systemPrompt`. */
  systemPrompt?: string;
  /** The turn cap of this attempt, such as its definition's; the lower of it and `RunOptions.maxTurns` applies. */
  maxTurns?: number;
}

export interface RunOptions {
  agentId: string;
  type: string;
  description: string;
  prompt: string;
  systemPrompt: string;
  /** Directory the system prompt file is written to. */
  systemPromptDir: string;
  /**
   * The directory this session's subagent session files live in. A session file, restored or reported by a child,
   * is kept only when it lies below it; without it no run has one, so none can be resumed.
   */
  sessionDir?: string;
  /** Keeps children spawning in launch order across the runs that share it, although prompt files are written asynchronously. */
  launchOrder?: LaunchOrder;
  /**
   * Ensures `systemPromptDir` exists before each launch; defaults to creating it and its parents with mode 0700 and
   * refusing it, as `assertPrivateDir` does, unless it is owned by this process's user with no group or other bits.
   */
  createSystemPromptDir?: (dir: string) => Promise<void>;
  /**
   * Removes an attempt's system prompt file once its child has exited; defaults to unlinking it only while the path
   * still holds the file the attempt created.
   */
  removeSystemPromptFile?: (file: string) => Promise<void>;
  /** The run's claims on session files, among the runs of its parent; without them every file is the run's. */
  sessionFiles?: SessionFileClaims;
  buildLaunch: (input: LaunchInput) => ChildLaunch;
  spawn?: SpawnFunction;
  /** Stops the run when aborted; detached when the run reaches a terminal state. */
  signal?: AbortSignal;
  /** An explicit turn cap for every attempt; it can only lower `ChildLaunch.maxTurns`, never raise it. */
  maxTurns?: number;
  /** Called on every state change and every applied child event. */
  onChange?: (run: Run) => void;
  onUiRequest?: (request: UiDialogRequest, signal: AbortSignal) => Promise<UiDialogResult>;
  now?: () => number;
  requestTimeoutMs?: number;
  abortGraceMs?: number;
  /** Defaults to `DEFAULT_INACTIVITY_TIMEOUT_MS`. */
  inactivityTimeoutMs?: number;
  stdinCloseGraceMs?: number;
  sigtermGraceMs?: number;
  /** Upper bound on one line of the child's stdout in UTF-8 bytes. Defaults to `MAX_LINE_BYTES`. */
  maxLineBytes?: number;
  /** Resumes enter `queued` and launch on `start()`, so that a scheduler admits them like new runs. */
  queueResumes?: boolean;
  /** Creates the run in an ended state, as rebuilt from a persisted record; it never starts but can be resumed. */
  restored?: RestoredRun;
}

/** A session file report of a run attempt, awaiting its decision. */
export interface ReportedSessionFile {
  /** Whether the attempt that reported it is still current and has not ended. */
  live(): boolean;
  /** Applies the decision; called only while `live` holds. */
  settle(kept: boolean): void;
}

/** A run's claims on session files, among the runs of its parent. */
export interface SessionFileClaims extends SessionFileGuard {
  /**
   * Decides whether the run may keep the session file `file` its child reports, as `subagentSessionFile` spells it.
   * Reports of one path are decided in arrival order. The decision checks `report.live`, claims the path when kept
   * and calls `report.settle` in one synchronous step; a report no longer live then is dropped and claims nothing.
   */
  claimReported(file: string, report: ReportedSessionFile): Promise<void>;
  /** Throws as `check` does, or records `file`, resolved and validated for a resume, as the run's. */
  claimResume(file: ResolvedSessionFile): void;
}

export interface RestoredRun {
  /** A non-terminal state is restored as `interrupted`. */
  state: RunState;
  sessionFile?: string;
  reason?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface Run {
  readonly agentId: string;
  readonly type: string;
  readonly description: string;
  readonly state: RunState;
  /** Why the run failed or stopped. */
  readonly reason: string | undefined;
  readonly transcript: Transcript;
  /** The child's session file, as reported by `get_state`. */
  readonly sessionFile: string | undefined;
  /** The context window of the child's model, as reported by `get_state` at the last start or resume. */
  readonly contextWindow: number | undefined;
  /** The provider and id of the child's model, as reported by `get_state` at the last start or resume. */
  readonly childModel: ChildModel | undefined;
  readonly stderrTail: string;
  /** Pids of the run's children that did not exit after SIGKILL and may still be alive. */
  readonly lingeringPids: readonly number[];
  readonly startedAt: number | undefined;
  readonly endedAt: number | undefined;
  /** Starts a queued run or resume; a no-op in any other state. */
  start(): void;
  /** Stops the run and resolves with its terminal state; keeps an existing terminal state. */
  stop(reason?: string): Promise<RunState>;
  /**
   * Ends a non-terminal run as `interrupted` at once, keeping an existing terminal state, and shuts
   * down every child of the run that has not exited, with the shutdown deadlines of `RpcChild.shutdown`.
   * The closes of its attempts then wait for those children only; their prompt files are removed in the background.
   */
  interrupt(reason?: string): RunState;
  /**
   * Steers a running run, or resumes a terminal run in a new child on its session file.
   * Resolves once the message was delivered; rejects when it could not be.
   */
  sendMessage(message: string): Promise<void>;
  /**
   * Discards what the ended current attempt keeps of its output: the transcript's text and activity, the stderr
   * tail, including the one its child leaves when it exits later, and the reason. A no-op while the run is not terminal.
   */
  releaseOutput(): void;
  /** Resolves with the terminal state of the current start or resume. */
  whenTerminal(): Promise<RunState>;
  /** Resolves when the current child has exited and the system prompt file is removed, or after `interrupt` once the child has exited. */
  whenClosed(): Promise<void>;
  /** The current start or resume; the handle stays bound to it after a later resume. */
  currentAttempt(): AttemptHandle;
}

export interface AttemptHandle {
  /** Resolves as `whenClosed` did for this attempt. */
  readonly closed: Promise<void>;
  /** The stderr tail of this attempt's child; empty once released. */
  readonly stderrTail: string;
  /** Discards the stderr tail now, and the one the child leaves when it exits later. */
  releaseStderr(): void;
}

const TERMINAL_STATES: ReadonlySet<RunState> = new Set(['completed', 'failed', 'stopped', 'interrupted']);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Terminal reasons can carry a child's raw error text; a run keeps them within the output budget. */
function boundOptional(text: string | undefined): string | undefined {
  return text === undefined ? undefined : headBytes(text, MAX_OUTPUT_BYTES);
}

/** Hands out launch slots in order; a slot's callback runs only after every earlier slot ran its callback or was released. */
export interface LaunchOrder {
  reserve(): LaunchSlot;
}

export interface LaunchSlot {
  /**
   * Calls `onReady` or `onError` with the outcome of `prepared` once every earlier slot is done, unless the slot was
   * released first. Later slots wait until the promise `onReady` returns has settled.
   */
  fill(prepared: Promise<void>, onReady: () => unknown, onError: (error: unknown) => void): void;
  /**
   * Gives up the slot, cancelling a pending fill: later slots wait only for the earlier ones, not for this
   * slot's preparation. A slot whose callback already ran is unaffected.
   */
  release(): void;
}

type Outcome = { ok: true } | { ok: false; error: unknown };

/** Settles at once, so a rejection is handled even while earlier slots are still pending. */
function outcomeOf(prepared: Promise<void>): Promise<Outcome> {
  return prepared.then(
    () => ({ ok: true }),
    (error: unknown) => ({ ok: false, error }),
  );
}

export function createLaunchOrder(): LaunchOrder {
  let last: Promise<void> = Promise.resolve();
  return {
    reserve() {
      const previous = last;
      let done!: () => void;
      last = new Promise<void>((resolve) => (done = resolve));
      let filled = false;
      let closed = false;
      return {
        fill(prepared, onReady, onError) {
          if (filled || closed) return;
          filled = true;
          const outcome = outcomeOf(prepared);
          void previous
            .then(() => outcome)
            .then(async (result) => {
              if (closed) return;
              try {
                if (result.ok) await onReady();
                else onError(result.error);
              } finally {
                // A release while `onReady` was pending has already let the later slots go.
                if (!closed) {
                  closed = true;
                  done();
                }
              }
            });
        },
        release() {
          if (closed) return;
          closed = true;
          void previous.then(done);
        },
      };
    },
  };
}

const unorderedLaunch: LaunchOrder = {
  reserve: () => ({
    fill(prepared, onReady, onError) {
      void outcomeOf(prepared).then((result) => (result.ok ? onReady() : onError(result.error)));
    },
    release() {},
  }),
};

async function createPromptDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  assertPrivateDir(await stat(dir));
}

/** The context window of the model a `get_state` response reports, when it is usable. */
function contextWindowOf(model: unknown): number | undefined {
  if (typeof model !== 'object' || model === null) return undefined;
  const { contextWindow } = model as { contextWindow?: unknown };
  return typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined;
}

export interface ChildModel {
  provider: string;
  id: string;
}

const MAX_CHILD_MODEL_CHARS = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** The lower of two optional turn caps, or whichever is set. */
const lowerCap = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);

/** Whether `value` is usable as a reported model name or provider: non-empty, bounded, free of control characters. */
export const isModelName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_CHILD_MODEL_CHARS && !CONTROL_CHARS.test(value);

/** The provider and id of the model a `get_state` response reports, when both are usable. */
function childModelOf(model: unknown): ChildModel | undefined {
  if (typeof model !== 'object' || model === null) return undefined;
  const { provider, id } = model as { provider?: unknown; id?: unknown };
  return isModelName(provider) && isModelName(id) ? { provider, id } : undefined;
}

function exitReason(exit: ChildExit): string {
  if (exit.error) return exit.error.message;
  if (exit.signal) return `child process was killed by signal ${exit.signal}`;
  return `child process exited with code ${exit.code}`;
}

/** One start or resume of the run: its child, its files, and its completion promises. */
interface Attempt {
  /** Dropped once the child has exited, keeping its stderr tail. */
  child: RpcChild | undefined;
  stderrTail: string;
  /** Set once the attempt's stderr was released: no stderr tail is kept, also when the child exits later. */
  stderrReleased: boolean;
  systemPromptFile: string | undefined;
  /** What was created at `systemPromptFile`, once known. */
  systemPromptIdentity: OwnedIdentity | undefined;
  /** Settles once the system prompt file is written or its write has failed. */
  preparing: Promise<void> | undefined;
  /** Set when the child settled before its prompt was accepted; the settle is handled on the move to running. */
  settledEarly: boolean;
  stopping: boolean;
  /** This attempt's place in the launch order, reserved when it enters `starting`. */
  slot: LaunchSlot | undefined;
  /** The turn cap resolved for this attempt when it launches. */
  maxTurns: number | undefined;
  /** Set once a turn beyond maxTurns starts; that turn is aborted and not counted. */
  turnLimitReached: boolean;
  abortTimer: NodeJS.Timeout | undefined;
  inactivityTimer: NodeJS.Timeout | undefined;
  /** Dialogs forwarded to `onUiRequest` that have not settled; the inactivity timer is suspended while any is. */
  pendingDialogs: number;
  accepted: Deferred<boolean>;
  terminal: Deferred<RunState>;
  closed: Deferred<void>;
  closing: boolean;
  /** Set once the child has exited, or was never spawned, and the prompt file's removal has started. */
  removing: boolean;
  /** Cleared by `interrupt`, so that `closed` no longer waits for the prompt file's removal. */
  awaitsRemoval: boolean;
  /** The closure of the attempt this one resumes; `closed` waits for it too. */
  prior: Promise<void> | undefined;
  /** Set for a resume that waits in `queued` for `start()`. */
  resume: { message: string; sessionFile: string } | undefined;
}

export function createRun(runOptions: RunOptions): Run {
  // Closures capture `options` without the prompt, which is dropped once it is sent.
  const { prompt: initialPrompt, ...options } = runOptions;
  let prompt: string | undefined = initialPrompt;
  const now = options.now ?? Date.now;
  const abortGraceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
  const launchOrder = options.launchOrder ?? unorderedLaunch;

  let state: RunState = 'queued';
  let reason: string | undefined;
  let transcript = createTranscript();
  let sessionFile: string | undefined;
  let contextWindow: number | undefined;
  let childModel: ChildModel | undefined;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  let attempt = newAttempt();
  let signalListener: (() => void) | undefined;
  /** Children of ended attempts that have not exited yet, each with what detaches it from its attempt. */
  const closingChildren = new Map<RpcChild, () => void>();
  /** Attempts that are closing until their `closed` resolves. */
  const closingAttempts = new Set<Attempt>();
  const lingeringPids = new Set<number>();
  /** Set while `interrupt` ends the run, so that its child is shut down rather than closed. */
  let interrupting = false;

  if (options.restored) {
    const restored = options.restored;
    state = TERMINAL_STATES.has(restored.state) ? restored.state : 'interrupted';
    reason = restored.reason;
    sessionFile = subagentSessionFile(options.sessionDir, restored.sessionFile);
    startedAt = restored.startedAt;
    endedAt = restored.endedAt;
    attempt.accepted.resolve(false);
    attempt.terminal.resolve(state);
    attempt.closing = true;
    attempt.closed.resolve();
  }

  function newAttempt(): Attempt {
    return {
      child: undefined,
      stderrTail: '',
      stderrReleased: false,
      systemPromptFile: undefined,
      systemPromptIdentity: undefined,
      preparing: undefined,
      settledEarly: false,
      stopping: false,
      turnLimitReached: false,
      slot: undefined,
      maxTurns: undefined,
      abortTimer: undefined,
      inactivityTimer: undefined,
      pendingDialogs: 0,
      accepted: deferred<boolean>(),
      terminal: deferred<RunState>(),
      closed: deferred<void>(),
      closing: false,
      removing: false,
      awaitsRemoval: true,
      prior: undefined,
      resume: undefined,
    };
  }

  const run: Run = {
    get agentId() {
      return options.agentId;
    },
    get type() {
      return options.type;
    },
    get description() {
      return options.description;
    },
    get state() {
      return state;
    },
    get reason() {
      return reason;
    },
    get transcript() {
      return transcript;
    },
    get sessionFile() {
      return sessionFile;
    },
    get contextWindow() {
      return contextWindow;
    },
    get childModel() {
      return childModel;
    },
    get stderrTail() {
      return stderrTailOf(attempt);
    },
    get lingeringPids() {
      return [...lingeringPids];
    },
    get startedAt() {
      return startedAt;
    },
    get endedAt() {
      return endedAt;
    },
    start,
    stop,
    interrupt,
    sendMessage,
    releaseOutput,
    whenTerminal: () => (isTerminal() ? Promise.resolve(state) : attempt.terminal.promise),
    whenClosed: () => attempt.closed.promise,
    currentAttempt: () => {
      const current = attempt;
      return {
        closed: current.closed.promise,
        get stderrTail() {
          return stderrTailOf(current);
        },
        releaseStderr: () => releaseStderr(current),
      };
    },
  };

  if (options.signal && !options.signal.aborted && !options.restored) {
    signalListener = () => void stop('stopped by the abort signal');
    options.signal.addEventListener('abort', signalListener, { once: true });
  }

  function isTerminal(): boolean {
    return TERMINAL_STATES.has(state);
  }

  function stderrTailOf(current: Attempt): string {
    return current.stderrReleased ? '' : (current.child?.stderrTail ?? current.stderrTail);
  }

  function releaseOutput(): void {
    if (!isTerminal()) return;
    transcript.release(true);
    releaseStderr(attempt);
    reason = undefined;
  }

  function releaseStderr(current: Attempt): void {
    current.stderrReleased = true;
    current.stderrTail = '';
  }

  function emit(): void {
    try {
      options.onChange?.(run);
    } catch {
      // An observer failure must not break the run's own state transitions.
    }
  }

  function setState(next: RunState): void {
    state = next;
    emit();
  }

  /** Reads `state` past a `setState` call, whose observers may change it where the compiler cannot see. */
  function currentState(): RunState {
    return state;
  }

  function start(): void {
    if (state !== 'queued') return;
    const current = attempt;
    const resume = current.resume;
    current.resume = undefined;
    if (resume) {
      setState('starting');
      void launchResume(current, resume.message, resume.sessionFile);
      return;
    }
    const message = prompt ?? '';
    prompt = undefined;
    if (options.signal?.aborted) {
      finish('stopped', 'stopped by the abort signal');
      return;
    }
    startedAt = now();
    setState('starting');
    // A change observer may have stopped or interrupted the run.
    if (attempt === current && currentState() === 'starting') {
      current.slot = launchOrder.reserve();
      launch(current, message, undefined);
    }
  }

  /** Reserves the launch slot when the resume starts, so a later start cannot spawn ahead of it while the prior attempt closes. */
  async function launchResume(current: Attempt, message: string, resumeFrom: string): Promise<void> {
    // A change observer may have ended the resume on the move to `starting`; a slot reserved now would never be released.
    if (attempt !== current || state !== 'starting') return;
    current.slot = launchOrder.reserve();
    await current.prior;
    const stillStarting = () => attempt === current && state === 'starting';
    // A change observer, a stop, or a shutdown may have ended the resume meanwhile; its end released the slot.
    if (!stillStarting()) return;
    // Checked at use rather than when queued: the file may have changed since it was recorded, or while the resume waited.
    let resolved: string;
    try {
      const claims = options.sessionFiles;
      const file = await resumableSessionFile(options.sessionDir, resumeFrom, claims);
      claims?.claimResume(file);
      resolved = file.path;
    } catch (error) {
      if (stillStarting()) finish('failed', `cannot resume the session: ${rpcErrorMessage(error)}`);
      return;
    }
    if (stillStarting()) launch(current, message, resolved);
  }

  /** Builds the launch synchronously, so a launch error fails the run within `start()`; writes the prompt file before spawning. */
  function launch(current: Attempt, message: string, resumeSessionFile: string | undefined): void {
    const file = join(options.systemPromptDir, `${options.agentId}-${randomBytes(6).toString('hex')}.md`);
    let launchSpec: ChildLaunch;
    try {
      launchSpec = options.buildLaunch({ systemPromptFile: file, resumeSessionFile });
    } catch (error) {
      finish('failed', rpcErrorMessage(error));
      return;
    }
    current.maxTurns = lowerCap(options.maxTurns, launchSpec.maxTurns);
    const prepared = writeSystemPromptFile(current, file, launchSpec.systemPrompt ?? options.systemPrompt);
    current.preparing = prepared.then(
      () => {},
      () => {},
    );
    current.slot?.fill(
      prepared,
      async () => {
        // A stop, an interrupt, or a shutdown may have ended the attempt while the file was written or the arguments resolved.
        const stillStarting = () => attempt === current && state === 'starting';
        if (!stillStarting()) return;
        try {
          const prepared = typeof launchSpec.args === 'function' ? await launchSpec.args() : launchSpec.args;
          if (!stillStarting()) return;
          const args = typeof prepared === 'function' ? prepared() : prepared;
          spawnChild(current, launchSpec, args, message);
        } catch (error) {
          if (stillStarting()) finish('failed', rpcErrorMessage(error));
        }
      },
      (error) => {
        if (attempt === current && state === 'starting') finish('failed', rpcErrorMessage(error));
      },
    );
  }

  /** Owns the file from the moment it is created, so the attempt's close removes even a partially written one. */
  async function writeSystemPromptFile(current: Attempt, file: string, systemPrompt: string): Promise<void> {
    await (options.createSystemPromptDir ?? createPromptDir)(options.systemPromptDir);
    const handle = await open(file, 'wx', 0o600);
    current.systemPromptFile = file;
    try {
      const created = await handle.stat({ bigint: true });
      // Until the write ends, the change time moves, so a partly written file is known without it.
      current.systemPromptIdentity = { kind: 'file', dev: created.dev, ino: created.ino, birthtimeNs: created.birthtimeNs };
      ownAtExit(file, current.systemPromptIdentity);
      await handle.writeFile(systemPrompt);
      const identity = identityOf(await handle.stat({ bigint: true }));
      current.systemPromptIdentity = identity;
      if (identity) ownAtExit(file, identity);
    } finally {
      await handle.close();
    }
  }

  function spawnChild(current: Attempt, launchSpec: ChildLaunch, args: readonly string[], message: string): void {
    let pid: number | undefined;
    let started: RpcChild | undefined;
    current.child = startRpcChild({
      command: launchSpec.command,
      args,
      cwd: launchSpec.cwd,
      env: launchSpec.env,
      spawn: options.spawn,
      requestTimeoutMs: options.requestTimeoutMs,
      stdinCloseGraceMs: options.stdinCloseGraceMs,
      sigtermGraceMs: options.sigtermGraceMs,
      maxLineBytes: options.maxLineBytes,
      onEvent: (event) => handleEvent(current, event),
      onExit: (exit) => {
        if (!exit.unconfirmed && pid !== undefined && lingeringPids.delete(pid)) emit();
        handleExit(current, exit);
      },
      onExitUnconfirmed: () => {
        if (pid === undefined || !started) return;
        trackLingering(pid, started.processExit);
        lingeringPids.add(pid);
        emit();
      },
      onUiRequest: (request, signal) => {
        const onUiRequest = options.onUiRequest;
        if (attempt !== current || current.stopping || isTerminal() || !onUiRequest) {
          return Promise.resolve({ cancelled: true });
        }
        return trackDialog(current, () => onUiRequest(request, signal));
      },
    });

    const child = current.child;
    pid = child.pid;
    started = child;
    // Commands are handled in order, so the session file is known before the prompt is accepted.
    const stateRequest = child.request({ type: 'get_state' }).then(
      async (response) => {
        if (attempt !== current) return;
        const data = response.data as { sessionFile?: unknown; model?: unknown } | undefined;
        contextWindow = contextWindowOf(data?.model);
        childModel = childModelOf(data?.model);
        const reported = subagentSessionFile(options.sessionDir, data?.sessionFile);
        if (reported === undefined) return;
        // A report not decided before its attempt ends is dropped, so the ended run and its record stay as they were.
        const report: ReportedSessionFile = {
          live: () => attempt === current && !isTerminal(),
          settle: (kept) => {
            sessionFile = kept ? reported : undefined;
          },
        };
        if (options.sessionFiles) await options.sessionFiles.claimReported(reported, report);
        else report.settle(true);
      },
      (error) => {
        if (attempt === current) {
          contextWindow = undefined;
          childModel = undefined;
        }
        // Other get_state failures are tolerated: the session path is optional, but an unanswered request is not.
        if (error instanceof RpcTimeoutError) throw error;
      },
    );
    const promptRequest = child.request({ type: 'prompt', message });
    Promise.all([promptRequest, stateRequest]).then(
      ([response]) => {
        accept(current);
        const data = response.data as { disposition?: unknown } | undefined;
        // A handled prompt starts no agent run, so no agent_settled follows.
        if (data?.disposition === 'handled' && attempt === current && state === 'running') {
          finish('completed', undefined);
        }
      },
      (error) => {
        // Without a pid the spawn failed; the exit carries the spawn error as the reason.
        if (attempt !== current || state !== 'starting' || child.pid === undefined) return;
        finish('failed', rpcErrorMessage(error));
      },
    );
  }

  function accept(current: Attempt): void {
    if (attempt !== current || state !== 'starting') return;
    current.accepted.resolve(true);
    setState('running');
    if (attempt !== current || currentState() !== 'running') return;
    if (current.turnLimitReached) void stop(turnLimitReason(current));
    if (current.settledEarly) settle(current);
    armInactivity(current);
  }

  /** Restarts the full timeout; a no-op unless the attempt is running, not stopping, and has no pending dialog. */
  function armInactivity(current: Attempt): void {
    clearTimeout(current.inactivityTimer);
    current.inactivityTimer = undefined;
    if (attempt !== current || state !== 'running' || current.stopping || current.pendingDialogs > 0) return;
    current.inactivityTimer = setTimeout(() => {
      current.inactivityTimer = undefined;
      if (attempt === current && state === 'running') void stop(inactivityReason(inactivityTimeoutMs));
    }, inactivityTimeoutMs);
  }

  function trackDialog(current: Attempt, answer: () => Promise<UiDialogResult>): Promise<UiDialogResult> {
    let result: Promise<UiDialogResult>;
    try {
      result = Promise.resolve(answer());
    } catch (error) {
      result = Promise.reject(error);
    }
    current.pendingDialogs++;
    clearTimeout(current.inactivityTimer);
    current.inactivityTimer = undefined;
    const settled = () => {
      current.pendingDialogs--;
      if (current.pendingDialogs === 0) armInactivity(current);
    };
    result.then(settled, settled);
    return result;
  }

  const inactivityReason = (timeoutMs: number) => `stopped after ${timeoutMs / 60_000} minutes without activity`;

  const turnLimitReason = (current: Attempt) => `stopped after reaching maxTurns (${current.maxTurns})`;

  function handleEvent(current: Attempt, event: RpcEvent): void {
    if (attempt !== current || isTerminal()) return;
    // Re-armed before the transcript step, which can throw on a malformed event: the event is activity either way.
    armInactivity(current);
    // Applied even before the prompt is accepted, so the transcript's byte budget bounds them; only settling and stopping wait.
    if (!(event.type === 'turn_end' && current.turnLimitReached)) transcript.apply(event);
    // pi emits turn_end before agent_settled even on the last turn, so only a turn beyond the limit is stopped.
    const overLimit = event.type === 'turn_start' && current.maxTurns !== undefined && transcript.turns >= current.maxTurns;
    if (overLimit) current.turnLimitReached = true;
    if (state === 'starting') {
      if (event.type === 'agent_settled') current.settledEarly = true;
      return;
    }
    if (event.type === 'agent_settled') return settle(current);
    emit();
    if (overLimit) void stop(turnLimitReason(current));
  }

  function settle(current: Attempt): void {
    if (current.stopping) finish('stopped', reason);
    else if (transcript.lastStopReason === 'error') {
      finish('failed', transcript.lastErrorMessage ?? 'the last assistant message ended with an error');
    } else finish('completed', undefined);
  }

  function handleExit(current: Attempt, exit: ChildExit): void {
    if (attempt !== current || isTerminal()) return;
    if (current.stopping) finish('stopped', reason);
    else finish('failed', exitReason(exit));
  }

  function finish(terminal: RunState, terminalReason: string | undefined): void {
    if (isTerminal()) return;
    const current = attempt;
    reason = boundOptional(terminalReason);
    endedAt = now();
    prompt = undefined;
    current.resume = undefined;
    // Released at the end of the attempt, so later launches never wait for this attempt's file or child cleanup.
    current.slot?.release();
    clearTimeout(current.abortTimer);
    current.abortTimer = undefined;
    clearTimeout(current.inactivityTimer);
    current.inactivityTimer = undefined;
    if (signalListener) {
      options.signal?.removeEventListener('abort', signalListener);
      signalListener = undefined;
    }
    current.accepted.resolve(false);
    setState(terminal);
    current.terminal.resolve(terminal);
    closeAttempt(current);
  }

  function closeAttempt(current: Attempt): void {
    if (current.closing) return;
    current.closing = true;
    closingAttempts.add(current);
    const removeFile = () => {
      current.removing = true;
      const removal = removeSystemPromptFile(current);
      if (current.awaitsRemoval) void removal.then(() => resolveClosed(current));
      else resolveClosed(current);
    };
    const child = current.child;
    if (!child) {
      void removeFile();
      return;
    }
    const detach = () => {
      if (!closingChildren.delete(child)) return;
      current.stderrTail = current.stderrReleased ? '' : child.stderrTail;
      current.child = undefined;
      void removeFile();
    };
    closingChildren.set(child, detach);
    (interrupting ? child.shutdown() : child.close()).then(detach, detach);
  }

  /** Never rejects: a leftover file must not keep the attempt from closing; the exit handler removes it. */
  async function removeSystemPromptFile(current: Attempt): Promise<void> {
    try {
      await current.preparing;
      const file = current.systemPromptFile;
      if (file === undefined) return;
      if (options.removeSystemPromptFile) {
        await options.removeSystemPromptFile(file);
      } else {
        // A file that could not be identified is left: what is at the path may not be the one created.
        const identity = current.systemPromptIdentity;
        if (identity === undefined) return;
        await removeIfOwned(file, identity);
      }
      disownAtExit(file);
    } catch {}
  }

  function resolveClosed(current: Attempt): void {
    const resolve = () => {
      closingAttempts.delete(current);
      current.closed.resolve();
    };
    if (current.prior) current.prior.then(resolve, resolve);
    else resolve();
  }

  function stop(stopReason?: string): Promise<RunState> {
    if (isTerminal()) return Promise.resolve(state);
    const current = attempt;
    if (state === 'queued' || state === 'starting') {
      finish('stopped', stopReason);
      return Promise.resolve(state);
    }
    if (current.stopping) return current.terminal.promise;
    current.stopping = true;
    clearTimeout(current.inactivityTimer);
    current.inactivityTimer = undefined;
    reason = stopReason;
    current.abortTimer = setTimeout(() => {
      if (attempt === current) finish('stopped', reason);
    }, abortGraceMs);
    current.child?.request({ type: 'abort' }).catch(() => {});
    return current.terminal.promise;
  }

  function interrupt(interruptReason?: string): RunState {
    interrupting = true;
    try {
      finish('interrupted', interruptReason);
    } finally {
      interrupting = false;
    }
    // A close in progress may wait on a `close` event without bound; the shutdown's result is bounded.
    for (const [child, detach] of closingChildren) child.shutdown().then(detach, detach);
    // Prompt preparation and file removal have no deadline, so the shutdown's bound must not include them.
    for (const closing of closingAttempts) {
      closing.awaitsRemoval = false;
      if (closing.removing) resolveClosed(closing);
    }
    return state;
  }

  async function sendMessage(message: string): Promise<void> {
    if (state === 'running') {
      const current = attempt;
      if (current.stopping) throw new Error(`agent ${options.agentId} is stopping`);
      try {
        await current.child?.request({ type: 'steer', message });
      } catch (error) {
        if (error instanceof RpcTimeoutError && attempt === current && !isTerminal()) {
          finish('failed', error.message);
        }
        throw error;
      }
      return;
    }
    if (!isTerminal()) throw new Error(`agent ${options.agentId} has not started yet`);
    const resumeFrom = sessionFile;
    if (resumeFrom === undefined) throw new Error(`agent ${options.agentId} has no session to resume`);

    const previous = attempt;
    const current = newAttempt();
    current.prior = previous.closed.promise;
    attempt = current;
    reason = undefined;
    endedAt = undefined;
    if (transcript.released) transcript = createTranscript();
    if (options.queueResumes) {
      current.resume = { message, sessionFile: resumeFrom };
      setState('queued');
    } else {
      setState('starting');
      await launchResume(current, message, resumeFrom);
    }
    if (!(await current.accepted.promise)) {
      throw new Error(`agent ${options.agentId} did not resume: ${reason ?? state}`);
    }
  }

  return run;
}
