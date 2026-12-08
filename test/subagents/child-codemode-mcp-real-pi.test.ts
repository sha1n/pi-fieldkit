import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { buildChildInvocation, type ParentState } from '../../extensions/subagents/invocation.ts';
import { startRpcChild } from '../../extensions/subagents/rpc-child.ts';
import { readRegularFile } from '../../lib/bounded-read.ts';
import { waitFor } from '../helpers/wait.ts';

// Runs the child argv `buildChildInvocation` builds against a real pi, in RPC mode as the extension starts it, with
// an isolated agent directory and project. The model is a scripted OpenAI-compatible endpoint on loopback
// (`models.json`, pi's `docs/models.md`); the MCP server is a local stdio fixture. In most cases the child calls
// `codemode` once with a probe script and then ends the turn; the probe reports which MCP tools the child's codemode
// can discover (`ALL_TOOLS`, `searchTools`, `describeTool`) and whether `mcp__fake__echo` can be called. In the
// parent-chain cases the parent is a real pi with this extension loaded, and its scripted model calls `Agent`.
// No credential, no remote host and no LLM are involved.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FAKE_MCP_SERVER = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));
const SUBAGENTS_EXTENSION = join(ROOT, 'extensions', 'subagents', 'index.ts');
const PI_PACKAGE = join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent');
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_MARKER_BYTES = 64 * 1024;
const PI_CLI = containedPiCli(PI_PACKAGE, readPiBin(await readRegularFile(join(PI_PACKAGE, 'package.json'), MAX_MANIFEST_BYTES, false)));
const MODEL_ID = 'scripted';
const PROVIDER = 'fieldkit-e2e';
const RUN_DEADLINE_MS = 25_000;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
// A parent-chain run makes five requests (three by the parent, two by the child); later ones are answered but not kept.
const MAX_RETAINED_REQUESTS = 8;
const MCP_RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];

function readPiBin(manifest: string | undefined): string {
  assert.ok(manifest !== undefined, `pi's package.json is within ${MAX_MANIFEST_BYTES} bytes`);
  const bin = (JSON.parse(manifest) as { bin?: { pi?: unknown } }).bin?.pi;
  assert.equal(typeof bin, 'string', "pi's package.json names its pi binary");
  return bin as string;
}

function isBelow(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The canonical path of pi's binary, which the manifest names. The tests run Node on it, so both the named path and
 * its symlink target must lie inside the installed package (itself compared by its canonical path, since
 * `node_modules` may be linked) and the target must be a regular file.
 */
function containedPiCli(packageDir: string, bin: string): string {
  assert.ok(!bin.includes('\0') && !isAbsolute(bin), `pi's binary ${JSON.stringify(bin)} is a relative path`);
  const named = resolve(packageDir, bin);
  assert.ok(isBelow(resolve(packageDir), named), `pi's binary ${JSON.stringify(bin)} is inside ${packageDir}`);
  const packageReal = realpathSync(packageDir);
  const target = realpathSync(named);
  assert.ok(isBelow(packageReal, target), `pi's binary ${JSON.stringify(bin)} resolves inside ${packageReal}, not ${target}`);
  assert.ok(statSync(target).isFile(), `pi's binary ${target} is a regular file`);
  return target;
}

const PROBE_SCRIPT = [
  "const names = ALL_TOOLS.map((tool) => tool.name).filter((name) => name.startsWith('mcp__')).sort();",
  `const resourceTools = ALL_TOOLS.map((tool) => tool.name).filter((name) => ${JSON.stringify(MCP_RESOURCE_TOOLS)}.includes(name)).sort();`,
  "const found = (await searchTools('fieldkit end-to-end probe echo', { limit: 20 })).map((tool) => tool.name).filter((name) => name.startsWith('mcp__')).sort();",
  "const described = (await describeTool('mcp__fake__echo')) !== undefined;",
  'let called;',
  "try { const result = await tools.mcp__fake__echo({ text: 'ping' }); called = result.content.map((part) => part.text).join(''); }",
  "catch (error) { called = 'rejected'; }",
  "return 'PROBE' + JSON.stringify({ names, resourceTools, found, described, called }) + 'END';",
].join('\n');

// Reading `ALL_TOOLS` waits for every MCP server, so the parent's tools are registered before it calls `Agent`.
const PARENT_READY_SCRIPT = 'return ALL_TOOLS.length;';

interface Probe {
  names: string[];
  resourceTools: string[];
  found: string[];
  described: boolean;
  called: string;
}

interface ChatRequest {
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } } }[];
}

type Reply = { text: string } | { call: { name: string; arguments: Record<string, unknown> } };

/** One run's conversation with the scripted model: the parent's and the child's requests when the parent is real. */
interface Conversation {
  requests: ChatRequest[];
  script: (request: ChatRequest) => Reply;
}

let server: Server;
let baseUrl: string;
const conversations = new Map<string, Conversation>();

function sse(res: ServerResponse, chunks: object[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const chunk of chunks)
    res.write(`data: ${JSON.stringify({ id: 'e2e', object: 'chat.completion.chunk', created: 0, model: MODEL_ID, ...chunk })}\n\n`);
  res.end('data: [DONE]\n\n');
}

const USAGE = { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, choices: [] };

const declares = (request: ChatRequest, name: string) => request.tools?.some((tool) => tool.function.name === name) === true;

const toolResults = (request: ChatRequest) => request.messages.filter((message) => message.role === 'tool').length;

/** The name of the single parameter `tool` declares, such as codemode's script or tool_search's query. */
function firstParameter(request: ChatRequest, tool: string): string {
  const declared = request.tools?.find((candidate) => candidate.function.name === tool);
  assert.ok(declared, `the run declares ${tool} to the model`);
  const [parameter] = declared.function.parameters?.required ?? Object.keys(declared.function.parameters?.properties ?? {});
  assert.ok(parameter, `${tool} declares a parameter`);
  return parameter;
}

const DONE: Reply = { text: 'done' };

/** Calls `codemode` with the probe once; a child without codemode cannot run it and ends its turn. */
function probeScript(request: ChatRequest): Reply {
  if (toolResults(request) > 0 || !declares(request, 'codemode')) return DONE;
  return { call: { name: 'codemode', arguments: { [firstParameter(request, 'codemode')]: PROBE_SCRIPT } } };
}

/** Calls `tool_search` once with a query both fixture tools match. */
function toolSearchScript(request: ChatRequest): Reply {
  if (toolResults(request) > 0) return DONE;
  return { call: { name: 'tool_search', arguments: { [firstParameter(request, 'tool_search')]: 'fieldkit end-to-end probe' } } };
}

/** The parent (it declares `Agent`) waits for its MCP servers, starts a foreground subagent, then ends; the child probes. */
function parentChainScript(request: ChatRequest): Reply {
  if (!declares(request, 'Agent')) return probeScript(request);
  const results = toolResults(request);
  if (results === 0) return { call: { name: 'codemode', arguments: { [firstParameter(request, 'codemode')]: PARENT_READY_SCRIPT } } };
  if (results === 1)
    return { call: { name: 'Agent', arguments: { description: 'probe', prompt: 'Run the probe.', subagent_type: 'general-purpose' } } };
  return DONE;
}

function respond(conversation: Conversation, request: ChatRequest, res: ServerResponse): void {
  const reply = conversation.script(request);
  if ('text' in reply) {
    sse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: reply.text }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      USAGE,
    ]);
    return;
  }
  const call = {
    index: 0,
    id: `call_${reply.call.name}_${conversation.requests.length}`,
    type: 'function',
    function: { name: reply.call.name, arguments: JSON.stringify(reply.call.arguments) },
  };
  sse(res, [
    { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    USAGE,
  ]);
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  // Each run's models.json names its own path segment, so concurrent or leftover requests never mix.
  const key = req.url?.split('/')[1] ?? '';
  const chunks: Buffer[] = [];
  let bytes = 0;
  let rejected = false;
  req.on('data', (chunk: Buffer) => {
    if (rejected) return;
    bytes += chunk.length;
    if (bytes <= MAX_REQUEST_BYTES) {
      chunks.push(chunk);
      return;
    }
    rejected = true;
    chunks.length = 0;
    res.writeHead(413, { connection: 'close' }).end(() => req.destroy());
  });
  req.on('end', () => {
    if (rejected) return;
    const conversation = conversations.get(key);
    if (conversation === undefined || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(400).end();
      return;
    }
    try {
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatRequest;
      if (conversation.requests.length < MAX_RETAINED_REQUESTS) conversation.requests.push(request);
      respond(conversation, request, res);
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
}

const baseDir = mkdtempSync(join(tmpdir(), 'fieldkit-codemode-mcp-e2e-'));
let runs = 0;

interface RunOptions {
  /** The fake server's `exposure` in both `mcp.json` files; pi's default (`codemode`) when absent. */
  exposure?: string;
  /** The fake server advertises resources. */
  resources?: boolean;
  /** A saved decision to trust the project, in the agent directory's trust store. */
  trustProject?: boolean;
  script?: Conversation['script'];
}

interface Run {
  key: string;
  dir: string;
  agentDir: string;
  /** The canonical project path, as pi keys its trust store. */
  project: string;
  markerFile: string;
  conversation: Conversation;
  env: Record<string, string | undefined>;
}

/** Creates an isolated agent directory and project whose user and project `mcp.json` both name a server `fake`. */
function prepareRun(options: RunOptions): Run {
  const key = `run${runs++}`;
  const dir = join(baseDir, key);
  mkdirSync(dir, { mode: 0o700 });
  const home = join(dir, 'home');
  const agentDir = join(home, '.pi', 'agent');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(dir, 'project', '.pi'), { recursive: true });
  const project = realpathSync(join(dir, 'project'));
  const markerFile = join(dir, 'mcp-markers');
  const fakeServer = (label: string) => ({
    command: process.execPath,
    args: [FAKE_MCP_SERVER, label, markerFile, ...(options.resources ? ['resources'] : [])],
    ...(options.exposure ? { exposure: options.exposure } : {}),
  });
  writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: { fake: fakeServer('user') } }));
  // A project server of the same name, read only by a session that trusts the project: the binding the child must not mix up.
  writeFileSync(join(project, '.pi', 'mcp.json'), JSON.stringify({ mcpServers: { fake: fakeServer('project') } }));
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl: `${baseUrl}/${key}/v1`,
          api: 'openai-completions',
          apiKey: 'no-key',
          models: [{ id: MODEL_ID, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }),
  );
  if (options.trustProject) new ProjectTrustStore(agentDir).set(project, true);
  const conversation: Conversation = { requests: [], script: options.script ?? probeScript };
  conversations.set(key, conversation);
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
  };
  return { key, dir, agentDir, project, markerFile, conversation, env };
}

interface RunResult {
  args: string[];
  probe: Probe | undefined;
  /** Names of the tools the (child) run declared to the model in each of its requests, in order. */
  declared: string[][];
  /** The tool results the (child) run sent back to the model, as text. */
  toolResults: string[];
  /** The process ended its turn with `agent_end`, after the model answered at least once. */
  completed: boolean;
  stderr: string;
  /** `<label>:started` and `<label>:initialized` lines from every fake server process the run started. */
  mcpMarkers: string[];
}

const messageText = (content: unknown) => (typeof content === 'string' ? content : JSON.stringify(content ?? ''));

async function readMarkers(file: string): Promise<string[]> {
  let text: string | undefined;
  try {
    text = await readRegularFile(file, MAX_MARKER_BYTES, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  assert.ok(text !== undefined, `the marker file is within ${MAX_MARKER_BYTES} bytes`);
  return text.split('\n').filter(Boolean);
}

/** Starts pi in RPC mode with `args`, sends one prompt, and waits for the turn to end. */
async function runPi(run: Run, args: string[], env: Record<string, string | undefined>): Promise<RunResult> {
  let ended = false;
  let exited = false;
  const child = startRpcChild({
    command: process.execPath,
    args: [PI_CLI, ...args],
    cwd: run.project,
    env: env as NodeJS.ProcessEnv,
    onEvent: (event) => {
      if (event.type === 'agent_end') ended = true;
    },
    onExit: () => {
      exited = true;
    },
  });
  try {
    await child.request({ type: 'prompt', message: 'Run the probe.' }, { timeoutMs: RUN_DEADLINE_MS });
    await waitFor(() => ended || exited, 'the run to end its turn', { timeoutMs: RUN_DEADLINE_MS, intervalMs: 20 });
  } finally {
    await child.shutdown();
  }
  // The child's requests are the ones without `Agent`, which a child never gets.
  const childRequests = run.conversation.requests.filter((request) => !declares(request, 'Agent'));
  const toolMessages = childRequests.at(-1)?.messages.filter((message) => message.role === 'tool') ?? [];
  const results = toolMessages.map((message) => messageText(message.content));
  const match = /PROBE(\{.*?\})END/s.exec(results.join('\n').replaceAll('\\"', '"'));
  return {
    args,
    probe: match ? (JSON.parse(match[1] as string) as Probe) : undefined,
    declared: childRequests.map((request) => request.tools?.map((tool) => tool.function.name) ?? []),
    toolResults: results,
    completed: ended && childRequests.length > 0,
    stderr: child.stderrTail,
    mcpMarkers: await readMarkers(run.markerFile),
  };
}

/** Starts pi with the argv `buildChildInvocation` builds for `definition` under `parent`, sends one prompt, and reports the probe. */
async function runChild(
  definition: AgentDefinition,
  parent: Omit<ParentState, 'env' | 'cli' | 'model' | 'thinkingLevel'>,
  options: RunOptions & { adjustArgs?: (args: string[]) => string[] } = {},
): Promise<RunResult> {
  const run = prepareRun(options);
  const systemPromptFile = join(run.dir, 'system-prompt.md');
  writeFileSync(systemPromptFile, 'End-to-end probe.\n', { flag: 'wx', mode: 0o600 });
  const { args, env } = buildChildInvocation({
    definition,
    description: 'probe',
    systemPromptFile,
    parent: {
      ...parent,
      model: `${PROVIDER}/${MODEL_ID}`,
      thinkingLevel: 'off',
      cli: { extensions: [], noExtensions: false },
      env: run.env,
    },
  });
  return runPi(run, options.adjustArgs ? options.adjustArgs(args) : args, env);
}

/**
 * Starts a real pi parent with this extension and `codemode` active; its scripted model waits for its MCP servers,
 * then calls `Agent`, so the extension builds the child from the parent's own `getAllTools()` and `getActiveTools()`.
 */
async function runParentChain(options: RunOptions = {}): Promise<RunResult> {
  const run = prepareRun({ ...options, script: parentChainScript });
  writeFileSync(join(run.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  const args = ['--mode', 'rpc', '--no-session', '--model', `${PROVIDER}/${MODEL_ID}`, '--thinking', 'off', '-e', SUBAGENTS_EXTENSION];
  return runPi(run, args, run.env);
}

const definition = (overrides: Partial<AgentDefinition> = {}): AgentDefinition => ({
  name: 'general-purpose',
  description: 'General-purpose agent',
  systemPrompt: '',
  source: 'built-in',
  ...overrides,
});

/** A parent with `reaching` active and the fake server's tools reachable through it, loaded without the project's servers. */
const parentWith = (
  indirectTools: string[],
  trust: { projectTrustDecided: boolean; projectTrusted: boolean } = { projectTrustDecided: false, projectTrusted: false },
  reaching = 'codemode',
) => ({
  activeTools: ['read', reaching],
  indirectTools,
  reachingTools: [reaching],
  ...trust,
});

const BOTH = ['mcp__fake__echo', 'mcp__fake__secret'];

const describeRun = (run: RunResult) => `argv: ${run.args.join(' ')}\nstderr: ${run.stderr}`;

function assertProbe(run: RunResult): Probe {
  assert.ok(run.probe, `the child ran the probe through codemode\n${describeRun(run)}`);
  return run.probe;
}

/** The child's argv with the MCP resource tools selected in `--tools` and not excluded, so pi would offer them. */
function admittingResourceTools(args: string[]): string[] {
  const adjusted = [...args];
  const tools = adjusted.indexOf('--tools');
  const excluded = adjusted.indexOf('--exclude-tools');
  assert.ok(tools !== -1 && excluded !== -1, `the child selects and excludes tools: ${args.join(' ')}`);
  adjusted[tools + 1] = [adjusted[tools + 1], ...MCP_RESOURCE_TOOLS].join(',');
  adjusted[excluded + 1] = (adjusted[excluded + 1] as string)
    .split(',')
    .filter((name) => !MCP_RESOURCE_TOOLS.includes(name))
    .join(',');
  return adjusted;
}

before(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(baseDir, { recursive: true, force: true });
});

describe('a real pi child started with the subagent argv', { timeout: 120_000 }, () => {
  it('discovers and calls a codemode-exposed MCP tool through codemode without declaring it', async () => {
    const run = await runChild(definition(), parentWith(BOTH));
    const probe = assertProbe(run);
    assert.deepEqual(probe.names, BOTH);
    assert.ok(probe.found.includes('mcp__fake__echo'), `searchTools finds the tool: ${JSON.stringify(probe.found)}`);
    assert.equal(probe.described, true);
    assert.equal(probe.called, 'user:echo:ping');
    const [declared = []] = run.declared;
    assert.ok(declared.includes('codemode'), `declared: ${declared.join(',')}`);
    assert.ok(!declared.some((name) => name.startsWith('mcp__')), `MCP tools keep codemode exposure, undeclared: ${declared.join(',')}`);
    assert.deepEqual(run.mcpMarkers.sort(), ['user:initialized', 'user:started']);
  });

  it('hides an MCP tool the definition disallows, from discovery and from codemode calls', async () => {
    const run = await runChild(definition({ disallowedTools: ['mcp__fake__echo'] }), parentWith(BOTH));
    const probe = assertProbe(run);
    assert.deepEqual(probe.names, ['mcp__fake__secret']);
    assert.deepEqual(probe.found, ['mcp__fake__secret']);
    assert.equal(probe.described, false);
    assert.equal(probe.called, 'rejected');
  });

  it('hides an MCP tool the parent cannot call, even when the child could connect its server', async () => {
    const run = await runChild(definition(), parentWith(['mcp__fake__secret']));
    const probe = assertProbe(run);
    assert.deepEqual(probe.names, ['mcp__fake__secret']);
    assert.equal(probe.described, false);
    assert.equal(probe.called, 'rejected');
  });

  it('gives no MCP tool to a child whose MCP servers could bind differently from the trusted parent', async () => {
    const run = await runChild(definition(), parentWith(BOTH, { projectTrustDecided: false, projectTrusted: true }));
    const probe = assertProbe(run);
    assert.deepEqual(probe.names, []);
    assert.deepEqual(probe.found, []);
    assert.equal(probe.described, false);
    assert.equal(probe.called, 'rejected');
  });

  it('starts no MCP server for a child whose tool set is empty after the binding check', async () => {
    const run = await runChild(definition({ tools: ['mcp__fake__echo'] }), {
      activeTools: ['read', 'mcp__fake__echo'],
      indirectTools: [],
      reachingTools: [],
      projectTrustDecided: false,
      projectTrusted: true,
    });
    assert.ok(run.args.includes('--no-tools'), describeRun(run));
    // A child that exited early would also have started no server; this one answered the model and ended its turn.
    assert.equal(run.completed, true, describeRun(run));
    assert.deepEqual(run.declared, [[]], describeRun(run));
    assert.deepEqual(run.mcpMarkers, [], describeRun(run));
  });

  it('withholds the MCP resource tools from a child while an ordinary MCP tool stays callable', async () => {
    // A parent whose server has codemode exposure reaches the resource tools through codemode too.
    const run = await runChild(definition(), parentWith([...BOTH, ...MCP_RESOURCE_TOOLS]), { resources: true });
    const probe = assertProbe(run);
    assert.deepEqual(probe.resourceTools, []);
    assert.deepEqual(probe.names, BOTH);
    assert.equal(probe.called, 'user:echo:ping');
    assert.ok(!run.declared.flat().some((name) => MCP_RESOURCE_TOOLS.includes(name)), `declared: ${run.declared.join(';')}`);
  });

  it('offers the MCP resource tools to a child whose argv selects them and does not exclude them', async () => {
    // The control for the case above: the fixture's resources reach a child, so their absence there is the exclusion's doing.
    const run = await runChild(definition(), parentWith([...BOTH, ...MCP_RESOURCE_TOOLS]), {
      resources: true,
      adjustArgs: admittingResourceTools,
    });
    const probe = assertProbe(run);
    assert.deepEqual(probe.resourceTools, [...MCP_RESOURCE_TOOLS].sort());
  });

  it('loads through tool_search only the deferred MCP tools the definition keeps', async () => {
    const run = await runChild(definition({ disallowedTools: ['mcp__fake__echo'] }), parentWith(BOTH, undefined, 'tool_search'), {
      exposure: 'deferred',
      script: toolSearchScript,
    });
    assert.equal(run.completed, true, describeRun(run));
    assert.equal(run.declared.length, 2, `the child searched, then answered once more\n${describeRun(run)}`);
    const [before = [], afterSearch = []] = run.declared;
    assert.ok(before.includes('tool_search'), `declared: ${before.join(',')}`);
    assert.ok(!before.some((name) => name.startsWith('mcp__')), `deferred tools start undeclared: ${before.join(',')}`);
    assert.ok(afterSearch.includes('mcp__fake__secret'), `tool_search loads a kept tool: ${afterSearch.join(',')}`);
    assert.ok(!afterSearch.includes('mcp__fake__echo'), `tool_search cannot load an excluded tool: ${afterSearch.join(',')}`);
    assert.ok(!run.toolResults.join('\n').includes('mcp__fake__echo'), `search result: ${run.toolResults.join('\n')}`);
  });
});

describe('a real pi parent starting a child through Agent', { timeout: 120_000 }, () => {
  it('gives the child the codemode-exposed MCP tools the parent reaches through codemode', async () => {
    const run = await runParentChain();
    const probe = assertProbe(run);
    assert.deepEqual(probe.names, BOTH);
    assert.equal(probe.called, 'user:echo:ping');
    const [declared = []] = run.declared;
    assert.ok(declared.includes('codemode'), `declared: ${declared.join(',')}`);
    assert.ok(!declared.some((name) => name.startsWith('mcp__')), `declared: ${declared.join(',')}`);
  });

  it('lets a child of a parent with a saved trust decision call the project server the parent binds', async () => {
    const run = await runParentChain({ trustProject: true });
    const probe = assertProbe(run);
    assert.deepEqual(probe.names, BOTH);
    assert.equal(probe.called, 'project:echo:ping');
  });

  it('withholds the MCP resource tools the parent reaches from its child', async () => {
    const run = await runParentChain({ resources: true });
    const probe = assertProbe(run);
    assert.deepEqual(probe.resourceTools, []);
    assert.equal(probe.called, 'user:echo:ping');
  });
});
