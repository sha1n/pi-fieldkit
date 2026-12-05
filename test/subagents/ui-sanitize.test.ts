import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import type { AgentToolDetails } from '../../extensions/subagents/tools.ts';
import type { NotificationDetails } from '../../extensions/subagents/ui/render.ts';
import { importStub, plainPiTheme, plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { fakeKeybindings, fakeRegistry, NOW, runView } from './fixtures/run-views.ts';

registerPiStubs();
const { widgetLines } = await import('../../extensions/subagents/ui/widget.ts');
const { createAgentsPanel } = await import('../../extensions/subagents/ui/panel.ts');
const { renderAgentCallText, renderAgentResult, renderAgentResultText, renderNotificationMessage } = await import(
  '../../extensions/subagents/ui/render.ts'
);
const { visibleWidth } = await importStub<{
  visibleWidth: (text: string) => number;
}>('@earendil-works/pi-tui');

const OSC52 = '\x1b]52;c;SGVsbG8=\x07';
const CLEAR = '\x1b[2J';
const HOSTILE = `x${OSC52}y${CLEAR}\rz`;
// With the plain theme, no styling is added, so any control character came from a field.
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

function assertCleanRows(rows: readonly string[]): void {
  for (const row of rows) assert.doesNotMatch(row, CONTROL, `row has a control character: ${JSON.stringify(row)}`);
}

function drawNotification(content: string, details: NotificationDetails, expanded: boolean): readonly string[] {
  const message: Parameters<typeof renderNotificationMessage>[0] = {
    role: 'custom',
    customType: 'subagent-notification',
    content,
    display: true,
    details,
    timestamp: NOW,
  };
  const hints = { keyText: () => '', keyHint: (_keybinding: unknown, description: string) => description };
  const component = renderNotificationMessage(message, { expanded, outputPad: 0, ...hints }, plainPiTheme);
  assert.ok(component, 'the notification renders');
  return component.render(400);
}

const widget = (runs: RunView[]) => widgetLines(runs, { now: NOW, theme: plainTheme })!;

function panelLines(runs: RunView[]): readonly string[] {
  return createAgentsPanel({
    registry: fakeRegistry(runs),
    tui: { requestRender() {} },
    theme: plainTheme,
    keybindings: fakeKeybindings,
    now: () => NOW,
    done() {},
  }).render(200);
}

/** The visible column at which `marker` starts in `row`. */
const columnOf = (row: string, marker: string) => {
  const index = row.indexOf(marker);
  assert.ok(index >= 0, `${JSON.stringify(marker)} in ${JSON.stringify(row)}`);
  return visibleWidth(row.slice(0, index));
};

describe('widget sanitizes untrusted fields', () => {
  it('drops escape sequences and carriage returns from the description and type', () => {
    const rows = widget([runView({ description: HOSTILE, type: `t${OSC52}` })]);
    assert.equal(rows.length, 1);
    assertCleanRows(rows);
  });

  it('collapses newlines and whitespace runs in the description and type to one space', () => {
    const [row] = widget([runView({ description: '  first\n\n second\tthird  ', type: 'my\ntype' })]);
    assert.doesNotMatch(row!, /\n/);
    assert.ok(row!.includes('first second third'), JSON.stringify(row));
    assert.ok(row!.includes('my type'), JSON.stringify(row));
  });

  it('aligns columns by visible width when the description has wide characters', () => {
    const rows = widget([runView({ agentId: 'a1', description: '漢字漢字' }), runView({ agentId: 'a2', description: 'abcd' })]);
    assert.equal(columnOf(rows[0]!, '0 tools'), columnOf(rows[1]!, '0 tools'));
  });

  it('aligns columns by visible width when the description has zero-width characters', () => {
    const rows = widget([runView({ agentId: 'a1', description: 'ab\u200bcd' }), runView({ agentId: 'a2', description: 'abcd' })]);
    assert.equal(columnOf(rows[0]!, '0 tools'), columnOf(rows[1]!, '0 tools'));
  });

  it('aligns the description column by visible width when the type has wide characters', () => {
    const rows = widget([
      runView({ agentId: 'a1', type: '漢字', description: 'first' }),
      runView({ agentId: 'a2', type: 'abcd', description: 'second' }),
    ]);
    assert.equal(columnOf(rows[0]!, 'first'), columnOf(rows[1]!, 'second'));
  });
});

describe('panel sanitizes untrusted fields', () => {
  it('drops escape sequences and carriage returns from the description and type', () => {
    assertCleanRows(panelLines([runView({ description: HOSTILE, type: `t${CLEAR}` })]));
  });

  it('collapses newlines in the description and type so each run stays on one row', () => {
    const lines = panelLines([runView({ description: 'first\nsecond', type: 'my\r\ntype' })]);
    for (const line of lines) assert.doesNotMatch(line, /\n/);
    assert.ok(
      lines.some((line) => line.includes('first second') && line.includes('my type')),
      JSON.stringify(lines),
    );
  });

  it('aligns the description column by visible width when the type has wide characters', () => {
    const lines = panelLines([
      runView({ agentId: 'a1', type: '漢字', description: 'first' }),
      runView({ agentId: 'a2', type: 'abcd', description: 'second' }),
    ]);
    const first = lines.find((line) => line.includes('first'))!;
    const second = lines.find((line) => line.includes('second'))!;
    assert.equal(columnOf(first, 'first'), columnOf(second, 'second'));
  });
});

describe('tool row rendering sanitizes untrusted fields', () => {
  it('drops escape sequences from the call row description and type', () => {
    assertCleanRows([renderAgentCallText({ description: HOSTILE, subagent_type: `t\x1b]8;;http://e\x07L` }, plainTheme)]);
  });

  it('collapses newlines in the call row description and type to one space', () => {
    const text = renderAgentCallText({ description: ' a\n b ', subagent_type: 'my\ntype' }, plainTheme);
    assert.equal(text, 'Agent my type · a b');
  });

  const running = (activity: string[]): AgentToolDetails => ({
    agentId: 'a1',
    type: 'explore',
    description: 'Find auth code',
    status: 'running',
    background: false,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    model: undefined,
    sessionFile: undefined,
    startedAt: NOW - 1_000,
    endedAt: undefined,
    activity,
    toolCalls: 1,
  });
  const resultLines = (activity: string[]) =>
    renderAgentResultText(
      { details: running(activity), text: '', isPartial: true, expanded: false, viewerHint: 'hint', now: NOW },
      plainTheme,
    ).split('\n');

  it('drops escape sequences and carriage returns from activity lines', () => {
    assertCleanRows(resultLines([`$ ls ${OSC52}\rFAKE`, `q ${CLEAR}`]));
  });

  it('keeps each activity entry on one row', () => {
    const lines = resultLines(['$ echo a\nb']);
    assert.equal(lines.length, 3, JSON.stringify(lines));
    assert.ok(lines[0]!.includes('$ echo a b'), JSON.stringify(lines));
  });
});

describe('completion notification sanitizes untrusted fields', () => {
  const draw = (type: string, description: string): readonly string[] =>
    drawNotification(
      '<task-notification>\n<result>done</result>\n</task-notification>',
      { agentId: 'a1', type, description, status: 'completed', turns: 2, tokens: 1, cost: 0, sessionFile: '/s/a1.jsonl' },
      false,
    );

  it('drops escape sequences and carriage returns from the type and description', () => {
    assertCleanRows(draw(`t${OSC52}`, HOSTILE));
  });

  it('collapses newlines in the type to one space', () => {
    const lines = draw('my\ntype', 'a b');
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(lines[0]!.includes('my type'), JSON.stringify(lines));
  });
});

describe('rows are truncated by terminal cells', () => {
  it('keeps a panel row with a wide-character description within the width', () => {
    for (const line of createAgentsPanel({
      registry: fakeRegistry([runView({ description: '漢'.repeat(60) })]),
      tui: { requestRender() {} },
      theme: plainTheme,
      keybindings: fakeKeybindings,
      now: () => NOW,
      done() {},
    }).render(40)) {
      assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)} cells: ${JSON.stringify(line)}`);
    }
  });
});

describe('result bodies sanitize subagent output but keep line breaks', () => {
  const BODY = `first ${CLEAR}line\nsecond \x1b]8;;http://x\x07link\x1b]8;;\x07\r\nthird \x1b[31mred\x1b[0m${OSC52}`;
  const completed: AgentToolDetails = {
    agentId: 'a1',
    type: 'explore',
    description: 'Find auth code',
    status: 'completed',
    background: false,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    model: undefined,
    sessionFile: undefined,
    startedAt: NOW - 1_000,
    endedAt: NOW,
    activity: [],
    toolCalls: 0,
  };

  function assertBody(lines: readonly string[]): void {
    assertCleanRows(lines);
    const text = lines.join('\n');
    assert.match(text, /first .*line\nsecond .*link.*\nthird .*red/, JSON.stringify(lines));
  }

  for (const [name, details, expanded] of [
    ['expanded', completed, true],
    ['collapsed', completed, false],
    ['error without details', undefined, false],
    ['expanded error without details', undefined, true],
  ] as const) {
    it(`drops escape sequences from the ${name} result body`, () => {
      const input = { details, text: BODY, isPartial: false, expanded, viewerHint: 'hint', now: NOW };
      assertBody(renderAgentResult(input, plainTheme).render(400));
      assertBody(renderAgentResultText(input, plainTheme).split('\n'));
    });
  }

  const CODE = 'Fix:\n```\nif x:\n\treturn 1\x1b[31m\n```';
  for (const [name, details, expanded] of [
    ['expanded', completed, true],
    ['collapsed', completed, false],
    ['error without details', undefined, false],
  ] as const) {
    it(`keeps tabs in the ${name} result body`, () => {
      const input = { details, text: CODE, isPartial: false, expanded, viewerHint: 'hint', now: NOW };
      const lines = renderAgentResult(input, plainTheme).render(400);
      assert.ok(lines.includes('\treturn 1[31m'), JSON.stringify(lines));
    });
  }

  it('keeps tabs in the expanded notification result', () => {
    const lines = drawNotification(
      `<task-notification>\n<result>${CODE}</result>\n</task-notification>`,
      { agentId: 'a1', type: 'explore', description: 'd', status: 'completed', turns: 2, tokens: 1, cost: 0, sessionFile: '/s/a1.jsonl' },
      true,
    );
    assert.ok(lines.includes('\treturn 1[31m'), JSON.stringify(lines));
  });

  it('drops escape sequences from the expanded notification result', () => {
    const lines = drawNotification(
      `<task-notification>\n<result>${BODY}</result>\n</task-notification>`,
      { agentId: 'a1', type: 'explore', description: 'd', status: 'completed', turns: 2, tokens: 1, cost: 0, sessionFile: '/s/a1.jsonl' },
      true,
    );
    assertBody(lines);
  });
});
