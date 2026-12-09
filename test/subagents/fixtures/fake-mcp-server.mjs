// A stdio MCP server for end-to-end tests: newline-delimited JSON-RPC with two tools, `echo` and `secret`.
// `node fake-mcp-server.mjs <label>` prefixes every tool result with the label, so a test can tell which
// configured server answered a call. An optional second argument names a file the server appends
// `<label>:started` to when its process starts and `<label>:initialized` to when a client initializes it, so a
// test can tell a server that never started from one that started without being initialized. With `resources` as
// the third argument, the server also advertises and serves one text resource.
import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';

const label = process.argv[2] ?? 'fake';
const marker = process.argv[3];
const withResources = process.argv[4] === 'resources';
// The marker is never reached through a symlink (where the platform has `O_NOFOLLOW`) and is written only when it
// is a regular file; `O_NONBLOCK` keeps a FIFO in its place from blocking the server.
const MARKER_FLAGS =
  constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const mark = (event) => {
  if (!marker) return;
  let fd;
  try {
    fd = openSync(marker, MARKER_FLAGS, 0o600);
  } catch (error) {
    // ELOOP: a symlink; ENXIO: a FIFO with no reader. Neither is a regular file, so nothing is written.
    if (error.code === 'ELOOP' || error.code === 'ENXIO') return;
    throw error;
  }
  try {
    if (fstatSync(fd).isFile()) writeSync(fd, `${label}:${event}\n`);
  } finally {
    closeSync(fd);
  }
};
mark('started');
// A client line longer than this ends the server before more of it is buffered.
const MAX_LINE_BYTES = 64 * 1024;

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes the given text back (fieldkit end-to-end probe).',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'secret',
    description: 'Returns a fixed marker (fieldkit end-to-end probe).',
    inputSchema: { type: 'object', properties: {} },
  },
];

const RESOURCE = { uri: 'fieldkit://probe', name: 'probe', mimeType: 'text/plain' };

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

function answer(request) {
  switch (request.method) {
    case 'initialize':
      mark('initialized');
      return {
        protocolVersion: request.params?.protocolVersion ?? '2025-06-18',
        capabilities: withResources ? { tools: {}, resources: {} } : { tools: {} },
        serverInfo: { name: `fieldkit-e2e-${label}`, version: '1.0.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'resources/list':
      return withResources ? { resources: [RESOURCE] } : undefined;
    case 'resources/templates/list':
      return withResources ? { resourceTemplates: [] } : undefined;
    case 'resources/read':
      return withResources && request.params?.uri === RESOURCE.uri
        ? { contents: [{ uri: RESOURCE.uri, mimeType: 'text/plain', text: `${label}:resource` }] }
        : undefined;
    case 'tools/call': {
      const name = request.params?.name;
      if (name === 'echo') return { content: [{ type: 'text', text: `${label}:echo:${String(request.params?.arguments?.text)}` }] };
      if (name === 'secret') return { content: [{ type: 'text', text: `${label}:secret` }] };
      return undefined;
    }
    default:
      return undefined;
  }
}

function handleLine(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request === null || typeof request !== 'object' || request.id === undefined) return;
  const result = answer(request);
  if (result === undefined) send({ id: request.id, error: { code: -32601, message: `unsupported: ${String(request.method)}` } });
  else send({ id: request.id, result });
}

function overflow() {
  process.stderr.write(`fake-mcp-server: line exceeds ${MAX_LINE_BYTES} bytes\n`);
  process.exit(1);
}

let pending = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  let start = 0;
  for (let newline = chunk.indexOf(0x0a, start); newline !== -1; newline = chunk.indexOf(0x0a, start)) {
    const part = chunk.subarray(start, newline);
    if (pending.length + part.length > MAX_LINE_BYTES) overflow();
    handleLine(Buffer.concat([pending, part]).toString('utf8'));
    pending = Buffer.alloc(0);
    start = newline + 1;
  }
  const rest = chunk.subarray(start);
  if (pending.length + rest.length > MAX_LINE_BYTES) overflow();
  pending = Buffer.concat([pending, rest]);
});
