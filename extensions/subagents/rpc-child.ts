import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { JsonlDecoder, encodeJsonl } from './jsonl.ts';
import { MAX_OUTPUT_BYTES } from './output.ts';
import { headBytes } from './transcript.ts';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_STDIN_CLOSE_GRACE_MS = 3_000;
export const DEFAULT_SIGTERM_GRACE_MS = 5_000;
/** After the child exits, how long its stdout/stderr may stay open (held by a descendant) before being destroyed. */
const STDIO_DRAIN_AFTER_EXIT_MS = 500;
/** After SIGKILL, how long a close waits for the exit before reporting the child as possibly still alive. */
export const KILL_CONFIRM_MS = 500;
export const SHUTDOWN_SIGTERM_DELAY_MS = 1_000;
export const SHUTDOWN_SIGKILL_DELAY_MS = 1_000;
/** Bounds both the wait for the exit after SIGKILL and the stdio drain after the exit. */
export const SHUTDOWN_STDIO_DRAIN_MS = 250;
/** Holds even for a child that never exits: `shutdown()` then gives up and resolves as `unconfirmed`. */
export const SHUTDOWN_WORST_CASE_MS = SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS + SHUTDOWN_STDIO_DRAIN_MS;
export const STDERR_TAIL_BYTES = 64 * 1024;
/**
 * Upper bound on the child's stdin write buffer (`writableLength`), excluding bytes already in the OS pipe. It admits one message at the
 * tools' 1 MiB input budget even when JSON escapes every character to six bytes.
 */
export const MAX_PENDING_STDIN_BYTES = 8 * 1024 * 1024;
/** How long after a stdin write reports backpressure the stdin stream may go without a `drain` event before the child is stopped. */
export const STDIN_DRAIN_TIMEOUT_MS = 30_000;
/** Records dispatched before yielding to the event loop. */
const DISPATCH_BATCH_SIZE = 256;

const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

/** A record from the child other than `response` and `extension_ui_request`. */
export interface RpcEvent {
  type: string;
  [key: string]: unknown;
}

export interface RpcCommand {
  type: string;
  [key: string]: unknown;
}

export interface RpcResponse {
  type: 'response';
  id: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
  [key: string]: unknown;
}

/** A blocking extension UI request (`select`, `confirm`, `input`, `editor`) from the child. */
export interface UiDialogRequest {
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  [key: string]: unknown;
}

export type UiDialogResult = { value: string } | { confirmed: boolean } | { cancelled: true };

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be spawned, or was stopped because a stdout line exceeded `maxLineBytes`. */
  error?: Error;
  /** Set when a shutdown gave up on a child that did not exit after SIGKILL: the process may still be alive. */
  unconfirmed?: boolean;
}

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface RpcChildOptions {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnFunction;
  onEvent?: (event: RpcEvent) => void;
  /** Called once, after every event written before the exit was delivered. */
  onExit?: (exit: ChildExit) => void;
  /**
   * Called once when the child has not exited `KILL_CONFIRM_MS` after SIGKILL (or a shutdown's
   * shorter deadline), whether the kill failed or the exit is not reported. A close keeps waiting
   * for the exit; a shutdown resolves with `unconfirmed`.
   */
  onExitUnconfirmed?: () => void;

  /**
   * Answers a dialog. A rejection, or no handler, answers `cancelled`. The signal
   * aborts when the child is closed or exits before the handler settles.
   */
  onUiRequest?: (request: UiDialogRequest, signal: AbortSignal) => Promise<UiDialogResult>;
  requestTimeoutMs?: number;
  stdinCloseGraceMs?: number;
  sigtermGraceMs?: number;
  /**
   * Upper bound on one stdout line in UTF-8 bytes. Defaults to `MAX_LINE_BYTES`. A longer line discards
   * the records not yet delivered, stops the child, and sets the limit error on its exit.
   */
  maxLineBytes?: number;
}

export interface RequestOptions {
  timeoutMs?: number;
}

export interface RpcChild {
  readonly pid: number | undefined;
  readonly exited: Promise<ChildExit>;
  /** Resolves once the process is seen to exit, or failed to spawn; never for a process that does not exit. */
  readonly processExit: Promise<void>;
  /** The last 64 KB of the child's stderr. */
  readonly stderrTail: string;
  /** Unparsable lines, untyped records, and responses that match no pending request. */
  readonly ignoredLines: number;
  /** Sends a command and resolves with its successful response; rejects on failure, timeout, exit, or close. */
  request(command: RpcCommand, options?: RequestOptions): Promise<RpcResponse>;
  /** Closes stdin, then escalates to SIGTERM and SIGKILL after the grace periods. Idempotent. */
  close(): Promise<ChildExit>;
  /**
   * Sends an abort, closes stdin, then escalates with the shutdown deadlines, or the close grace
   * periods where those are shorter, and resolves within `SHUTDOWN_WORST_CASE_MS`, as `unconfirmed`
   * when the child did not exit after SIGKILL. A close in progress keeps any deadline that is
   * earlier, and no signal is sent twice. Idempotent.
   */
  shutdown(): Promise<ChildExit>;
}

interface PendingRequest {
  command: string;
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** The rejection of a request the child answered with a failure; the message is the child's error text. */
export class RpcResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RpcResponseError';
  }
}

/** The message of a request's rejection, with a failure the child reported labelled as such. */
export function rpcErrorMessage(error: unknown): string {
  if (error instanceof RpcResponseError) return `subagent RPC error: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** The rejection of a request the child did not answer within its timeout. */
export class RpcTimeoutError extends Error {
  readonly command: string;

  constructor(command: string, timeoutMs: number) {
    super(`${command} request timed out after ${timeoutMs} ms`);
    this.name = 'RpcTimeoutError';
    this.command = command;
  }
}

/** Observer failures must not break record dispatch or exit settlement. */
function notify<A>(observer: ((arg: A) => void) | undefined, arg: A): void {
  try {
    observer?.(arg);
  } catch {
    // Deliberately ignored: the observer owns its own error handling.
  }
}

function isWellFormedResponse(response: Record<string, unknown>, command: string): boolean {
  if (response.command !== command || typeof response.success !== 'boolean') return false;
  return response.success || response.error === undefined || typeof response.error === 'string';
}

export function startRpcChild(options: RpcChildOptions): RpcChild {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const stdinCloseGraceMs = options.stdinCloseGraceMs ?? DEFAULT_STDIN_CLOSE_GRACE_MS;
  const sigtermGraceMs = options.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;

  const decoder = new JsonlDecoder({ maxLineBytes: options.maxLineBytes });
  let queue: unknown[] = [];
  let queueHead = 0;
  let dispatchScheduled = false;
  let stdoutPaused = false;
  let settled: ChildExit | undefined;
  let streamError: Error | undefined;
  const pending = new Map<string, PendingRequest>();
  const dialogs = new Map<string, AbortController>();
  let escalationTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let stdinDrainTimer: NodeJS.Timeout | undefined;
  // Absolute deadlines of the close: a shutdown only ever moves them earlier.
  let sigtermDeadline: number | undefined;
  let sigkillDeadline: number | undefined;
  let confirmDeadline: number | undefined;
  let drainDeadline: number | undefined;
  let sigkillGraceMs = sigtermGraceMs;
  let confirmGraceMs = KILL_CONFIRM_MS;
  let drainMs = STDIO_DRAIN_AFTER_EXIT_MS;
  let sigtermSentAt: number | undefined;
  let sigkillSentAt: number | undefined;
  let exitedAt: number | undefined;
  let unconfirmedReported = false;
  let stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  let ignoredRecords = 0;
  let nextId = 1;
  let exit: ChildExit | undefined;
  let closing: Promise<ChildExit> | undefined;
  let shuttingDown = false;

  let resolveExited!: (exit: ChildExit) => void;
  const exited = new Promise<ChildExit>((resolve) => (resolveExited = resolve));
  let resolveProcessExit!: () => void;
  const processExit = new Promise<void>((resolve) => (resolveProcessExit = resolve));
  let processExitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let shutdownResult: Promise<ChildExit> | undefined;

  let proc: ChildProcess | undefined;
  try {
    const spawn = options.spawn ?? (nodeSpawn as SpawnFunction);
    proc = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const spawnError = error instanceof Error ? error : new Error(String(error));
    queueMicrotask(() => finish({ code: null, signal: null, error: spawnError }));
  }

  /** Settles once every record decoded before the exit has been dispatched. */
  function finish(result: ChildExit): void {
    if (exit || settled) return;
    settled = result;
    if (!dispatchScheduled) settle(result);
  }

  function settle(result: ChildExit): void {
    exit = result;
    clearTimeout(escalationTimer);
    clearTimeout(drainTimer);
    clearTimeout(stdinDrainTimer);
    const reason = !result.error
      ? `child process exited (code ${result.code}, signal ${result.signal})`
      : result.error === streamError
        ? result.error.message
        : `child process failed to start: ${result.error.message}`;
    rejectAllPending(reason);
    for (const controller of dialogs.values()) controller.abort();
    dialogs.clear();
    if (!result.unconfirmed) resolveProcessExit();
    resolveExited(result);
    notify(options.onExit, result);
  }

  function rejectAllPending(reason: string): void {
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      pending.delete(id);
      request.reject(new Error(`${request.command} request rejected: ${reason}`));
    }
  }

  function write(record: unknown): 'written' | 'closed' | 'full' {
    const stdin = proc?.stdin;
    if (!stdin?.writable || stdin.writableEnded) return 'closed';
    // A Buffer, so that `writableLength` counts bytes: a socket keeps strings undecoded and counts characters.
    const line = Buffer.from(encodeJsonl(record));
    if (stdin.writableLength + line.length > MAX_PENDING_STDIN_BYTES) return 'full';
    if (!stdin.write(line) && stdinDrainTimer === undefined) {
      stdinDrainTimer = setTimeout(stopOnStalledStdin, STDIN_DRAIN_TIMEOUT_MS);
      stdin.once('drain', () => {
        clearTimeout(stdinDrainTimer);
        stdinDrainTimer = undefined;
      });
    }
    return 'written';
  }

  function stopOnStalledStdin(): void {
    stdinDrainTimer = undefined;
    if (exit || settled) return;
    rejectAllPending(`child stdin did not drain within ${STDIN_DRAIN_TIMEOUT_MS} ms`);
    void shutdown();
  }

  /** A dialog answer the child cannot receive leaves it waiting, so a full stdin stops the child instead. */
  function writeUiResponse(response: Record<string, unknown>): void {
    if (write({ type: 'extension_ui_response', ...response }) === 'full') void shutdown();
  }

  // Dispatch waits for a later turn of the event loop so that an oversized line read in the same turn
  // discards the records before it: a run must not complete on a stream that then breaks the protocol.
  function enqueue(records: unknown[]): void {
    for (const record of records) queue.push(record);
    if (queue.length > queueHead && !dispatchScheduled) {
      dispatchScheduled = true;
      setImmediate(dispatchBatch);
    }
  }

  function dispatchBatch(): void {
    const end = Math.min(queue.length, queueHead + DISPATCH_BATCH_SIZE);
    while (queueHead < end) {
      const record = queue[queueHead];
      queue[queueHead++] = undefined;
      handleRecord(record);
    }
    if (queueHead < queue.length) {
      setImmediate(dispatchBatch);
      return;
    }
    queue = [];
    queueHead = 0;
    dispatchScheduled = false;
    resumeStdout();
    if (settled && !exit) settle(settled);
  }

  /** Holds stdout while more than one batch waits, so a fast producer cannot grow the queue without bound. */
  function applyBackpressure(): void {
    const stdout = proc?.stdout;
    if (!stdout || queue.length - queueHead <= DISPATCH_BATCH_SIZE) return;
    stdoutPaused = true;
    // Checked on the stream, not on stdoutPaused: Node resumes stdout on its own when the child exits.
    if (stdout.readableFlowing !== false) stdout.pause();
  }

  function resumeStdout(): void {
    if (!stdoutPaused) return;
    stdoutPaused = false;
    proc?.stdout?.resume();
  }

  const earlier = (deadline: number | undefined, candidate: number) => (deadline === undefined ? candidate : Math.min(deadline, candidate));

  function destroyStdio(): void {
    enqueue(decoder.flush());
    proc?.stdout?.destroy();
    proc?.stderr?.destroy();
  }

  function scheduleDrain(): void {
    clearTimeout(drainTimer);
    if (exit || settled || drainDeadline === undefined) return;
    const delay = drainDeadline - Date.now();
    if (delay <= 0) destroyStdio();
    else drainTimer = setTimeout(destroyStdio, delay);
  }

  function nextEscalation(): number | undefined {
    if (sigtermSentAt === undefined) return sigtermDeadline;
    if (sigkillSentAt === undefined) return sigkillDeadline;
    return unconfirmedReported && !shuttingDown ? undefined : confirmDeadline;
  }

  function scheduleEscalation(): void {
    clearTimeout(escalationTimer);
    const deadline = nextEscalation();
    if (exit || settled || exitedAt !== undefined || deadline === undefined) return;
    const delay = deadline - Date.now();
    if (delay <= 0) escalate();
    else escalationTimer = setTimeout(escalate, delay);
  }

  function kill(signal: NodeJS.Signals): void {
    try {
      proc?.kill(signal);
    } catch {
      // A failed kill is caught by the exit confirmation deadline.
    }
  }

  function escalate(): void {
    const now = Date.now();
    if (sigtermSentAt === undefined) {
      sigtermSentAt = now;
      sigkillDeadline = earlier(sigkillDeadline, now + sigkillGraceMs);
      kill('SIGTERM');
    } else if (sigkillSentAt === undefined) {
      sigkillSentAt = now;
      confirmDeadline = earlier(confirmDeadline, now + confirmGraceMs);
      kill('SIGKILL');
    } else {
      if (!unconfirmedReported) {
        unconfirmedReported = true;
        notify(options.onExitUnconfirmed, undefined);
      }
      if (shuttingDown) {
        destroyStdio();
        finish({ code: null, signal: null, unconfirmed: true, ...(streamError && { error: streamError }) });
        return;
      }
    }
    scheduleEscalation();
  }

  /** Stops a child whose stdout broke the line budget; its exit then carries the error. */
  function abortOnStreamError(error: Error): void {
    if (streamError || exit) return;
    streamError = error;
    queue = [];
    queueHead = 0;
    // Drained to EOF, so 'close' is not held back by a paused pipe.
    resumeStdout();
    closing ??= exited;
    rejectAllPending(error.message);
    for (const controller of dialogs.values()) controller.abort();
    dialogs.clear();
    proc?.stdin?.end();
    sigtermDeadline = earlier(sigtermDeadline, Date.now());
    scheduleEscalation();
  }

  function handleRecord(record: unknown): void {
    if (exit) return;
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      ignoredRecords++;
      return;
    }
    const typed = record as Record<string, unknown>;
    if (typeof typed.type !== 'string') {
      ignoredRecords++;
      return;
    }
    if (typed.type === 'response') {
      handleResponse(typed as RpcResponse);
      return;
    }
    if (typed.type === 'extension_ui_request') {
      handleUiRequest(typed);
      return;
    }
    notify(options.onEvent, typed as RpcEvent);
  }

  function handleResponse(response: RpcResponse): void {
    const request = typeof response.id === 'string' ? pending.get(response.id) : undefined;
    if (!request) {
      ignoredRecords++;
      return;
    }
    pending.delete(response.id);
    clearTimeout(request.timer);
    if (!isWellFormedResponse(response, request.command)) {
      request.reject(new Error(`malformed ${request.command} response from the subagent`));
    } else if (response.success) {
      request.resolve(response);
    } else {
      const error = response.error === undefined ? `${request.command} failed` : headBytes(response.error, MAX_OUTPUT_BYTES);
      request.reject(new RpcResponseError(error));
    }
  }

  function handleUiRequest(record: Record<string, unknown>): void {
    const id = record.id;
    if (typeof id !== 'string' || typeof record.method !== 'string' || !DIALOG_METHODS.has(record.method)) return;
    const request = { ...record, title: typeof record.title === 'string' ? record.title : '' } as UiDialogRequest;
    delete (request as Record<string, unknown>).type;
    const controller = new AbortController();
    dialogs.set(id, controller);
    const answer = (result: UiDialogResult) => {
      if (dialogs.get(id) !== controller) return;
      dialogs.delete(id);
      writeUiResponse({ id, ...result });
    };
    if (!options.onUiRequest || closing) {
      answer({ cancelled: true });
      return;
    }
    let handled: Promise<UiDialogResult>;
    try {
      handled = Promise.resolve(options.onUiRequest(request, controller.signal));
    } catch {
      handled = Promise.resolve({ cancelled: true });
    }
    handled.then(
      (result) => answer(result),
      () => answer({ cancelled: true }),
    );
  }

  function appendStderr(chunk: Buffer): void {
    stderrChunks.push(chunk);
    stderrBytes += chunk.length;
    if (stderrBytes > STDERR_TAIL_BYTES * 2) {
      const joined = Buffer.concat(stderrChunks);
      const tail = joined.subarray(joined.length - STDERR_TAIL_BYTES);
      stderrChunks = [tail];
      stderrBytes = tail.length;
    }
  }

  function stderrTail(): string {
    let joined = Buffer.concat(stderrChunks);
    if (joined.length > STDERR_TAIL_BYTES) joined = joined.subarray(joined.length - STDERR_TAIL_BYTES);
    let start = 0;
    // A byte cut may land inside a UTF-8 sequence; drop its continuation bytes.
    while (start < joined.length && start < 4 && (joined[start] & 0xc0) === 0x80) start++;
    return joined.subarray(start).toString('utf8');
  }

  if (proc) {
    const child = proc;
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => {
      enqueue(decoder.push(chunk));
      if (decoder.error) abortOnStreamError(decoder.error);
      else applyBackpressure();
    });
    const flushStdout = () => enqueue(decoder.flush());
    child.stdout?.on('end', flushStdout);
    child.stderr?.on('data', appendStderr);
    child.on('error', (error) => {
      if (child.pid === undefined) finish({ code: null, signal: null, error });
    });
    // 'close' waits for stdout/stderr EOF, which a descendant holding the inherited pipes can delay forever.
    child.on('exit', (code, signal) => {
      processExitStatus = { code, signal };
      resolveProcessExit();
      exitedAt = Date.now();
      clearTimeout(escalationTimer);
      drainDeadline = exitedAt + drainMs;
      if (shuttingDown && confirmDeadline !== undefined) drainDeadline = Math.min(drainDeadline, confirmDeadline);
      scheduleDrain();
    });
    child.on('close', (code, signal) => finish({ code, signal, ...(streamError && { error: streamError }) }));
  }

  function request(command: RpcCommand, requestOptions: RequestOptions = {}): Promise<RpcResponse> {
    if (exit || settled) return Promise.reject(new Error(`${command.type} request rejected: child process has exited`));
    if (closing) return Promise.reject(new Error(`${command.type} request rejected: child process is closing`));
    const id = `req-${nextId++}`;
    const timeoutMs = requestOptions.timeoutMs ?? requestTimeoutMs;
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RpcTimeoutError(command.type, timeoutMs));
      }, timeoutMs);
      pending.set(id, { command: command.type, resolve, reject, timer });
      const written = write({ ...command, id });
      if (written !== 'written') {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`${command.type} request rejected: child stdin is ${written}`));
      }
    });
  }

  function close(): Promise<ChildExit> {
    if (exit || settled) return exited;
    if (closing) return closing;
    closing = exited;
    rejectAllPending('child process is closing');
    for (const [id, controller] of dialogs) {
      dialogs.delete(id);
      controller.abort();
      writeUiResponse({ id, cancelled: true });
    }
    proc?.stdin?.end();
    if (proc) {
      sigtermDeadline = earlier(sigtermDeadline, Date.now() + stdinCloseGraceMs);
      scheduleEscalation();
    }
    return closing;
  }

  /**
   * Settles with the exit, or at the cutoff with what is known by then: the exit status once the
   * process was seen to exit, `unconfirmed` otherwise. `exited` itself still settles only after
   * stdout is dispatched and closed, so that no record is lost.
   */
  function withCutoff(cutoff: number): Promise<ChildExit> {
    return new Promise<ChildExit>((resolve) => {
      const timer = setTimeout(() => {
        const error = streamError && { error: streamError };
        // Reported before resolving, so that the process is reserved before anyone acts on the result.
        if (!processExitStatus && !unconfirmedReported) {
          unconfirmedReported = true;
          notify(options.onExitUnconfirmed, undefined);
        }
        resolve(processExitStatus ? { ...processExitStatus, ...error } : { code: null, signal: null, unconfirmed: true, ...error });
      }, cutoff - Date.now());
      void exited.then((result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  function shutdown(): Promise<ChildExit> {
    if (shutdownResult) return shutdownResult;
    if (exit) return exited;
    // Exited and closed, with records still being dispatched: the result is known, `exited` follows later.
    if (settled) {
      shutdownResult = Promise.resolve(settled);
      return shutdownResult;
    }
    shutdownResult = withCutoff(
      Date.now() +
        Math.min(stdinCloseGraceMs, SHUTDOWN_SIGTERM_DELAY_MS) +
        Math.min(sigtermGraceMs, SHUTDOWN_SIGKILL_DELAY_MS) +
        SHUTDOWN_STDIO_DRAIN_MS,
    );
    // Without an id the response matches no request; the abort only has to reach the child before stdin EOF.
    write({ type: 'abort' });
    // close() returns `exited`, which shutdownResult already waits on with a cutoff.
    void close();
    shuttingDown = true;
    const now = Date.now();
    sigkillGraceMs = Math.min(sigtermGraceMs, SHUTDOWN_SIGKILL_DELAY_MS);
    confirmGraceMs = SHUTDOWN_STDIO_DRAIN_MS;
    drainMs = Math.min(drainMs, SHUTDOWN_STDIO_DRAIN_MS);
    if (exitedAt !== undefined) {
      drainDeadline = earlier(drainDeadline, Math.max(now, exitedAt + drainMs));
      scheduleDrain();
      return shutdownResult;
    }
    if (sigtermSentAt === undefined) {
      sigtermDeadline = earlier(sigtermDeadline, now + Math.min(stdinCloseGraceMs, SHUTDOWN_SIGTERM_DELAY_MS));
    } else if (sigkillSentAt === undefined) {
      sigkillDeadline = earlier(sigkillDeadline, Math.max(now, sigtermSentAt + sigkillGraceMs));
    } else {
      confirmDeadline = earlier(confirmDeadline, Math.max(now, sigkillSentAt + confirmGraceMs));
    }
    scheduleEscalation();
    return shutdownResult;
  }

  return {
    get pid() {
      return proc?.pid;
    },
    exited,
    processExit,
    get stderrTail() {
      return stderrTail();
    },
    get ignoredLines() {
      return decoder.invalidLines + ignoredRecords;
    },
    request,
    close,
    shutdown,
  };
}
