#!/usr/bin/env node
// Stub of `pi --mode rpc` for integration tests. Speaks LF-delimited JSONL on
// stdin/stdout and is scripted per test:
//
//   scenario: `--scenario <name>` argument, else STUB_SCENARIO, else "normal"
//   options:  STUB_OPTIONS (JSON object), see `defaults` below
//
// Scenarios:
//   normal             prompt -> events -> agent_settled
//   early-exit         writes options.stderr and exits with options.exitCode before reading stdin
//   exit-on-prompt     exits with options.exitCode on `prompt` without a response
//   exit-mid-run       accepts the prompt, emits part of a turn, then exits with
//                      options.exitCode, or kills itself with options.signal
//   hang               accepts the prompt, emits part of a turn, never settles until `abort`
//   ignore-abort       like hang, but `abort` is acknowledged and ignored
//   hang-next-turn     accepts the prompt, emits a tool-use turn, starts a second turn and
//                      never settles until `abort`, which ends that turn as aborted
//   ignore-stdin-close like normal, but does not exit when stdin closes (needs SIGTERM)
//   ignore-sigterm     like ignore-stdin-close, and also ignores SIGTERM (needs SIGKILL)
//   dialog             accepts the prompt, sends one blocking extension_ui_request per
//                      entry of options.dialogs and waits for each extension_ui_response;
//                      every response is reported back as an assistant message_end whose
//                      text is the JSON of the response; then settles
//   fire-and-forget    accepts the prompt, sends notify/setStatus/setWidget/setTitle/
//                      set_editor_text requests, then settles
//   garbage            accepts the prompt, writes unparsable and unknown lines, then settles
//   stderr-flood       writes options.stderrBytes of stderr ending in "STDERR-END", then normal
//   no-response        never responds to any command
//
// Options valid for every scenario:
//   responseDelayMs    delay before each response (a command's own `stubDelayMs` wins)
//   eventDelayMs       delay between emitted events
//   recordFile         append one JSONL line {argv} at start and {received} per stdin record
//   ignoreStdinClose, ignoreSigterm   as the scenarios of the same name
//   finalText, stopReason             of the final assistant message
//   errorMessage                      of the final assistant message, when set
//   errorMessageRepeat                times errorMessage is repeated (default 1); keeps a huge
//                                     message out of the environment, which Linux caps at 128 KiB per variable
//   stderrOnStdinClose                written to stderr when stdin closes, before the exit
//   sessionFile                       reported by get_state, when set
//   model                             reported by get_state as `model`, when set
//   usage                             fields that replace those of every assistant message's usage
//
// Commands: `prompt`, `steer`, `abort`, `get_state`, and the stub-only
// `stub_echo` (responds with data = command.payload). Other types get
// success:false "Unknown command: <type>".
import { appendFileSync } from 'node:fs';
import { sleep } from '../../helpers/wait.ts';

const argv = process.argv.slice(2);
const scenarioFlag = argv.indexOf('--scenario');
const scenario = (scenarioFlag >= 0 ? argv[scenarioFlag + 1] : undefined) ?? process.env.STUB_SCENARIO ?? 'normal';

const defaults = {
  exitCode: undefined,
  signal: undefined,
  stderr: 'Error: model not found: stub/missing',
  stderrBytes: 200_000,
  responseDelayMs: 0,
  eventDelayMs: 0,
  recordFile: undefined,
  ignoreStdinClose: scenario === 'ignore-stdin-close' || scenario === 'ignore-sigterm',
  ignoreSigterm: scenario === 'ignore-sigterm',
  dialogs: ['confirm'],
  // Per-method overrides of the dialog request fields, keyed by method.
  dialogFields: {},
  finalText: 'stub final answer',
  stopReason: 'stop',
};
const options = { ...defaults, ...JSON.parse(process.env.STUB_OPTIONS || '{}') };

function record(entry) {
  if (options.recordFile) appendFileSync(options.recordFile, `${JSON.stringify(entry)}\n`);
}

function writeLine(line) {
  process.stdout.write(`${line}\n`);
}

function emit(event) {
  writeLine(JSON.stringify(event));
}

// Exits only after stdout and stderr are flushed, so the parent sees everything written before the exit.
function exitAfterFlush(code, signal) {
  process.stderr.write('', () =>
    process.stdout.write('', () => {
      if (signal) process.kill(process.pid, signal);
      else process.exit(code);
    }),
  );
}

async function emitAll(events) {
  for (const event of events) {
    emit(event);
    if (options.eventDelayMs > 0) await sleep(options.eventDelayMs);
  }
}

function respond(command, fields) {
  if (scenario === 'no-response') return;
  const delay = command.stubDelayMs ?? options.responseDelayMs;
  const response = { type: 'response', command: command.type, ...fields };
  if (command.id !== undefined) response.id = command.id;
  if (delay > 0) setTimeout(() => emit(response), delay);
  else emit(response);
}

const usage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  ...options.usage,
};

function assistantMessage(text, stopReason = 'stop') {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    usage,
    stopReason,
    timestamp: 1,
  };
}

function userMessage(text) {
  return { role: 'user', content: text, timestamp: 1 };
}

function partialTurn(prompt) {
  return [
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_start', message: userMessage(prompt) },
    { type: 'message_end', message: userMessage(prompt) },
    {
      type: 'message_start',
      message: { role: 'assistant', content: [], usage, stopReason: 'pending', timestamp: 1 },
    },
    {
      type: 'message_update',
      usage,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'working' },
    },
  ];
}

function toolTurn(prompt) {
  const toolCall = { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'README.md' } };
  const toolMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'working' }, toolCall],
    usage,
    stopReason: 'toolUse',
    timestamp: 1,
  };
  const result = { content: [{ type: 'text', text: 'file contents' }], details: {} };
  return [
    ...partialTurn(prompt),
    { type: 'message_end', message: toolMessage },
    { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'read', args: toolCall.arguments },
    {
      type: 'tool_execution_update',
      toolCallId: 'call_1',
      toolName: 'read',
      args: toolCall.arguments,
      partialResult: { content: [{ type: 'text', text: 'file' }], details: {} },
    },
    { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'read', result, isError: false },
    { type: 'turn_end', message: toolMessage, toolResults: [] },
  ];
}

function finalTurn() {
  const message = assistantMessage(options.finalText, options.stopReason);
  if (options.errorMessage !== undefined) message.errorMessage = options.errorMessage.repeat(options.errorMessageRepeat ?? 1);
  return [
    { type: 'turn_start' },
    { type: 'message_start', message: { ...message, content: [], stopReason: 'pending' } },
    {
      type: 'message_update',
      usage,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: options.finalText },
    },
    { type: 'message_end', message },
    { type: 'turn_end', message, toolResults: [] },
  ];
}

function settle(aborted = false) {
  return [
    { type: 'agent_end', messages: [], willRetry: false },
    { type: 'agent_settled', aborted },
  ];
}

let running = false;
let aborted = false;
const pendingDialogs = new Map();

async function runPrompt(command) {
  const prompt = String(command.message ?? '');
  switch (scenario) {
    case 'exit-on-prompt':
      exitAfterFlush(options.exitCode ?? 2);
      return;
    case 'exit-mid-run':
      respond(command, { success: true, data: { disposition: 'started' } });
      await emitAll(partialTurn(prompt));
      exitAfterFlush(options.exitCode ?? 3, options.signal);
      return;
    case 'hang':
    case 'ignore-abort':
      respond(command, { success: true, data: { disposition: 'started' } });
      running = true;
      await emitAll(partialTurn(prompt));
      return;
    case 'hang-next-turn':
      respond(command, { success: true, data: { disposition: 'started' } });
      running = true;
      await emitAll([
        ...toolTurn(prompt),
        { type: 'turn_start' },
        { type: 'message_start', message: { role: 'assistant', content: [], usage, stopReason: 'pending', timestamp: 1 } },
      ]);
      return;
    case 'dialog': {
      respond(command, { success: true, data: { disposition: 'started' } });
      running = true;
      await emitAll(partialTurn(prompt));
      let n = 0;
      for (const method of options.dialogs) {
        n++;
        const id = `ui-${n}`;
        const answered = new Promise((resolve) => pendingDialogs.set(id, resolve));
        emit({ type: 'extension_ui_request', id, method, ...dialogFields(method), ...options.dialogFields?.[method] });
        const response = await answered;
        emit({ type: 'message_end', message: assistantMessage(JSON.stringify(response)) });
      }
      await emitAll([...finalTurn(), ...settle()]);
      running = false;
      return;
    }
    case 'fire-and-forget':
      respond(command, { success: true, data: { disposition: 'started' } });
      await emitAll([
        { type: 'extension_ui_request', id: 'ff-1', method: 'notify', message: 'hello', notifyType: 'info' },
        { type: 'extension_ui_request', id: 'ff-2', method: 'setStatus', statusKey: 'k', statusText: 'busy' },
        { type: 'extension_ui_request', id: 'ff-3', method: 'setWidget', widgetKey: 'w', widgetLines: ['x'] },
        { type: 'extension_ui_request', id: 'ff-4', method: 'setTitle', title: 'stub' },
        { type: 'extension_ui_request', id: 'ff-5', method: 'set_editor_text', text: 'prefill' },
        ...finalTurn(),
        ...settle(),
      ]);
      return;
    case 'garbage':
      respond(command, { success: true, data: { disposition: 'started' } });
      writeLine('this is not json');
      writeLine('[1,2,3]');
      writeLine('42');
      writeLine('{"noType":true}');
      writeLine('{"type":"response","id":"no-such-request","command":"prompt","success":true}');
      writeLine('{"type":"response","command":"parse","success":false,"error":"Failed to parse command"}');
      writeLine('');
      writeLine('{"type":');
      await emitAll([...finalTurn(), ...settle()]);
      return;
    default:
      respond(command, { success: true, data: { disposition: 'started' } });
      await emitAll([...toolTurn(prompt), ...finalTurn(), ...settle()]);
  }
}

function dialogFields(method) {
  switch (method) {
    case 'select':
      return { title: 'Pick one', options: ['Allow', 'Block'] };
    case 'confirm':
      return { title: 'Proceed?', message: 'Are you sure?' };
    case 'input':
      return { title: 'Name', placeholder: 'type here' };
    case 'editor':
      return { title: 'Edit', prefill: 'line 1\nline 2' };
    default:
      return { title: method };
  }
}

function handle(command) {
  record({ received: command });
  switch (command.type) {
    case 'prompt':
      void runPrompt(command);
      return;
    case 'steer':
      respond(command, { success: true });
      return;
    case 'abort':
      respond(command, { success: true });
      if (scenario === 'ignore-abort' || !running || aborted) return;
      aborted = true;
      running = false;
      if (scenario === 'hang-next-turn') {
        const message = assistantMessage('', 'aborted');
        void emitAll([{ type: 'message_end', message }, { type: 'turn_end', message, toolResults: [] }, ...settle(true)]);
      } else void emitAll(settle(true));
      return;
    case 'get_state':
      respond(command, { success: true, data: { isStreaming: running, sessionFile: options.sessionFile, model: options.model } });
      return;
    case 'stub_echo':
      respond(command, { success: true, data: command.payload });
      return;
    case 'extension_ui_response': {
      const resolve = pendingDialogs.get(command.id);
      pendingDialogs.delete(command.id);
      resolve?.(command);
      return;
    }
    default:
      respond(command, { success: false, error: `Unknown command: ${command.type}` });
  }
}

record({ argv: process.argv.slice(2) });

if (options.ignoreSigterm) {
  process.on('SIGTERM', () => process.stderr.write('stub: SIGTERM ignored\n'));
}

if (scenario === 'early-exit') {
  process.stderr.write(`${options.stderr}\n`);
  exitAfterFlush(options.exitCode ?? 1);
}

if (scenario === 'stderr-flood') {
  const marker = 'STDERR-END\n';
  process.stderr.write(`${'e'.repeat(Math.max(0, options.stderrBytes - marker.length))}${marker}`);
}

if (scenario !== 'early-exit') listen();

function listen() {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (line.trim() === '') continue;
      let command;
      try {
        command = JSON.parse(line);
      } catch {
        emit({ type: 'response', command: 'parse', success: false, error: 'Failed to parse command' });
        continue;
      }
      handle(command);
    }
  });
  process.stdin.on('end', () => {
    if (options.stderrOnStdinClose) process.stderr.write(options.stderrOnStdinClose);
    if (options.ignoreStdinClose) {
      setInterval(() => {}, 1 << 30);
      return;
    }
    exitAfterFlush(0);
  });
}
