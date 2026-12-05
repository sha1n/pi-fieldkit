// An in-process stand-in for a pi RPC child, driven by the test: it answers commands per its
// behaviour, and exits only when the test (or a signal it does not ignore) makes it.
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { Registry } from '../../../extensions/subagents/registry.ts';
import type { SpawnFunction } from '../../../extensions/subagents/rpc-child.ts';
import type { RunState } from '../../../extensions/subagents/run.ts';
import { existingFile } from './existing-file.ts';

export interface FakeBehaviour {
  /** Answer `steer` requests; otherwise they stay unanswered. Default true. */
  ackSteer?: boolean;
  /** Answer `abort` and settle the agent; otherwise the abort is ignored. Default true. */
  honourAbort?: boolean;
  /** Exit when stdin reaches EOF. Default false: the child lingers until released or killed. */
  exitOnEof?: boolean;
  /** Exit on SIGTERM. Default false. */
  exitOnSigterm?: boolean;
  /** Exit on SIGKILL. Default true; false models a kill that failed or an exit that is never reported. */
  exitOnSigkill?: boolean;
  /** Emit `close` once exited with stdio closed. Default true; false models a `close` that never arrives. */
  closeAfterExit?: boolean;
  /** On SIGKILL, keep stdout/stderr open as a descendant holding the pipes would. Default true. */
  holdPipesAfterKill?: boolean;
  /** The directory the child reports its session file in, created there; default the fictional `/fake`. */
  sessionDir?: string;
}

export interface FakeChildLogEntry {
  at: number;
  what: string;
}

export interface FakeChild {
  readonly pid: number;
  /** The commands the child received, in order. */
  readonly commands: Array<Record<string, unknown>>;
  /** Timestamped `command:<type>`, `stdin-eof`, `signal:<sig>`, `exit`, and `close` entries. */
  readonly log: FakeChildLogEntry[];
  readonly exited: boolean;
  readonly closed: boolean;
  /** Emits `agent_settled`, ending the current agent run. */
  settle(): void;
  /** Exits with the code and closes stdio. */
  exit(code?: number | null, signal?: NodeJS.Signals | null): void;
  /** Writes raw text to the child's stdout. */
  writeStdout(text: string): void;
}

export interface FakeSpawner {
  spawn: SpawnFunction;
  children: FakeChild[];
  /** Spawned children whose `exit` has not fired. */
  live(): number;
  /** The highest `live()` seen at any spawn. */
  maxLive: number;
}

/**
 * Types a test spawner as pi's `SpawnFunction`. Fakes return EventEmitters standing in for a
 * `ChildProcess`, whose many members no stand-in implements, so the cast cannot be checked.
 */
export const asSpawn = (spawn: (...args: never[]) => unknown): SpawnFunction => spawn as unknown as SpawnFunction;

let nextPid = 100_000;

export function fakeSpawner(behaviour: FakeBehaviour = {}, clock: () => number = Date.now): FakeSpawner {
  const spawner: FakeSpawner = {
    children: [],
    maxLive: 0,
    live: () => spawner.children.filter((child) => !child.exited).length,
    spawn: () => {
      const child = createFakeChild(behaviour, clock);
      spawner.children.push(child);
      spawner.maxLive = Math.max(spawner.maxLive, spawner.live());
      return child.process;
    },
  };
  return spawner;
}

function createFakeChild(behaviour: FakeBehaviour, clock: () => number): FakeChild & { process: ChildProcess } {
  const ackSteer = behaviour.ackSteer ?? true;
  const honourAbort = behaviour.honourAbort ?? true;
  const holdPipesAfterKill = behaviour.holdPipesAfterKill ?? true;
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const commands: Array<Record<string, unknown>> = [];
  const log: FakeChildLogEntry[] = [];
  let exited = false;
  let closed = false;
  let openPipes = 2;
  let buffered = '';

  const record = (what: string) => log.push({ at: clock(), what });
  const send = (value: unknown) => {
    if (!stdout.destroyed && !stdout.writableEnded) stdout.write(`${JSON.stringify(value)}\n`);
  };
  const respond = (command: Record<string, unknown>, data?: unknown) =>
    send({ type: 'response', id: command.id, command: command.type, success: true, data });

  function handle(command: Record<string, unknown>): void {
    commands.push(command);
    record(`command:${String(command.type)}`);
    if (exited) return;
    switch (command.type) {
      case 'get_state':
        respond(command, {
          sessionFile: behaviour.sessionDir === undefined ? `/fake/${pid}.jsonl` : existingFile(join(behaviour.sessionDir, `${pid}.jsonl`)),
        });
        break;
      case 'prompt':
        respond(command);
        break;
      case 'steer':
        if (ackSteer) respond(command);
        break;
      case 'abort':
        if (honourAbort) {
          respond(command);
          send({ type: 'agent_settled' });
        }
        break;
    }
  }

  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      buffered += chunk.toString('utf8');
      let newline = buffered.indexOf('\n');
      while (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim() !== '') handle(JSON.parse(line) as Record<string, unknown>);
        newline = buffered.indexOf('\n');
      }
      callback();
    },
    final(callback) {
      record('stdin-eof');
      callback();
      if (behaviour.exitOnEof) exit(0, null);
    },
  });

  const pipeClosed = () => {
    openPipes--;
    maybeClose();
  };
  stdout.on('close', pipeClosed);
  stderr.on('close', pipeClosed);

  function maybeClose(): void {
    if (!exited || closed || openPipes > 0 || behaviour.closeAfterExit === false) return;
    closed = true;
    record('close');
    proc.emit('close', exitCode, exitSignal);
  }

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  function exit(code: number | null = 0, signal: NodeJS.Signals | null = null, keepPipes = false): void {
    if (exited) return;
    exited = true;
    exitCode = code;
    exitSignal = signal;
    record('exit');
    proc.emit('exit', code, signal);
    if (!keepPipes) {
      stdout.end();
      stderr.end();
    }
    maybeClose();
  }

  const pid = nextPid++;
  Object.assign(proc, {
    pid,
    stdin,
    stdout,
    stderr,
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      record(`signal:${signal}`);
      if (exited) return false;
      if (signal === 'SIGKILL' && (behaviour.exitOnSigkill ?? true)) exit(null, 'SIGKILL', holdPipesAfterKill);
      else if (signal === 'SIGTERM' && behaviour.exitOnSigterm) exit(null, 'SIGTERM');
      return true;
    },
  });

  return {
    process: proc as unknown as ChildProcess,
    pid,
    commands,
    log,
    get exited() {
      return exited;
    },
    get closed() {
      return closed;
    },
    settle: () => send({ type: 'agent_settled' }),
    exit: (code = 0, signal = null) => exit(code, signal),
    writeStdout: (text: string) => void stdout.write(text),
  };
}

/** Lets stream, nextTick, and promise callbacks run without advancing mocked timers. */
export async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** How long a wait helper lets real file system work run before it fails the test. */
export const WAIT_TIMEOUT_MS = 5_000;

/**
 * Flushes until `condition` holds, without advancing mocked timers; fails after `WAIT_TIMEOUT_MS`
 * of real time, measured with `performance`, which `mock.timers` leaves alone.
 * Kept apart from `test/helpers/wait.ts`, whose `setTimeout` polling stalls under mocked timers.
 */
export async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + WAIT_TIMEOUT_MS;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out after ${WAIT_TIMEOUT_MS} ms waiting for ${what}`);
    await flush(1);
  }
}

/** Waits until `count` children have been spawned in total. */
export function waitForSpawn(spawner: FakeSpawner, count: number): Promise<void> {
  return waitFor(() => spawner.children.length >= count, `${count} spawned children (${spawner.children.length} so far)`);
}

/** Waits until every listed run of `registry` is in `state`. */
export function waitForState(registry: Pick<Registry, 'get'>, agentIds: string | readonly string[], state: RunState): Promise<void> {
  const ids = typeof agentIds === 'string' ? [agentIds] : agentIds;
  return waitFor(() => ids.every((id) => registry.get(id)?.state === state), `${ids.join(', ')} to be ${state}`);
}

/** A test-owned gate per call, such as each launch's `createSystemPromptDir` or `removeSystemPromptFile`. */
export interface Gate {
  /** Passes as the run option: each call waits for its own release while the gate holds, else resolves at once. */
  readonly hook: (path: string) => Promise<void>;
  /** The paths of all calls so far, in order. */
  readonly calls: readonly string[];
  /** Makes later calls wait for their release. */
  hold(): void;
  /** Releases the call at `index`, or every held call; later calls resolve at once until `hold`. */
  release(index?: number): void;
}

export function gate(options: { held?: boolean; andThen?: (path: string) => Promise<void> } = {}): Gate {
  let held = options.held ?? false;
  const calls: string[] = [];
  const pending = new Map<number, () => void>();
  return {
    calls,
    hook: async (path) => {
      const index = calls.push(path) - 1;
      if (held) await new Promise<void>((resolve) => pending.set(index, resolve));
      await options.andThen?.(path);
    },
    hold: () => {
      held = true;
    },
    release: (index) => {
      if (index === undefined) {
        held = false;
        for (const resolve of pending.values()) resolve();
        pending.clear();
        return;
      }
      pending.get(index)?.();
      pending.delete(index);
    },
  };
}
