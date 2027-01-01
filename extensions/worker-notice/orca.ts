import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const PEEK_TIMEOUT_MS = 1_000;
const MAX_PEEK_BYTES = 128 * 1024;
const SETTLEMENT_TIMEOUT_MS = 12_000;
const WAKEUP =
  /^You have (1 orchestration message|(?:[2-9]|[1-9][0-9]+) orchestration messages)\. Run `orca orchestration check --run (run_[0-9a-f]{12}) --terminal (term_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`\.$/;
const COMPLETION_FIELDS = new Set(['id', 'type', 'from', 'subject', 'body', 'priority', 'followUp', 'payload']);

type Mailbox = { run: string; terminal: string };
type PeekResult = 'empty' | 'completions';
type Run = {
  mailbox?: Mailbox;
  cancelled: AbortController;
};
type Waiter = { run: Run; settled: PromiseWithResolvers<true> };

function hasLocalRoute(terminal: string): boolean {
  const env = process.env;
  // The consuming command has no explicit route, and the Orca launcher can hand off to another CLI.
  return (
    env.ORCA_TERMINAL_HANDLE === terminal &&
    (!env.ORCA_ENVIRONMENT || env.ORCA_ENVIRONMENT === 'local') &&
    !env.ORCA_PAIRING_CODE &&
    !env.ORCA_REMOTE_PAIRING &&
    (!env.ORCA_CLI_COMMAND || env.ORCA_CLI_COMMAND === 'orca') &&
    !env.ORCA_DEV_REPO_ROOT
  );
}

function wakeupMailbox(text: string): Mailbox | undefined {
  const match = text.length <= 192 ? WAKEUP.exec(text) : null;
  if (!match || match[0] !== text) return;
  const [, , run, terminal] = match;
  if (hasLocalRoute(terminal)) return { run, terminal };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalCompletion(message: unknown): boolean {
  return (
    record(message) &&
    message.type === 'worker_done' &&
    (!Object.hasOwn(message, 'priority') || message.priority === 'normal') &&
    typeof message.id === 'string' &&
    /^msg_[0-9a-f]{12}$/.test(message.id) &&
    typeof message.from === 'string' &&
    message.from.length > 0 &&
    Object.entries(message).every(([key, value]) => COMPLETION_FIELDS.has(key) && (key === 'payload' || typeof value === 'string'))
  );
}

function classify(stdout: string): PeekResult | undefined {
  const value: unknown = JSON.parse(stdout);
  if (!record(value) || value.ok !== true || Object.keys(value).length !== 2) return;
  const result = value.result;
  if (!record(result) || Object.keys(result).length !== 1) return;
  const { messages } = result;
  if (!Array.isArray(messages) || !messages.every(normalCompletion)) return;
  // Orca serializes this view with JSON.stringify. Reject duplicate fields that JSON.parse would hide.
  const compact = stdout.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/gs, (token) => (token.startsWith('"') ? token : ''));
  if (JSON.stringify(value) === compact) return messages.length === 0 ? 'empty' : 'completions';
}

async function withDeadline<T>(parent: AbortSignal, timeout: number, work: (signal: AbortSignal) => Promise<T>) {
  if (parent.aborted) return;
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), timeout);
  const interrupted = Promise.withResolvers<undefined>();
  const interrupt = () => interrupted.resolve(undefined);
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    const result = await Promise.race([work(signal), interrupted.promise]);
    if (!signal.aborted) return result;
  } finally {
    signal.removeEventListener('abort', interrupt);
    clearTimeout(timer);
  }
}

async function peek(pi: ExtensionAPI, { run, terminal }: Mailbox, signal: AbortSignal): Promise<PeekResult | undefined> {
  if (!hasLocalRoute(terminal)) return;
  try {
    const result = await withDeadline(signal, PEEK_TIMEOUT_MS, (signal) =>
      pi.exec('orca', ['orchestration', 'check', '--run', run, '--terminal', terminal, '--environment', 'local', '--peek', '--json'], {
        signal,
        timeout: PEEK_TIMEOUT_MS,
        maxBuffer: MAX_PEEK_BYTES,
      }),
    );
    if (result?.code !== 0 || result.killed !== false || result.truncated !== false || result.stderr !== '') return;
    if (!signal.aborted && hasLocalRoute(terminal)) return classify(result.stdout);
  } catch {
    // Errors are not evidence of an empty mailbox.
  }
}

export function registerOrcaWakeups(pi: ExtensionAPI): void {
  let session: AbortController | undefined;
  let run: Run | undefined;
  let waiter: Waiter | undefined;

  function resetSession() {
    session?.abort();
    session = undefined;
    run = undefined;
    waiter = undefined;
  }

  pi.on('session_start', (_event, ctx) => {
    resetSession();
    if (ctx.mode === 'tui') session = new AbortController();
  });
  pi.on('session_shutdown', resetSession);

  pi.on('message_start', ({ message }) => {
    if (!session || message.role !== 'user') return;
    // Pi can run multiple agent_start/agent_end pairs before settling; only delivered user input updates the marker.
    run ??= { cancelled: new AbortController() };
    const { content } = message;
    if (typeof content === 'string') {
      run.mailbox = wakeupMailbox(content);
    } else {
      const [part] = content;
      run.mailbox = content.length === 1 && part?.type === 'text' ? wakeupMailbox(part.text) : undefined;
    }
  });

  pi.on('agent_settled', ({ aborted }) => {
    const finished = run;
    run = undefined;
    if (aborted) finished?.cancelled.abort();
    else if (waiter && waiter.run === finished) waiter.settled.resolve(true);
  });

  pi.on('input', async (event, ctx) => {
    if (!session || ctx.mode !== 'tui' || event.source !== 'interactive' || event.images?.length) return;
    const mailbox = wakeupMailbox(event.text);
    if (!mailbox) return;
    const active = run;
    const agentSignal = ctx.signal;
    const signals = [session.signal];
    if (agentSignal) signals.push(agentSignal);
    if (active) signals.push(active.cancelled.signal);
    const signal = AbortSignal.any(signals);
    // Reserve the only wait slot before peeking so settlement during that peek is not missed.
    const overlap =
      !waiter && event.streamingBehavior === 'steer' && active?.mailbox?.run === mailbox.run && active.mailbox.terminal === mailbox.terminal
        ? { run: active, settled: Promise.withResolvers<true>() }
        : undefined;
    if (overlap) waiter = overlap;
    try {
      const first = await peek(pi, mailbox, signal);
      if (signal.aborted) return;
      if (first === 'empty') return { action: 'handled' };
      if (!overlap || first !== 'completions') return;
      if (!(await withDeadline(signal, SETTLEMENT_TIMEOUT_MS, () => overlap.settled.promise))) return;
      const second = await peek(pi, mailbox, signal);
      if (!signal.aborted && second === 'empty') return { action: 'handled' };
    } finally {
      if (overlap && waiter === overlap) waiter = undefined;
    }
  });
}
