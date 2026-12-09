import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainPiTheme, registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { DESCRIPTION_BYTES, TYPE_BYTES } = await import('../../extensions/subagents/output.ts');
const { renderNotificationMessage } = await import('../../extensions/subagents/ui/render.ts');

// The type and description of a restored notification come from the session file and may be far longer than the
// writer produces; the header sanitizes at most this multiple of the writer's cap of each field, in code units.
const PREFIX_FACTOR = 4;
const HUGE = 'a '.repeat(2 * 1024 * 1024);
const VALID = {
  agentId: '7f3a9c',
  type: 'explore',
  description: 'Find auth code',
  status: 'completed',
  turns: 2,
  tokens: 1,
  cost: 0,
  sessionFile: '/s/7f3a9c.jsonl',
};
const CONTENT = '<task-notification>\n<result>done</result>\n</task-notification>';

function draw(details: object, expanded: boolean): readonly string[] {
  const message = { role: 'custom', customType: 'subagent-notification', content: CONTENT, display: true, details, timestamp: 0 };
  const component = renderNotificationMessage(message as never, { expanded } as never, plainPiTheme);
  assert.ok(component, 'the notification renders');
  return component.render(400);
}

type Fn = (...args: unknown[]) => unknown;

/**
 * Code units read from strings longer than `limit` while `fn` runs: the whole length for each whole-string
 * operation or encoding, and one per character read with charCodeAt, codePointAt or at. Slicing is not counted, as
 * taking a bounded prefix reads only the prefix.
 */
function scannedBeyond(limit: number, fn: () => void): number {
  let scanned = 0;
  const restore: Array<() => void> = [];
  const patch = (target: object, key: string, count: (receiver: unknown, args: unknown[]) => number) => {
    const holder = target as Record<string, Fn>;
    const original = holder[key]!;
    holder[key] = function (this: unknown, ...args: unknown[]) {
      scanned += count(this, args);
      return original.apply(this, args);
    };
    restore.push(() => (holder[key] = original));
  };
  const long = (value: unknown): value is string => typeof value === 'string' && value.length > limit;
  const whole = (receiver: unknown) => (long(receiver) ? receiver.length : 0);
  const single = (receiver: unknown) => (long(receiver) ? 1 : 0);
  const argument = (_: unknown, args: unknown[]) => (long(args[0]) ? args[0].length : 0);
  for (const key of [
    'replace',
    'replaceAll',
    'split',
    'trim',
    'trimStart',
    'trimEnd',
    'indexOf',
    'lastIndexOf',
    'includes',
    'match',
    'matchAll',
    'search',
    'normalize',
    'toLowerCase',
    'toUpperCase',
    'padEnd',
    'repeat',
    'concat',
  ]) {
    patch(String.prototype, key, whole);
  }
  for (const key of ['charCodeAt', 'codePointAt', 'at']) patch(String.prototype, key, single);
  for (const key of ['exec', 'test']) patch(RegExp.prototype, key, argument);
  patch(Buffer, 'byteLength', argument);
  patch(Buffer, 'from', argument);
  patch(TextEncoder.prototype, 'encode', argument);
  patch(TextEncoder.prototype, 'encodeInto', argument);
  try {
    fn();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  return scanned;
}

describe('the notification header sanitizes a bounded prefix of each field', () => {
  for (const [field, cap] of [
    ['type', TYPE_BYTES],
    ['description', DESCRIPTION_BYTES],
  ] as const) {
    const limit = PREFIX_FACTOR * cap;
    for (const expanded of [false, true]) {
      const view = expanded ? 'expanded' : 'collapsed';

      it(`reads at most ${PREFIX_FACTOR}x the writer cap of a multi-megabyte ${field}, ${view}`, () => {
        const details = { ...VALID, [field]: HUGE };
        let lines: readonly string[] = [];
        const scanned = scannedBeyond(limit, () => (lines = draw(details, expanded)));
        assert.equal(scanned, 0, `${field}: read ${scanned} code units of strings longer than ${limit}`);
        assert.ok(lines.length > 0);
      });

      it(`draws a multi-megabyte ${field} as its prefix of ${PREFIX_FACTOR}x the writer cap, ${view}`, () => {
        const huge = draw({ ...VALID, [field]: HUGE }, expanded);
        const prefix = draw({ ...VALID, [field]: HUGE.slice(0, limit) }, expanded);
        assert.deepEqual(huge, prefix);
        assert.ok(huge[0]!.length <= 2048, `header of ${huge[0]!.length} code units`);
      });
    }
  }
});
