import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { importStub, plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer, viewerHeader } = await import('../../extensions/subagents/ui/viewer.ts');

const OSC52 = '\x1b]52;c;SGVsbG8=\x07';
const CLEAR = '\x1b[2J';
// With the plain theme, no styling is added, so any control character came from a field.
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

function assertCleanRows(rows: readonly string[]): void {
  for (const row of rows) assert.doesNotMatch(row, CONTROL, `row has a control character: ${JSON.stringify(row)}`);
}

const header = (run: RunView) => viewerHeader(run, { now: NOW, width: 400, theme: plainTheme });

function rendered(run: RunView): readonly string[] {
  const registry = fakeRegistry([run]);
  return createTranscriptViewer({
    registry: { ...registry, get: (id: string) => registry.list().find((r) => r.agentId === id) },
    agentId: run.agentId,
    tui: { requestRender() {}, terminal: { rows: 30 } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: '/work/project',
    openedFromPanel: false,
    now: () => NOW,
    session: {
      parseSessionEntries: () => [],
      buildSessionContext: () => ({ messages: [], thinkingLevel: 'off', model: null }),
    },
    done() {},
  } as Parameters<typeof createTranscriptViewer>[0]).render(400);
}

describe('viewer header sanitizes untrusted fields', () => {
  it('drops escape sequences and carriage returns from the type, description, and model', () => {
    assertCleanRows([header(runView({ type: `t${CLEAR}`, description: `d${OSC52}\rx`, model: `m${OSC52}` }))]);
  });

  it('collapses newlines in the type, description, and model to one space', () => {
    const line = header(runView({ type: 'my\ntype', description: ' a\n\n b ', model: 'm\r\n1' }));
    assert.doesNotMatch(line, /\n/);
    assert.ok(line.includes('my type · a b · running · m 1'), JSON.stringify(line));
  });
});

describe('viewer status lines sanitize untrusted fields', () => {
  function withStatus(
    errors: { extensionPath: string; event: string; error: string }[],
    errorMessage: string | undefined,
    overrides: Parameters<typeof runView>[0] = {},
  ): RunView {
    const run = runView(overrides);
    Object.assign(run.transcript, {
      extensionErrors: errors,
      status: errorMessage === undefined ? undefined : { kind: 'retrying', attempt: 1, maxAttempts: 3, errorMessage },
    });
    return run;
  }

  it('drops escape sequences from extension errors and the retry error message', () => {
    const lines = rendered(
      withStatus([{ extensionPath: `/x${CLEAR}`, event: 'tool_call', error: `boom${OSC52}\rfake` }], `rate${CLEAR}limited`),
    );
    assert.ok(
      lines.some((line) => line.includes('Extension error')),
      JSON.stringify(lines),
    );
    assert.ok(
      lines.some((line) => line.includes('Retrying')),
      JSON.stringify(lines),
    );
    assertCleanRows(lines);
  });

  it('keeps an extension error and the retry message on one row each', () => {
    const lines = rendered(withStatus([{ extensionPath: '/x', event: 'tool_call', error: 'boom\nsecond' }], 'rate\nlimited'));
    assert.ok(
      lines.some((line) => line.includes('boom second')),
      JSON.stringify(lines),
    );
    assert.ok(
      lines.some((line) => line.includes('Retrying (1/3): rate limited')),
      JSON.stringify(lines),
    );
    for (const line of lines) assert.doesNotMatch(line, /\n/);
  });

  it('drops escape sequences and newlines from the end reason', () => {
    const lines = rendered(withStatus([], undefined, { state: 'failed', endedAt: NOW - 1_000, reason: `bad${OSC52}\nthing` }));
    assert.ok(
      lines.some((line) => line.includes('bad')),
      JSON.stringify(lines),
    );
    assertCleanRows(lines);
    assert.ok(
      lines.some((line) => /bad.* thing/.test(line)),
      JSON.stringify(lines),
    );
  });
});

describe('viewer load errors sanitize the session path', () => {
  it('keeps the load error notice on one row without control characters', async () => {
    const run = runView({ state: 'completed', endedAt: NOW - 1_000, sessionFile: `/nonexistent/x${OSC52}\ny${CLEAR}.jsonl` });
    Object.assign(run.transcript, { released: true });
    const registry = fakeRegistry([run]);
    let rendered!: () => void;
    const loadSettled = new Promise<void>((resolve) => (rendered = resolve));
    const component = createTranscriptViewer({
      registry: { ...registry, get: (id: string) => registry.list().find((r) => r.agentId === id) },
      agentId: run.agentId,
      tui: { requestRender: () => rendered(), terminal: { rows: 30 } },
      theme: plainTheme,
      keybindings: viewerKeybindings,
      cwd: '/work/project',
      openedFromPanel: false,
      now: () => NOW,
      session: { parseSessionEntries: () => [], buildSessionContext: () => ({ messages: [], thinkingLevel: 'off', model: null }) },
      done() {},
    } as Parameters<typeof createTranscriptViewer>[0]);
    component.render(400);
    await loadSettled;
    const lines = component.render(400);
    assert.ok(
      lines.some((line) => line.includes('Could not load the transcript')),
      JSON.stringify(lines),
    );
    assertCleanRows(lines);
  });
});

describe('viewer transcript text drops escape sequences but keeps line breaks', () => {
  const HOSTILE = `one ${CLEAR}a\ntwo \x1b]8;;http://x\x07link\x1b]8;;\x07\r\nthree \x1b[31mred${OSC52}`;
  const VISIBLE = /one .*a\n.*two .*link.*\n.*three .*red/;
  const CONTROL_EXCEPT_NEWLINE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

  function withMessages(messages: unknown[], streaming?: unknown): RunView {
    const run = runView();
    Object.assign(run.transcript, { messages, streaming });
    return run;
  }

  it('sanitizes user message text', () => {
    for (const content of [HOSTILE, [{ type: 'text', text: HOSTILE }]]) {
      const lines = rendered(withMessages([{ role: 'user', content }]));
      assertCleanRows(lines);
      assert.match(lines.join('\n'), VISIBLE, JSON.stringify(lines));
    }
  });

  it('sanitizes assistant text and thinking', async () => {
    const { viewerStubLog } = await importStub<{
      viewerStubLog: { assistants: { message: { content: { type: string; text?: string; thinking?: string }[] } }[] };
    }>('@earendil-works/pi-coding-agent');
    const message = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: HOSTILE },
        { type: 'text', text: HOSTILE },
      ],
    };
    const before = viewerStubLog.assistants.length;
    const lines = rendered(withMessages([message]));
    assertCleanRows(lines);
    assert.match(lines.join('\n'), VISIBLE, JSON.stringify(lines));
    const shown = viewerStubLog.assistants.slice(before).map((a) => a.message);
    assert.equal(shown.length, 1);
    const thinking = shown[0]!.content.find((block) => block.type === 'thinking')!.thinking!;
    assert.doesNotMatch(thinking, CONTROL_EXCEPT_NEWLINE, JSON.stringify(thinking));
    assert.match(thinking, /one .*a\ntwo .*link.*\nthree .*red/);
    assert.equal(message.content[1]!.text, HOSTILE, 'the transcript message is not mutated');
  });

  it('keeps tabs in user, assistant, thinking, and streaming text', async () => {
    const { viewerStubLog } = await importStub<{
      viewerStubLog: { assistants: { message: { content: { type: string; thinking?: string }[] } }[] };
    }>('@earendil-works/pi-coding-agent');
    const CODE = '```\n\tindented\x1b[2J\n```';
    const before = viewerStubLog.assistants.length;
    const lines = rendered(
      withMessages(
        [
          { role: 'user', content: CODE },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: CODE },
              { type: 'text', text: CODE },
            ],
          },
        ],
        { role: 'assistant', content: [{ type: 'text', text: `${CODE}\n\tstreamed` }] },
      ),
    );
    assert.ok(lines.includes('user: \tindented[2J'), JSON.stringify(lines));
    assert.equal(lines.filter((line) => line === 'assistant: \tindented[2J').length, 2, JSON.stringify(lines));
    assert.ok(lines.includes('assistant: \tstreamed'), JSON.stringify(lines));
    const thinking = viewerStubLog.assistants[before]!.message.content[0]!.thinking;
    assert.equal(thinking, '```\n\tindented[2J\n```');
  });

  it('reuses the cleaned streaming blocks while their content is unchanged', async () => {
    const { viewerStubLog } = await importStub<{
      viewerStubLog: { assistants: { message: { content: object[] } }[] };
    }>('@earendil-works/pi-coding-agent');
    const streaming = { role: 'assistant', content: [{ type: 'text', text: HOSTILE }] as object[] };
    const run = withMessages([], streaming);
    const before = viewerStubLog.assistants.length;
    const registry = fakeRegistry([run]);
    const component = createTranscriptViewer({
      registry: { ...registry, get: (id: string) => registry.list().find((r) => r.agentId === id) },
      agentId: run.agentId,
      tui: { requestRender() {}, terminal: { rows: 30 } },
      theme: plainTheme,
      keybindings: viewerKeybindings,
      cwd: '/work/project',
      openedFromPanel: false,
      now: () => NOW,
      session: { parseSessionEntries: () => [], buildSessionContext: () => ({ messages: [], thinkingLevel: 'off', model: null }) },
      done() {},
    } as Parameters<typeof createTranscriptViewer>[0]);
    const shownBlock = () => viewerStubLog.assistants[before]!.message.content[0];
    component.render(400);
    const first = shownBlock();
    component.render(400);
    assert.equal(shownBlock(), first, 'an unchanged block is not cleaned again');
    streaming.content[0] = { type: 'text', text: `${HOSTILE} more` };
    component.render(400);
    assert.notEqual(shownBlock(), first, 'a changed block is cleaned again');
    assert.match(JSON.stringify(shownBlock()), / more/);
  });

  it('sanitizes the streaming assistant message', () => {
    const lines = rendered(withMessages([], { role: 'assistant', content: [{ type: 'text', text: HOSTILE }] }));
    assertCleanRows(lines);
    assert.match(lines.join('\n'), VISIBLE, JSON.stringify(lines));
  });
});

describe('viewer tool calls drop escape sequences from arguments and results (issue #62)', () => {
  const ESC = `\x1b[2J\x1b]8;;http://x\x07link\x1b]8;;\x07${OSC52}\x9b31m\x9d0;title\x9c\x7f`;
  const CONTROL_EXCEPT_LINE_BREAK_AND_TAB = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

  interface PiViewTool {
    toolName: string;
    piView(): string[];
  }

  async function stubTools(): Promise<PiViewTool[]> {
    const { viewerStubLog } = await importStub<{ viewerStubLog: { tools: PiViewTool[] } }>('@earendil-works/pi-coding-agent');
    return viewerStubLog.tools;
  }

  function assertCleanView(tool: PiViewTool): string {
    const view = tool.piView();
    for (const row of view) assert.doesNotMatch(row, CONTROL_EXCEPT_LINE_BREAK_AND_TAB, `${tool.toolName} row: ${JSON.stringify(row)}`);
    return view.join('\n');
  }

  const calls = [
    { type: 'toolCall', id: 'c-bash', name: 'bash', arguments: { command: `echo hi${ESC}\n\tsecond`, timeout: 5 } },
    { type: 'toolCall', id: 'c-read', name: 'read', arguments: { path: `/tmp/a${ESC}.txt`, offset: 1 } },
    { type: 'toolCall', id: 'c-edit', name: 'edit', arguments: { path: 'f.ts', edits: [{ oldText: `old${ESC}`, newText: `new${ESC}` }] } },
    { type: 'toolCall', id: 'c-mcp', name: 'mcp__server__tool', arguments: { query: `q${ESC}`, nested: { list: [`n${ESC}`] } } },
  ];
  const result = (id: string, name: string, details?: unknown) => ({
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    content: [{ type: 'text', text: `out${ESC}\n\tline` }],
    details,
    isError: false,
  });
  const messages = [
    { role: 'assistant', content: calls, stopReason: 'toolUse' },
    result('c-bash', 'bash', { fullOutputPath: `/tmp/out${ESC}.log` }),
    result('c-read', 'read'),
    result('c-edit', 'edit', { diff: `-1 old${ESC}\n+1 new${ESC}` }),
    result('c-mcp', 'mcp__server__tool'),
  ];

  it('draws no control sequence from built-in and custom tool calls and their results', async () => {
    const tools = await stubTools();
    const before = tools.length;
    const snapshot = JSON.stringify(messages);
    const run = runView();
    Object.assign(run.transcript, { messages });
    rendered(run);
    const shown = tools.slice(before);
    assert.deepEqual(
      shown.map((t) => t.toolName),
      ['bash', 'read', 'edit', 'mcp__server__tool'],
    );
    const views = shown.map(assertCleanView);
    assert.match(views[0]!, /^\$ echo hi\[2J.*link.*\n\tsecond\n/, 'the bash command keeps its line break and tab');
    assert.match(views[0]!, /out.*\n\tline/, 'result text keeps its line break and tab');
    assert.match(views[2]!, /-1 old.*\n\+1 new/, 'the edit diff keeps its line break');
    assert.match(views[3]!, /"query"/, 'a custom tool falls back to JSON');
    assert.equal(JSON.stringify(messages), snapshot, 'the transcript is not mutated');
  });

  it('draws no control sequence from a running tool or a streaming tool call', async () => {
    const tools = await stubTools();
    const before = tools.length;
    const run = runView();
    const live = {
      toolCallId: 'c-live',
      toolName: 'bash',
      args: { command: `sleep${ESC}` },
      status: 'running',
      partialResult: { content: [{ type: 'text', text: `partial${ESC}` }], details: { fullOutputError: `e${ESC}` } },
    };
    Object.assign(run.transcript, {
      messages: [],
      tools: new Map([['c-live', live]]),
      streaming: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c-stream', name: 'write', arguments: { path: 'p', content: `body${ESC}` } }],
      },
    });
    rendered(run);
    const shown = tools.slice(before);
    assert.deepEqual(shown.map((t) => t.toolName).sort(), ['bash', 'write']);
    for (const tool of shown) assertCleanView(tool);
    assert.equal(live.args.command, `sleep${ESC}`, 'the tool state is not mutated');
  });

  it('draws no control sequence from tool-call argument keys', async () => {
    const tools = await stubTools();
    const before = tools.length;
    const key = 'k\x1b]0;x\x07\x1b[31m\x9b2J\x85\r\x7f\nz';
    const args = { [key]: 'v', nested: { [key]: ['w'] } };
    const message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c-key', name: 'mcp__server__tool', arguments: args }],
      stopReason: 'toolUse',
    };
    const run = runView();
    Object.assign(run.transcript, { messages: [message] });
    rendered(run);
    const shown = tools.slice(before);
    assert.equal(shown.length, 1);
    assertCleanView(shown[0]!);
    assert.deepEqual(Object.keys(args), [key, 'nested'], 'the transcript is not mutated');
  });

  it('keeps both values when sanitizing makes two tool-call argument keys equal', async () => {
    const tools = await stubTools();
    const before = tools.length;
    const args = { path: 'actual', 'path\u007f': 'decoy', nested: { path: 'inner-actual', '\u007fpath': 'inner-decoy' } };
    const message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c-dup', name: 'mcp__server__tool', arguments: args }],
      stopReason: 'toolUse',
    };
    const run = runView();
    Object.assign(run.transcript, { messages: [message] });
    rendered(run);
    const shown = tools.slice(before);
    assert.equal(shown.length, 1);
    const view = assertCleanView(shown[0]!);
    for (const value of ['actual', 'decoy', 'inner-actual', 'inner-decoy'])
      assert.match(view, new RegExp(`"${value}"`), `${value} survives: ${view}`);
    assert.match(view, /"path": "actual"/, 'the clean key keeps its exact name');
    assert.match(view, /"path": "inner-actual"/, 'the clean nested key keeps its exact name');
  });

  it('keeps both values when sanitizing makes two result detail keys equal', async () => {
    const tools = await stubTools();
    const before = tools.length;
    const call = { type: 'toolCall', id: 'c-dup-details', name: 'edit', arguments: { path: 'f.ts', edits: [] } };
    const details = { diff: 'actual-diff', 'diff\u007f': 'decoy-diff', 'di\u007fff': 'other-decoy' };
    const run = runView();
    Object.assign(run.transcript, {
      messages: [{ role: 'assistant', content: [call], stopReason: 'toolUse' }, result('c-dup-details', 'edit', details)],
    });
    rendered(run);
    const shown = tools.slice(before);
    assert.equal(shown.length, 1);
    const view = assertCleanView(shown[0]!);
    for (const value of ['actual-diff', 'decoy-diff', 'other-decoy']) assert.ok(view.includes(value), `${value} survives: ${view}`);
  });

  it('draws no control sequence from a tool name or an image mime type', async () => {
    const tools = await stubTools();
    const before = tools.length;
    const name = `made_up${ESC}\nname`;
    const message = { role: 'assistant', content: [{ type: 'toolCall', id: 'c-name', name, arguments: {} }], stopReason: 'toolUse' };
    const image = { type: 'image', data: 'AAAA', mimeType: `image/png${ESC}\nx` };
    const imageResult = { role: 'toolResult', toolCallId: 'c-name', toolName: name, content: [image], isError: false };
    const run = runView();
    Object.assign(run.transcript, { messages: [message, imageResult] });
    rendered(run);
    const shown = tools.slice(before);
    assert.equal(shown.length, 1);
    const view = assertCleanView(shown[0]!);
    assert.match(view, /^made_up\[2J.*link.* name\n/, 'the name is drawn on one row');
    assert.match(view, /\[Image: image\/png.* x\]/, 'the mime type is drawn on one row');
    assert.equal(message.content[0]!.name, name, 'the transcript is not mutated');
    assert.equal(image.mimeType, `image/png${ESC}\nx`, 'the image block is not mutated');
  });
});
