#!/usr/bin/env node
// Stub of `pi --mode rpc` that reports a session file and runs assistant turns
// until told to stop, for registry tests of capacity, persistence, and caps.
//
// Options (STUB_OPTIONS, JSON object):
//   sessionFile       reported by `get_state` as data.sessionFile
//   turns             turns before agent_settled; omitted: never settles until `abort`
//   turnDelayMs       delay between turns (default 20)
//   finalText         text of every assistant message (default "answer: <prompt>")
//   finalTextBytes    when set, the text is this many "x" characters on one line
//   ignoreStdinClose  keeps running after stdin closes (needs SIGTERM)
//
// `abort` ends the current prompt with agent_settled {aborted: true}.

import { sleep } from '../../helpers/wait.ts';

const options = JSON.parse(process.env.STUB_OPTIONS || '{}');
const turnDelayMs = options.turnDelayMs ?? 20;

let aborted = false;
let running = false;

const emit = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (command, fields) => emit({ type: 'response', id: command.id, command: command.type, ...fields });
const usage = {
  input: 7,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function runPrompt(command) {
  respond(command, { success: true, data: { disposition: 'started' } });
  running = true;
  aborted = false;
  const text =
    options.finalTextBytes !== undefined ? 'x'.repeat(options.finalTextBytes) : (options.finalText ?? `answer: ${command.message ?? ''}`);
  emit({ type: 'agent_start' });
  for (let turn = 1; !aborted && (options.turns === undefined || turn <= options.turns); turn++) {
    const answer = { role: 'assistant', content: [{ type: 'text', text }], usage, stopReason: 'stop', timestamp: turn };
    emit({ type: 'turn_start' });
    emit({ type: 'message_start', message: { ...answer, content: [], stopReason: 'pending' } });
    emit({ type: 'message_end', message: answer });
    emit({ type: 'turn_end', message: answer, toolResults: [] });
    await sleep(turnDelayMs);
  }
  if (aborted) return;
  running = false;
  emit({ type: 'agent_end', messages: [], willRetry: false });
  emit({ type: 'agent_settled', aborted: false });
}

function handle(command) {
  switch (command.type) {
    case 'get_state':
      respond(command, { success: true, data: { sessionFile: options.sessionFile, isStreaming: running } });
      return;
    case 'prompt':
      void runPrompt(command);
      return;
    case 'steer':
      respond(command, { success: true });
      return;
    case 'abort':
      respond(command, { success: true });
      if (!running || aborted) return;
      aborted = true;
      running = false;
      emit({ type: 'agent_end', messages: [], willRetry: false });
      emit({ type: 'agent_settled', aborted: true });
      return;
    default:
      respond(command, { success: false, error: `Unknown command: ${command.type}` });
  }
}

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
