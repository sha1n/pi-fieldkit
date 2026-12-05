import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { layoutFooter, type FooterInput, type Span } from '../extensions/footer/layout.ts';

const BRANCH = 'ENG-4781-api-server-admission-list-deploy';

function input(overrides: Partial<FooterInput> = {}): FooterInput {
  return {
    folder: 'alpine/eng-4781-pr-5788',
    branch: BRANCH,
    session: 'my-session',
    where: ['● PR #5788'],
    usage: [],
    others: [],
    contextTokens: 40_000,
    contextPercent: 4,
    contextWindow: 1_000_000,
    stats: '↑12k ↓3k',
    cost: '(sub)',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    thinking: 'medium',
    ...overrides,
  };
}

const text = (line: Span[]) => line.map((s) => s.text).join('');
const lines = (i: FooterInput, width: number) => layoutFooter(i, width).map(text);
const width = (s: string) => [...s].length;
const padded = (left: string, right: string, w: number) => left + ' '.repeat(w - width(left) - width(right)) + right;

const LINE1_LEFT = `alpine/eng-4781-pr-5788  ⎇ ${BRANCH}`;
const LINE1_RIGHT = 'my-session  ● PR #5788';
const LINE2_LEFT = ' ◆ main  (anthropic) opus-5-5 • medium  ↑12k ↓3k  (sub)';
// The context reading is a chip: one cell of padding on each side.
const LINE2_RIGHT = ' 40k/1.0M ';

describe('layoutFooter on a wide terminal', () => {
  it('renders where on line 1 and usage on line 2, right parts flush right', () => {
    assert.deepEqual(lines(input(), 140), [padded(LINE1_LEFT, LINE1_RIGHT, 140), padded(LINE2_LEFT, LINE2_RIGHT, 140)]);
  });

  it('omits the provider when none is given', () => {
    assert.equal(lines(input({ provider: undefined }), 140)[1], padded(' ◆ main  opus-5-5 • medium  ↑12k ↓3k  (sub)', LINE2_RIGHT, 140));
  });

  it('omits the branch marker outside a git repository', () => {
    assert.equal(lines(input({ branch: undefined }), 140)[0], padded('alpine/eng-4781-pr-5788', LINE1_RIGHT, 140));
  });

  it('omits the session name when the session has none', () => {
    assert.equal(lines(input({ session: undefined }), 140)[0], padded(LINE1_LEFT, '● PR #5788', 140));
  });

  it('places usage statuses after the cost', () => {
    assert.ok(lines(input({ usage: ['⚡ fast'] }), 140)[1].startsWith(`${LINE2_LEFT}  ⚡ fast`));
  });

  it('places other statuses before the session name on line 1', () => {
    assert.deepEqual(lines(input({ others: ['orca: 2 agents'] }), 140), [
      padded(LINE1_LEFT, `orca: 2 agents  ${LINE1_RIGHT}`, 140),
      padded(LINE2_LEFT, LINE2_RIGHT, 140),
    ]);
  });
});

describe('layoutFooter line 1 on a narrow terminal', () => {
  const full = width(LINE1_LEFT) + 2 + width(LINE1_RIGHT);

  it('moves other statuses to line 3 when they do not fit on line 1', () => {
    const out = lines(input({ others: ['orca: 2 agents'] }), full);
    assert.equal(out.length, 3);
    assert.equal(out[0], padded(LINE1_LEFT, LINE1_RIGHT, full));
    assert.equal(out[2], 'orca: 2 agents');
  });

  it('drops the session name first', () => {
    assert.equal(lines(input(), full - 1)[0], padded(LINE1_LEFT, '● PR #5788', full - 1));
  });

  it('then shortens the branch in the middle, keeping its start and end', () => {
    const w = width(LINE1_LEFT) + 2 + width('● PR #5788') - 10;
    const line1 = lines(input(), w)[0];
    assert.equal(width(line1), w);
    const branch = line1.split('  ')[1].slice(2);
    assert.ok(branch.startsWith('ENG-4781'), branch);
    assert.ok(branch.endsWith('deploy'), branch);
    assert.ok(branch.includes('…'), branch);
  });

  it('collapses a branch prefix before shortening, so the ticket ID stays', () => {
    const prefixed = `shai_alpsec/${BRANCH}`;
    const w = width(LINE1_LEFT) + 2 + width('● PR #5788') - 10;
    const line1 = lines(input({ branch: prefixed }), w)[0];
    assert.equal(width(line1), w);
    const branch = line1.split('  ')[1].slice(2);
    assert.ok(branch.startsWith('…/ENG-4781'), branch);
    assert.ok(branch.endsWith('deploy'), branch);
  });

  it('keeps a prefixed branch whole when it fits', () => {
    const prefixed = `shai_alpsec/${BRANCH}`;
    assert.ok(lines(input({ branch: prefixed }), 160)[0].includes(`⎇ ${prefixed}  `));
  });

  it('then reduces the folder to its last part, giving the branch the room back', () => {
    const w = width('alpine/eng-4781-pr-5788  ⎇ ') + 15 + width('  ● PR #5788');
    assert.ok(!lines(input(), w)[0].startsWith('alpine/'));
    const line1 = lines(input(), w)[0];
    assert.ok(line1.startsWith('…/eng-4781-pr-5788  ⎇ ENG-'), line1);
    assert.ok(line1.endsWith('  ● PR #5788'), line1);
    assert.equal(width(line1), w);
  });

  it('keeps the where statuses at the right edge at every width', () => {
    for (const w of [200, 140, 100, 80, 60, 40, 30, 20, 12]) {
      const line1 = lines(input({ others: ['orca: 2 agents'] }), w)[0];
      assert.ok(line1.endsWith('● PR #5788'), `${w}: ${line1}`);
      assert.equal(width(line1), w, `${w}: ${line1}`);
    }
  });

  it('cuts the left side with an ellipsis once every shrink step is spent', () => {
    const line1 = lines(input(), 30)[0];
    assert.equal(line1, '…/eng-4781-pr-578…  ● PR #5788');
  });

  it('orders several where statuses as given, after the session name', () => {
    assert.equal(lines(input({ where: ['a', 'b'] }), 140)[0], padded(LINE1_LEFT, 'my-session  a  b', 140));
  });
});

describe('layoutFooter measuring', () => {
  it('uses the given measure for pre-styled statuses', () => {
    const styled = '\x1b[32m● PR #5788\x1b[39m';
    const measure = (s: string) => width(s.replace(/\x1b\[[0-9;]*m/g, ''));
    const line1 = layoutFooter(input({ where: [styled] }), 140, measure)[0];
    assert.equal(measure(text(line1)), 140);
    assert.deepEqual(
      line1.filter((s) => s.role === 'raw').map((s) => s.text),
      [styled],
    );
  });
});

describe('layoutFooter sanitizing', () => {
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  const plainSpans = (l: Span[][]) => l.flat().filter((s) => s.role !== 'raw');

  it('strips control characters from plain-text fields', () => {
    const dirty = input({
      folder: 'alpine\x1b]0;x\x07/repo',
      branch: 'feat/\x9b31mevil',
      session: 'sess\x1b[2Jion\x7f',
      provider: 'anth\x85ropic',
      model: 'claude-\x9dopus',
      thinking: 'hi\x00gh',
    });
    for (const w of [200, 60, 30]) {
      for (const s of plainSpans(layoutFooter(dirty, w))) assert.doesNotMatch(s.text, CONTROL, `width ${w}: ${JSON.stringify(s.text)}`);
    }
    const all = layoutFooter(dirty, 200).map(text).join('\n');
    assert.match(all, /feat\/31mevil/);
    assert.match(all, /sess\[2Jion/);
    assert.match(all, /\(anthropic\)/);
  });

  it('leaves pre-styled statuses raw', () => {
    const styled = '\x1b[32mok\x1b[39m';
    const out = layoutFooter(input({ where: [styled], usage: [styled], others: [styled] }), 300).flat();
    assert.equal(out.filter((s) => s.role === 'raw' && s.text === styled).length, 3);
  });
});
