#!/usr/bin/env node
// Scriptable stub of `pi --mode rpc` for the run.ts lifecycle tests.
//
// Options (STUB_OPTIONS, JSON object):
//   disposition       data.disposition of a successful prompt response (default "started")
//   afterPrompt       "settle" (default): one assistant turn, then agent_settled;
//                     "hang": a partial turn, then nothing until `abort` (answered with agent_settled)
//                     A "handled" prompt emits no events whatever this option says.
//   noResponse        command types that are never answered (e.g. ["steer"], ["get_state"])
//   sessionFile       reported by `get_state` as data.sessionFile
//   ignoreStdinClose  keep running after stdin closes (needs SIGTERM)
//   recordFile        append one JSONL line {argv} at start and {received} per stdin record
import { appendFileSync } from 'node:fs';

const options = {
  disposition: 'started',
  afterPrompt: 'settle',
  noResponse: [],
  ...JSON.parse(process.env.STUB_OPTIONS || '{}'),
};

function record(entry) {
  if (options.recordFile) appendFileSync(options.recordFile, `${JSON.stringify(entry)}\n`);
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function respond(command, fields) {
  if (options.noResponse.includes(command.type)) return;
  emit({ type: 'response', id: command.id, command: command.type, ...fields });
}

let running = false;

function runPrompt(command) {
  respond(command, { success: true, data: { disposition: options.disposition } });
  if (options.noResponse.includes('prompt') || options.disposition === 'handled') return;
  const user = { role: 'user', content: String(command.message ?? ''), timestamp: 1 };
  const answer = {
    role: 'assistant',
    content: [{ type: 'text', text: `answer: ${command.message ?? ''}` }],
    usage,
    stopReason: 'stop',
    timestamp: 1,
  };
  emit({ type: 'agent_start' });
  emit({ type: 'turn_start' });
  emit({ type: 'message_start', message: user });
  emit({ type: 'message_end', message: user });
  if (options.afterPrompt === 'hang') {
    running = true;
    return;
  }
  emit({ type: 'message_start', message: { ...answer, content: [], stopReason: 'pending' } });
  emit({ type: 'message_end', message: answer });
  emit({ type: 'turn_end', message: answer, toolResults: [] });
  emit({ type: 'agent_end', messages: [], willRetry: false });
  emit({ type: 'agent_settled', aborted: false });
}

function handle(command) {
  record({ received: command });
  switch (command.type) {
    case 'get_state':
      respond(command, { success: true, data: { sessionFile: options.sessionFile, isStreaming: running } });
      return;
    case 'prompt':
      runPrompt(command);
      return;
    case 'steer':
      respond(command, { success: true, data: { disposition: 'queued' } });
      return;
    case 'abort':
      respond(command, { success: true });
      if (running) {
        running = false;
        emit({ type: 'agent_end', messages: [], willRetry: false });
        emit({ type: 'agent_settled', aborted: true });
      }
      return;
    default:
      respond(command, { success: false, error: `Unknown command: ${command.type}` });
  }
}

record({ argv: process.argv.slice(2) });

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (line.trim() !== '') handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => {
  if (options.ignoreStdinClose) {
    setInterval(() => {}, 1 << 30);
    return;
  }
  process.stdout.write('', () => process.exit(0));
});
