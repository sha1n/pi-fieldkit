import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { RunSummary } from '../../extensions/subagents/output.ts';
import type { Registry, RunView } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { SubagentTools } from '../../extensions/subagents/tools.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const tools = await import('../../extensions/subagents/tools.ts');
const { formatBackgroundStarted, formatNotification, formatRunResult } = await import('../../extensions/subagents/output.ts');

/** Agent, SendMessage and TaskStop guidance fields with no agent definitions, before issue #27. */
const BASELINE_GUIDANCE_BYTES = 1958;

const RESULT_BYTES = 16 * 1024;
const RESULT_LINES = 500;

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const lines = (s: string) => s.split('\n').length;

function create(definitions: AgentDefinition[], registry: Partial<Registry> = {}): SubagentTools {
  return tools.createSubagentTools({
    registry: registry as Registry,
    definitions: () => definitions,
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
}

const definition = (name: string, description: string): AgentDefinition => ({
  name,
  description,
  systemPrompt: '',
  source: 'user',
});

type Tool = SubagentTools[keyof SubagentTools];

// Not every member of TypeBox's property union declares `description`, so each property is narrowed on its own.
const descriptionOf = (schema: object): string =>
  'description' in schema && typeof schema.description === 'string' ? schema.description : '';

function guidanceFields(tool: Tool): string[] {
  const properties = tool.parameters.properties;
  return [tool.description, tool.promptSnippet ?? '', ...(tool.promptGuidelines ?? []), ...Object.values(properties).map(descriptionOf)];
}

function allGuidance(t: SubagentTools): string[] {
  return [t.agent, t.sendMessage, t.taskStop].flatMap(guidanceFields);
}

function count(texts: string[], pattern: RegExp): number {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return texts.reduce((n, text) => n + (text.match(global)?.length ?? 0), 0);
}

/** The prompt guidelines that advertise the given agents. */
function catalogOf(t: SubagentTools, names: string[]): string {
  return (t.agent.promptGuidelines ?? []).filter((g) => names.some((name) => g.includes(name))).join('\n');
}

function entryDescription(catalog: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*- ${escaped}: (.*)$`, 'm').exec(catalog)?.[1];
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((block) => block.text ?? '').join('');
}

type Execute = (
  id: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: unknown,
  ctx?: unknown,
) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>;

const exec = (tool: Tool) => tool.execute as unknown as Execute;

describe('tool guidance is stated once (issue #27)', () => {
  const t = create([]);
  const texts = allGuidance(t);

  for (const [piece, pattern] of [
    ['delegation (own context)', /own context/i],
    ['prompt isolation (sees nothing)', /sees nothing/i],
    ['parallel calls', /parallel/i],
    ['background notification', /notif(y|ies|ication)/i],
    ['do not poll', /\bpoll/i],
  ] as const) {
    it(`states ${piece} exactly once`, () => {
      assert.equal(count(texts, pattern), 1, texts.filter((s) => pattern.test(s)).join('\n---\n'));
    });
  }

  it(`totals fewer bytes than the ${BASELINE_GUIDANCE_BYTES}-byte baseline`, () => {
    const total = texts.reduce((n, s) => n + bytes(s), 0);
    assert.ok(total < BASELINE_GUIDANCE_BYTES, `${total} bytes`);
  });

  it('keeps tool names, parameter names and schema types', () => {
    const shape = (tool: Tool) => {
      const schema = tool.parameters;
      return {
        name: tool.name,
        properties: Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, v.type])),
        required: [...(schema.required ?? [])].sort(),
      };
    };
    assert.deepEqual([t.agent, t.sendMessage, t.taskStop].map(shape), [
      {
        name: 'Agent',
        properties: { description: 'string', prompt: 'string', subagent_type: 'string', run_in_background: 'boolean', model: 'string' },
        required: ['description', 'prompt'],
      },
      { name: 'SendMessage', properties: { to: 'string', message: 'string', run_in_background: 'boolean' }, required: ['message', 'to'] },
      { name: 'TaskStop', properties: { task_id: 'string' }, required: ['task_id'] },
    ]);
  });
});

describe('agent catalog budget (issue #27)', () => {
  it('exports the caps: 200 bytes per description, 4 KiB per catalog', () => {
    assert.equal(tools.CATALOG_DESCRIPTION_BYTES, 200);
    assert.equal(tools.CATALOG_BYTES, 4 * 1024);
  });

  it('shows a description within the cap in full', () => {
    const t = create([definition('short', 'Reviews diffs.')]);
    assert.equal(entryDescription(catalogOf(t, ['short']), 'short'), 'Reviews diffs.');
  });

  it('cuts a long description to 200 bytes on a code-point boundary, with an ellipsis', () => {
    const long = `x${'😀'.repeat(100)}`;
    const t = create([definition('emoji', long)]);
    const shown = entryDescription(catalogOf(t, ['emoji']), 'emoji');
    assert.ok(shown !== undefined, 'entry for emoji');
    assert.ok(bytes(shown) <= 200, `${bytes(shown)} bytes`);
    assert.ok(shown.includes('…'), shown);
    assert.ok(shown.isWellFormed(), 'split a surrogate pair');
    assert.ok(!shown.includes('\uFFFD'), 'split a code point');
    const kept = shown.replace(/\s*\[?…\]?$/, '');
    assert.ok(kept.length > 1 && long.startsWith(kept), shown);
  });

  it('caps the catalog at 4 KiB and names the agents past the cap, pointing to the full descriptions', () => {
    const names = Array.from({ length: 40 }, (_, i) => `agent-${String(i).padStart(2, '0')}`);
    const t = create(names.map((name) => definition(name, 'd'.repeat(190))));
    const catalog = catalogOf(t, names);
    assert.ok(bytes(catalog) <= 4 * 1024, `${bytes(catalog)} bytes`);
    for (const name of names) assert.ok(catalog.includes(name), `${name} not named`);
    assert.ok(entryDescription(catalog, names[0]) !== undefined, 'the first agent keeps its description');
    assert.match(catalog, /full descriptions/i);
  });

  it('counts the agents whose names do not fit', () => {
    const names = Array.from({ length: 400 }, (_, i) => `a-rather-long-agent-name-for-padding-${String(i).padStart(3, '0')}`);
    const t = create(names.map((name) => definition(name, 'Does things.')));
    const catalog = catalogOf(t, names);
    assert.ok(bytes(catalog) <= 4 * 1024, `${bytes(catalog)} bytes`);
    const omitted = names.filter((name) => !catalog.includes(name)).length;
    assert.ok(omitted > 0, 'every name fit');
    assert.ok(new RegExp(`\\b${omitted}\\b`).test(catalog), `omitted count ${omitted} not stated`);
    assert.match(catalog, /full descriptions/i);
  });

  it('lists the full descriptions in the unknown subagent_type error', async () => {
    const definitions = [definition('alpha', `A${'a'.repeat(400)}`), definition('beta', `B${'😀'.repeat(150)}`)];
    const result = await exec(create(definitions).agent)('call', { description: 'd', prompt: 'p', subagent_type: 'nope' });
    assert.equal(result.isError, true);
    const text = textOf(result);
    for (const d of definitions) assert.ok(text.includes(d.description), `missing full description of ${d.name}`);
  });
});

describe('result budget (issue #27)', () => {
  const SESSION = '/home/u/.pi/agent/sessions/x/subagents/run.jsonl';
  const summary: RunSummary = {
    agentId: 'abc123',
    type: 'explore',
    description: 'task',
    status: 'completed',
    turns: 1,
    tokens: 10,
    cost: 0,
    finalText: '',
    sessionFile: SESSION,
  };
  const bigBytes = 'y'.repeat(60 * 1024);
  const bigLines = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n');

  const assertWithin = (text: string) => {
    assert.ok(bytes(text) <= RESULT_BYTES, `${bytes(text)} bytes`);
    assert.ok(lines(text) <= RESULT_LINES, `${lines(text)} lines`);
  };
  const assertTruncationNotice = (text: string) => {
    assert.match(text, /truncated/i);
    assert.ok(text.includes(SESSION), 'no transcript path');
    assert.doesNotMatch(text, /50 KB|2,000 lines/);
  };

  for (const [what, finalText] of [
    ['bytes', bigBytes],
    ['lines', bigLines],
  ] as const) {
    it(`bounds a foreground completion to 16 KiB / 500 lines (${what})`, () => {
      const { text } = formatRunResult({ ...summary, finalText });
      assertWithin(text);
      assertTruncationNotice(text);
    });

    it(`bounds a TaskStop result to 16 KiB / 500 lines (${what})`, () => {
      const { text } = formatRunResult(
        { ...summary, status: 'stopped', reason: 'Stopped.', finalText },
        { headline: 'Agent abc123 is stopped.' },
      );
      assertWithin(text);
      assertTruncationNotice(text);
    });

    it(`bounds a background completion to 16 KiB / 500 lines (${what})`, () => {
      const text = formatNotification({ ...summary, finalText });
      assertWithin(text);
      assertTruncationNotice(text);
    });
  }
});

describe('unknown agent id errors (issue #27)', () => {
  const views = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ agentId: `run-${String(i).padStart(2, '0')}`, startedAt: 1000 + i }) as RunView);
  const registry = (known: RunView[]): Partial<Registry> => ({ get: () => undefined, list: () => known });

  for (const toolName of ['sendMessage', 'taskStop'] as const) {
    const params = toolName === 'sendMessage' ? { to: 'missing', message: 'm' } : { task_id: 'missing' };

    it(`${toolName}: lists at most 10 known ids, most recent first, with the total`, async () => {
      const t = create([], registry(views(25)));
      const result = await exec(t[toolName])('call', params);
      assert.equal(result.isError, true);
      const text = textOf(result);
      const listed = text.match(/run-\d\d/g) ?? [];
      assert.deepEqual(
        listed,
        Array.from({ length: 10 }, (_, i) => `run-${24 - i}`),
      );
      assert.match(text, /\b25\b/);
    });

    it(`${toolName}: lists every id when there are few, most recent first`, async () => {
      const t = create([], registry(views(3)));
      const text = textOf(await exec(t[toolName])('call', params));
      assert.deepEqual(text.match(/run-\d\d/g), ['run-02', 'run-01', 'run-00']);
      assert.match(text, /\b3\b/);
    });
  }
});

describe('schema text leaves background guidance to the guideline', () => {
  it('no tool or parameter description says how a background result arrives', () => {
    const t = create([]);
    for (const tool of [t.agent, t.sendMessage, t.taskStop]) {
      const properties = tool.parameters.properties;
      const schemaText = [tool.description, ...Object.values(properties).map(descriptionOf)].join('\n');
      assert.doesNotMatch(schemaText, /arrives|when the agent finishes|notif/i, `${tool.name}: ${schemaText}`);
    }
  });
});

describe('large agent catalog keeps descriptions', () => {
  const builtIns = [
    definition('general-purpose', 'General-purpose agent for multi-step tasks.'),
    definition('explore', 'Read-only agent for searching code.'),
  ];
  const custom = Array.from({ length: 400 }, (_, i) =>
    definition(`a-rather-long-agent-name-for-padding-${String(i).padStart(3, '0')}`, 'Does things.'),
  );

  it('describes the built-in types first, even after many custom types', () => {
    const t = create([...custom, ...builtIns]);
    const catalog = catalogOf(t, ['general-purpose', 'explore', ...custom.map((d) => d.name)]);
    assert.ok(bytes(catalog) <= 4 * 1024, `${bytes(catalog)} bytes`);
    assert.equal(entryDescription(catalog, 'general-purpose'), 'General-purpose agent for multi-step tasks.');
    assert.equal(entryDescription(catalog, 'explore'), 'Read-only agent for searching code.');
  });

  it('keeps descriptions for a prefix of the custom types when their names do not all fit', () => {
    const t = create(custom);
    const catalog = catalogOf(
      t,
      custom.map((d) => d.name),
    );
    assert.ok(bytes(catalog) <= 4 * 1024, `${bytes(catalog)} bytes`);
    assert.equal(entryDescription(catalog, custom[0].name), 'Does things.');
    const omitted = custom.filter((d) => !catalog.includes(d.name)).length;
    assert.ok(omitted > 0 && new RegExp(`\\b${omitted}\\b`).test(catalog), catalog.slice(-300));
  });

  it('gives an explicit call that returns the full descriptions, and that call lists those that fit within the output cap', async () => {
    const t = create(custom);
    const catalog = catalogOf(
      t,
      custom.map((d) => d.name),
    );
    const example = /call Agent with subagent_type "([^"]+)"/.exec(catalog);
    assert.ok(example, catalog.slice(-300));
    const result = await exec(t.agent)('call', { description: 'd', prompt: 'p', subagent_type: example[1] });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.ok(bytes(text) <= RESULT_BYTES, `${bytes(text)} bytes`);
    assert.ok(text.split('\n').length <= RESULT_LINES, `${text.split('\n').length} lines`);
    const listed = custom.filter((d) => text.includes(`${d.name}: ${d.description}`)).length;
    assert.ok(listed > 0 && listed < custom.length, `listed ${listed}`);
    for (const d of custom.slice(0, listed)) assert.ok(text.includes(`${d.name}: ${d.description}`), `missing ${d.name}`);
    assert.match(text, new RegExp(`${custom.length - listed} more$`));
  });
});

describe('clipped failure diagnostics', () => {
  const SESSION = '/home/u/.pi/agent/sessions/x/subagents/run.jsonl';
  const failed: RunSummary = {
    agentId: 'abc123',
    type: 'explore',
    description: 'task',
    status: 'failed',
    turns: 1,
    tokens: 10,
    cost: 0,
    finalText: 'partial',
    sessionFile: SESSION,
  };
  const reason = `Error: CAUSE first line\n${'r'.repeat(200_000)}\nLAST reason context`;
  const stderrTail = `stderr START\n${'e'.repeat(200_000)}\nstderr END`;
  const unescapeHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

  const assertDiagnostics = (text: string) => {
    assert.ok(bytes(text) <= RESULT_BYTES, `${bytes(text)} bytes`);
    assert.ok(lines(text) <= RESULT_LINES, `${lines(text)} lines`);
    assert.ok(text.includes('Error: CAUSE first line'), 'lost the causal error');
    assert.ok(text.includes('LAST reason context'), 'lost the trailing reason context');
    assert.match(text, /reason omitted/, 'clipped reason not marked');
    assert.ok(text.includes('stderr END'), 'lost the end of stderr');
    assert.ok(!text.includes('stderr START'), 'kept the start of a clipped stderr');
    assert.match(text, /stderr \(tail, earlier output omitted\)/, 'clipped stderr not marked');
    assert.ok(text.includes('partial'), 'lost the last assistant text');
  };

  it('a foreground failure keeps the head and end of the reason and the end of stderr, each marked', () => {
    assertDiagnostics(formatRunResult({ ...failed, reason, stderrTail }).text);
  });

  it('a failure reason of many lines keeps its first and last lines, marked', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `reason line ${i}`).join('\n');
    const { text } = formatRunResult({ ...failed, reason: many });
    assert.ok(lines(text) <= RESULT_LINES, `${lines(text)} lines`);
    assert.ok(text.includes('reason line 0\n'), 'lost the first line');
    assert.ok(text.includes('reason line 4999'), 'lost the last line');
    assert.match(text, /reason omitted/);
  });

  it('a background failure carries the stderr tail', () => {
    const xml = formatNotification({ ...failed, reason: 'Child exited with code 1.', stderrTail: 'Error: no credentials' });
    assert.ok(xml.includes('Child exited with code 1.'));
    assert.ok(xml.includes('Error: no credentials'), xml);
  });

  it('a background failure clips its diagnostics like a foreground one', () => {
    assertDiagnostics(unescapeHtml(formatNotification({ ...failed, reason, stderrTail })));
    assert.ok(bytes(formatNotification({ ...failed, reason: reason.replace(/r/g, '&'), stderrTail })) <= RESULT_BYTES);
  });

  it('unclipped diagnostics carry no marker', () => {
    const { text } = formatRunResult({ ...failed, reason: 'boom', stderrTail: 'trace' });
    assert.doesNotMatch(text, /omitted/);
  });
});

describe('long agent type', () => {
  const SESSION = '/home/u/.pi/agent/sessions/x/subagents/run.jsonl';
  const type = `${'a-'.repeat(50_000)}z`;
  const run: RunSummary = {
    agentId: 'abc123',
    type,
    description: 'task',
    status: 'completed',
    turns: 1,
    tokens: 10,
    cost: 0,
    finalText: 'y'.repeat(60 * 1024),
    sessionFile: SESSION,
  };

  const assertBounded = (text: string) => {
    assert.ok(bytes(text) <= RESULT_BYTES, `${bytes(text)} bytes`);
    assert.ok(lines(text) <= RESULT_LINES, `${lines(text)} lines`);
    assert.ok(text.includes('abc123'), 'lost the agent id');
    assert.ok(text.includes(SESSION), 'lost the transcript path');
  };

  it('is a valid agent name', () => {
    assert.match(type, /^[a-z0-9-]+$/);
  });

  it('keeps a completed result within the budget', () => {
    assertBounded(formatRunResult(run).text);
  });

  it('keeps a failed result within the budget', () => {
    assertBounded(formatRunResult({ ...run, status: 'failed', reason: 'boom', stderrTail: 'e'.repeat(20_000) }).text);
  });

  it('keeps a notification within the budget', () => {
    assertBounded(formatNotification(run));
  });

  it('keeps the background start message short', () => {
    const text = formatBackgroundStarted({ agentId: 'abc123', type });
    assert.ok(bytes(text) <= 1024, `${bytes(text)} bytes`);
    assert.ok(text.includes('abc123'));
  });
});

describe('near-cap agent catalog', () => {
  const builtIns = [
    definition('general-purpose', 'General-purpose agent for multi-step tasks.'),
    definition('explore', 'Read-only agent for searching code.'),
  ];

  it('describes the built-in types even when every bare name would just fit', () => {
    for (let n = 50; n <= 110; n++) {
      const custom = Array.from({ length: n }, (_, i) =>
        definition(`custom-agent-with-a-name-of-forty-${String(i).padStart(4, '0')}`, 'Does things.'),
      );
      const t = create([...builtIns, ...custom]);
      const catalog = catalogOf(t, ['general-purpose', 'explore', ...custom.map((d) => d.name)]);
      assert.ok(bytes(catalog) <= 4 * 1024, `${n}: ${bytes(catalog)} bytes`);
      assert.equal(entryDescription(catalog, 'general-purpose'), 'General-purpose agent for multi-step tasks.', `${n} custom types`);
      assert.equal(entryDescription(catalog, 'explore'), 'Read-only agent for searching code.', `${n} custom types`);
    }
  });
});

describe('long agent type in a live SendMessage reply', () => {
  it('bounds the type in the steering acknowledgement', async () => {
    const type = `${'a-'.repeat(50_000)}z`;
    const view = {
      agentId: 'abc123',
      type,
      description: 'task',
      state: 'running',
      background: false,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      turns: 1,
      model: undefined,
      sessionFile: '/s.jsonl',
      startedAt: 1,
      endedAt: undefined,
      activity: [],
      transcript: { released: false, toolCallCount: 0 },
    } as unknown as RunView;
    const sent: string[] = [];
    const t = create([], {
      get: () => view,
      list: () => [view],
      sendMessage: async (_id: string, message: string) => void sent.push(message),
    });
    const result = await exec(t.sendMessage)('call', { to: 'abc123', message: 'steer' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.deepEqual(sent, ['steer']);
    const text = textOf(result);
    assert.ok(bytes(text) <= 1024, `${bytes(text)} bytes`);
    assert.ok(text.includes('abc123'), text);
  });
});

describe('long transcript path', () => {
  const longPath = `/tmp/${'a&&/'.repeat(750)}run-abc123.jsonl`;
  const failed: RunSummary = {
    agentId: 'abc123',
    type: 'explore',
    description: 'task',
    status: 'failed',
    turns: 1,
    tokens: 10,
    cost: 0,
    finalText: 'y'.repeat(60 * 1024),
    sessionFile: longPath,
    reason: 'r&'.repeat(5_000),
    stderrTail: 'e&'.repeat(5_000),
  };

  const assertBounded = (text: string) => {
    assert.ok(bytes(text) <= RESULT_BYTES, `${bytes(text)} bytes`);
    assert.ok(lines(text) <= RESULT_LINES, `${lines(text)} lines`);
    assert.ok(text.includes('abc123'), 'lost the agent id');
    assert.ok(text.includes('run-abc123.jsonl'), 'lost the transcript file name');
  };

  it('is about 3 KiB, and over 8 KiB once escaped', () => {
    assert.ok(bytes(longPath) >= 3000);
    assert.ok(bytes(longPath.replace(/&/g, '&amp;')) > 8 * 1024);
  });

  it('keeps a failed background notification within the budget', () => {
    assertBounded(formatNotification(failed));
  });

  it('keeps a completed background notification within the budget', () => {
    assertBounded(formatNotification({ ...failed, status: 'completed', reason: undefined, stderrTail: undefined }));
  });

  it('keeps a foreground failure within the budget', () => {
    assertBounded(formatRunResult(failed).text);
  });

  it('keeps a notification within the line budget when the path spans many lines', () => {
    const sessionFile = `/tmp/${'x\n/'.repeat(600)}run-abc123.jsonl`;
    assertBounded(formatNotification({ ...failed, sessionFile }));
  });

  it('keeps a short path in full', () => {
    const sessionFile = '/tmp/a&b/run-abc123.jsonl';
    const xml = formatNotification({ ...failed, sessionFile });
    assert.ok(xml.includes('<transcript>/tmp/a&amp;b/run-abc123.jsonl</transcript>'), xml.slice(-300));
  });
});
