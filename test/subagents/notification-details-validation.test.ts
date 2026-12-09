import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainPiTheme, registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { renderNotificationMessage } = await import('../../extensions/subagents/ui/render.ts');

// The details of a restored `subagent-notification` entry are read back from the session file and are untrusted.
const DETAILS_FALLBACK = 'Subagent notification (details unavailable)';
const VALID = {
  agentId: '7f3a9c',
  type: 'explore',
  description: 'Find auth code',
  status: 'failed',
  turns: 14,
  tokens: 81_000,
  cost: 0.21,
  sessionFile: '/s/7f3a9c.jsonl',
};
const CONTENT = '<task-notification>\n<result>done</result>\n</task-notification>';

const OSC52 = '\x1b]52;c;SGVsbG8=\x07';
const CSI_CLEAR = '\x1b[2J';
const C1_CSI_CLEAR = '\x9b2J';
const C1_OSC = '\x9d0;title\x9c';
const HOSTILE = `x${OSC52}y${CSI_CLEAR}z${C1_CSI_CLEAR}w${C1_OSC}\rv`;
// With the plain theme no styling is added, so any control character came from the message.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

function draw(details: unknown, expanded: boolean, content: unknown = CONTENT): readonly string[] {
  const message = { role: 'custom', customType: 'subagent-notification', content, display: true, details, timestamp: 0 };
  const component = renderNotificationMessage(message as never, { expanded } as never, plainPiTheme);
  assert.ok(component, 'the notification renders');
  return component.render(400);
}

function assertClean(lines: readonly string[]): void {
  for (const line of lines) assert.doesNotMatch(line, CONTROL, `line has a control character: ${label(line)}`);
}

/** A printable test-name label for a value, with every character outside printable ASCII escaped. */
function label(value: unknown): string {
  if (typeof value === 'object' && value !== null) return Array.isArray(value) ? 'array' : 'object';
  const text = typeof value === 'string' ? JSON.stringify(value) : String(value);
  return text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const MALFORMED_DETAILS: Array<[string, unknown]> = [
  ['absent details', undefined],
  ['null details', null],
  ['string details', 'completed'],
  ['number details', 42],
  ['array details', [VALID]],
  ['empty details', {}],
  ...(
    [
      ['status', 'bogus'],
      ['status', `failed${CSI_CLEAR}`],
      ['status', HOSTILE],
      ['status', C1_CSI_CLEAR],
      ['status', 3],
      ['status', undefined],
      ['turns', -1],
      ['turns', 1.5],
      ['turns', Number.NaN],
      ['turns', Number.POSITIVE_INFINITY],
      ['turns', 2 ** 53],
      ['turns', '3'],
      ['turns', `3${OSC52}`],
      ['turns', undefined],
      ['tokens', -1],
      ['tokens', Number.NaN],
      ['tokens', Number.POSITIVE_INFINITY],
      ['tokens', '1'],
      ['tokens', undefined],
      ['cost', -0.01],
      ['cost', Number.NaN],
      ['cost', Number.POSITIVE_INFINITY],
      ['cost', '0'],
      ['cost', undefined],
      ['type', 3],
      ['type', { toString: () => HOSTILE }],
      ['type', undefined],
      ['description', 3],
      ['description', [HOSTILE]],
      ['description', undefined],
      ['agentId', 3],
      ['agentId', undefined],
    ] as Array<[keyof typeof VALID, unknown]>
  ).map(([key, value]): [string, unknown] => [`${key} ${label(value)}`, { ...VALID, [key]: value }]),
];

describe('restored notification details are validated before they are drawn', () => {
  for (const [name, details] of MALFORMED_DETAILS) {
    it(`draws the details fallback for ${name}`, () => {
      for (const expanded of [false, true]) {
        const lines = draw(details, expanded);
        assert.deepEqual(lines, [DETAILS_FALLBACK], expanded ? 'expanded' : 'collapsed');
      }
    });
  }

  it('draws valid details of each finished status', () => {
    for (const status of ['completed', 'failed', 'stopped', 'interrupted']) {
      const [head] = draw({ ...VALID, status }, false);
      assert.ok(head!.includes('explore · Find auth code · 14 turns'), `${status}: ${head}`);
      assert.notEqual(head, DETAILS_FALLBACK, status);
    }
  });

  it('draws zero turns, tokens and cost', () => {
    assert.deepEqual(draw({ ...VALID, status: 'completed', turns: 0, tokens: 0, cost: 0 }, true), [
      '✓ explore · Find auth code · 0 turns',
      'done',
      '0 turns, 0 tokens, $0.00',
    ]);
  });
});

describe('restored notifications pass no terminal controls through', () => {
  const hostileContent = `<task-notification>\n<result>a${HOSTILE}\nb${C1_OSC}c</result>\n</task-notification>`;

  it('drops controls from the type, description and result, collapsed and expanded', () => {
    for (const expanded of [false, true]) {
      assertClean(draw({ ...VALID, type: `t${C1_CSI_CLEAR}${OSC52}`, description: HOSTILE }, expanded, hostileContent));
    }
  });

  it('drops controls from every malformed message, collapsed and expanded', () => {
    for (const [, details] of MALFORMED_DETAILS) {
      for (const expanded of [false, true]) assertClean(draw(details, expanded, hostileContent));
    }
  });

  it('bounds the collapsed line for a huge type and description', () => {
    const huge = 'w '.repeat(512 * 1024);
    const lines = draw({ ...VALID, type: huge, description: huge }, false);
    assert.equal(lines.length, 1);
    assert.ok(lines[0]!.length <= 2048, `collapsed line of ${lines[0]!.length} code units`);
  });
});
