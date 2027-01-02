import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitWorkerNotices } from '../extensions/worker-notice/notice.ts';
import { orcaNotice, orcaRepeatNotice, rexNotice } from './helpers/worker-notices.ts';

const REX = rexNotice();
const ORCA = orcaNotice();
const ORCA_REPEAT = orcaRepeatNotice();

const assertSplit = (text: string, notices: string[], draft: string) => assert.deepEqual(splitWorkerNotices(text), { notices, draft });
const assertDraftOnly = (text: string) => assertSplit(text, [], text);

const CHECKS = {
  'no option': 'orca orchestration check',
  'only --run': 'orca orchestration check --run run_1',
  'only --terminal': 'orca orchestration check --terminal term_2',
  'both options': 'orca orchestration check --run run_1 --terminal term_2',
  'another command name': 'orca-dev orchestration check --run run_1',
};
const ORCA_FORMS = { 'an Orca notice': orcaNotice, 'an Orca notice after an unacknowledged delivery': orcaRepeatNotice };

describe('splitWorkerNotices recognition', () => {
  for (const event of ['settled', 'blocked', 'error', 'gone', 'timeout']) {
    it(`recognizes a Rex notice of a ${event} worker`, () => {
      const notice = rexNotice({ event });
      assertSplit(`draft ${notice}`, [notice], 'draft ');
    });
  }

  it('recognizes a Rex notice whose title contains parentheses', () => {
    for (const title of ['Fix (all) tests', 'Fix the tests (again)', '(worker) pool', 'Name (worker of the day)']) {
      const notice = rexNotice({ title });
      assertSplit(`draft${notice}`, [notice], 'draft');
    }
  });

  it('recognizes a Rex notice whose title contains colons, brackets, backticks and non-ASCII text', () => {
    const notice = rexNotice({ title: 'fix(ui): [wip] `café` 😀' });
    assertSplit(`draft${notice}`, [notice], 'draft');
  });

  it('ends a Rex notice at the first worker suffix', () => {
    const notice = rexNotice({ title: 'first', pane: 'block:1' });
    assertSplit(`${notice} second (worker block:2)`, [notice], ' second (worker block:2)');
  });

  it('starts a Rex notice at the last prefix before its worker suffix', () => {
    const done = '[rex-worker] settled: done (worker p)';
    for (const draft of [
      'draft [rex-worker] settled: secret ',
      'draft [rex-worker] blocked: secret',
      '[rex-worker] settled: ',
      '[rex-worker] settled: one [rex-worker] error: two ',
      `[rex-worker] settled: x `.repeat(20_000),
    ]) {
      assertSplit(`${draft}${done} after`, [done], `${draft} after`);
    }
  });

  it('keeps a truncated Rex notice between two complete ones in the draft', () => {
    const second = rexNotice({ event: 'gone', title: 'Second' });
    assertSplit(`a${REX} [rex-worker] settled: cut ${second}b`, [REX, second], 'a [rex-worker] settled: cut b');
  });

  it('recognizes a Rex notice whose title contains a prefix with an unknown event', () => {
    const notice = rexNotice({ title: 'Print [rex-worker] started: in the log' });
    assertSplit(`draft${notice}`, [notice], 'draft');
  });

  for (const [form, build] of Object.entries(ORCA_FORMS)) {
    it(`recognizes ${form} whose check command has the subcommand after a similar word`, () => {
      const notice = build({ check: 'demo nonorchestration checkmate orchestration check' });
      assertSplit(`draft\n${notice}\n`, [notice], 'draft');
    });

    for (const [name, check] of Object.entries(CHECKS)) {
      it(`recognizes ${form} whose check command has ${name}`, () => {
        const notice = build({ check });
        assertSplit(`draft\n${notice}\n`, [notice], 'draft');
      });
    }

    it(`recognizes ${form} for one and for several messages`, () => {
      for (const count of [1, 2, 14]) {
        const notice = build({ count });
        assertSplit(`draft\n${notice}\n`, [notice], 'draft');
      }
    });

    it(`recognizes ${form} that lists message ids`, () => {
      for (const ids of [' (msg_1)', ' (msg_1, msg_2)', ' (msg_1, msg_2, msg_3)']) {
        const notice = build({ count: 3, ids });
        assertSplit(`draft\n${notice}\n`, [notice], 'draft');
      }
    });
  }
});

describe('splitWorkerNotices draft', () => {
  it('returns a text without a notice as the draft', () => {
    for (const text of ['', ' ', '\n', 'fix the footer', '  two\tlines \n\n of text\n']) assertDraftOnly(text);
  });

  it('returns an empty draft for a notice alone', () => {
    assertSplit(REX, [REX], '');
    assertSplit(ORCA, [ORCA], '');
    assertSplit(`\n${ORCA}\n`, [ORCA], '');
    assertSplit(`\n${ORCA_REPEAT}\n`, [ORCA_REPEAT], '');
  });

  for (const [name, notice, typed] of [
    ['a Rex notice', REX, REX],
    ['an Orca notice', ORCA, `\n${ORCA}\n`],
    ['an Orca notice after an unacknowledged delivery', ORCA_REPEAT, `\n${ORCA_REPEAT}\n`],
  ]) {
    it(`takes ${name} out of the start, the middle and the end of a draft`, () => {
      assertSplit(`${typed}fix the footer`, [notice], 'fix the footer');
      assertSplit(`fix the ${typed}footer`, [notice], 'fix the footer');
      assertSplit(`fix the footer${typed}`, [notice], 'fix the footer');
    });

    it(`takes ${name} out of the middle of a word`, () => {
      assertSplit(`fix the foo${typed}ter`, [notice], 'fix the footer');
    });

    it(`keeps the other lines of a multi-line draft around ${name}`, () => {
      assertSplit(`first\n\nsec${typed}ond\n\nthird\n`, [notice], 'first\n\nsecond\n\nthird\n');
    });

    it(`keeps spaces and tabs of the draft around ${name}`, () => {
      assertSplit(`  a \t${typed}\t b  \n\t`, [notice], '  a \t\t b  \n\t');
    });
  }

  it('keeps every newline around a Rex notice', () => {
    assertSplit(`a\n${REX}\nb`, [REX], 'a\n\nb');
    assertSplit(`\n${REX}\n`, [REX], '\n\n');
  });

  it('removes at most one newline on each side of an Orca notice', () => {
    for (const notice of [ORCA, ORCA_REPEAT]) {
      assertSplit(`a\n\n${notice}\n\nb`, [notice], 'a\n\nb');
      assertSplit(`a\n${notice}b`, [notice], 'ab');
      assertSplit(`a${notice}\nb`, [notice], 'ab');
      assertSplit(`a${notice}b`, [notice], 'ab');
    }
  });

  it('keeps a newline that a space separates from an Orca notice', () => {
    assertSplit(`a\n ${ORCA} \nb`, [ORCA], 'a\n  \nb');
  });
});

describe('splitWorkerNotices with several notices', () => {
  it('returns mixed notices in order of appearance', () => {
    const blocked = rexNotice({ event: 'blocked', title: 'Second' });
    assertSplit(`one ${REX}two\n${ORCA}\n three${blocked}\n${ORCA_REPEAT}\n four`, [REX, ORCA, blocked, ORCA_REPEAT], 'one two three four');
  });

  it('separates notices that directly follow each other', () => {
    const second = rexNotice({ event: 'gone', title: 'Second' });
    assertSplit(`draft${REX}${second}`, [REX, second], 'draft');
    assertSplit(`draft\n${ORCA}\n\n${ORCA_REPEAT}\n`, [ORCA, ORCA_REPEAT], 'draft');
    assertSplit(`draft\n${ORCA}\n${REX}`, [ORCA, REX], 'draft');
    assertSplit(`draft${REX}\n${ORCA}\n`, [REX, ORCA], 'draft');
  });

  it('returns a repeated notice each time it appears', () => {
    assertSplit(`a${REX}b${REX}c`, [REX, REX], 'abc');
  });

  it('gives the same result when called again', () => {
    const text = `a${REX}b\n${ORCA}\nc`;
    assert.deepEqual(splitWorkerNotices(text), splitWorkerNotices(text));
  });
});

describe('splitWorkerNotices near misses', () => {
  it('keeps a Rex notice with an unknown event in the draft', () => {
    for (const event of ['started', 'Settled', 'settled2', '']) assertDraftOnly(`draft ${rexNotice({ event })}`);
  });

  it('keeps a Rex notice without a worker suffix in the draft', () => {
    assertDraftOnly('draft [rex-worker] settled: Fix the footer');
    assertDraftOnly('draft [rex-worker] settled: Fix the footer (pane block:1)');
  });

  it('keeps a Rex notice whose pane is empty or has whitespace or parentheses in the draft', () => {
    for (const pane of ['', 'block 1', 'block(1)']) assertDraftOnly(`draft ${rexNotice({ pane })}`);
  });

  it('keeps a Rex notice with an empty title or a title of several lines in the draft', () => {
    for (const title of ['', 'Fix\nthe footer']) assertDraftOnly(`draft ${rexNotice({ title })}`);
  });

  const blankTitles = {
    'an empty title and one space': ' ',
    'an empty title and two spaces': '  ',
    'a title of spaces': '    ',
    'a tab as title': ' \t ',
  };
  for (const [name, gap] of Object.entries(blankTitles)) {
    const blank = `[rex-worker] error:${gap}(worker p)`;

    it(`keeps a Rex notice with ${name} in the draft`, () => {
      assertDraftOnly(blank);
      assertDraftOnly(`draft ${blank} after`);
    });

    it(`does not start a notice at an earlier prefix before a Rex notice with ${name}`, () => {
      for (const earlier of [
        '[rex-worker] settled: secret ',
        '[rex-worker] settled: ',
        '[rex-worker] settled: one [rex-worker] gone: two ',
      ]) {
        assertDraftOnly(`draft ${earlier}${blank} after`);
      }
    });

    it(`recognizes complete notices around a Rex notice with ${name}`, () => {
      const miss = `[rex-worker] settled: secret ${blank}`;
      const second = rexNotice({ event: 'gone', title: 'Second' });
      assertSplit(`a${REX}${miss}${second}b`, [REX, second], `a${miss}b`);
    });
  }

  for (const [form, build] of Object.entries(ORCA_FORMS)) {
    it(`keeps ${form} without its backticks in the draft`, () => {
      assertDraftOnly(`draft\n${build().replaceAll('`', '')}\n`);
    });

    it(`keeps ${form} whose command is not an orchestration check in the draft`, () => {
      for (const check of ['orca orchestration list', 'orca check', 'rm -rf .']) assertDraftOnly(`draft\n${build({ check })}\n`);
    });

    it(`keeps ${form} whose command has the subcommand only as part of other words in the draft`, () => {
      for (const check of [
        'demo nonorchestration checkmate',
        'orca nonorchestration check',
        'orca orchestration checkmate --run run_1',
        'orca orchestration check-all',
        'orchestration check',
      ]) {
        assertDraftOnly(`draft\n${build({ check })}\n`);
      }
    });

    it(`keeps ${form} whose check command spans two lines in the draft`, () => {
      assertDraftOnly(`draft\n${build({ check: 'orca orchestration check\n--run run_1' })}\n`);
    });

    it(`keeps ${form} without its last period in the draft`, () => {
      assertDraftOnly(`draft\n${build().slice(0, -1)}\n`);
    });
  }

  it('keeps an Orca notice without the period after its message count in the draft', () => {
    assertDraftOnly(`draft\n${ORCA.replace('. Run', ' Run')}\n`);
  });

  for (const [name, notice] of [
    ['a Rex notice', REX],
    ['an Orca notice', ORCA],
    ['an Orca notice after an unacknowledged delivery', ORCA_REPEAT],
  ]) {
    it(`keeps ${name} cut at any character in the draft`, () => {
      for (let end = 1; end < notice.length; end++) assertDraftOnly(`draft\n${notice.slice(0, end)}`);
      for (let start = 1; start < notice.length; start++) assertDraftOnly(`${notice.slice(start)}\ndraft`);
    });
  }

  it('recognizes a complete notice next to a near miss', () => {
    const miss = rexNotice({ event: 'started' });
    assertSplit(`${miss}\n${REX}`, [REX], `${miss}\n`);
  });
});

describe('splitWorkerNotices Rex batches', () => {
  const REX_A = rexNotice({ event: 'settled', title: 'Worker A', pane: 'block:1' });
  const REX_B = rexNotice({ event: 'blocked', title: 'Worker B', pane: 'block:2' });
  const REX_C = rexNotice({ event: 'error', title: 'Worker C', pane: 'block:3' });
  const REX_D = rexNotice({ event: 'gone', title: 'Worker D', pane: 'block:4' });
  const REX_E = rexNotice({ event: 'timeout', title: 'Worker E', pane: 'block:5' });

  it('consumes a single ASCII space between consecutive complete Rex notices', () => {
    assertSplit(`foo${REX_A} ${REX_B}bar`, [REX_A, REX_B], 'foobar');
    assertSplit(`foo${REX_A} ${REX_B} ${REX_C}bar`, [REX_A, REX_B, REX_C], 'foobar');
  });

  it('preserves order and duplicates across all five Rex events in a space-separated batch', () => {
    assertSplit(
      `draft${REX_A} ${REX_B} ${REX_C} ${REX_D} ${REX_E} ${REX_B} tail`,
      [REX_A, REX_B, REX_C, REX_D, REX_E, REX_B],
      'draft tail',
    );
  });

  it('consumes a single LF between consecutive complete Rex notices, including mixed space and LF batches', () => {
    assertSplit(`foo${REX_A}\n${REX_B}bar`, [REX_A, REX_B], 'foobar');
    assertSplit(`foo${REX_A} ${REX_B}\n${REX_C}bar`, [REX_A, REX_B, REX_C], 'foobar');
  });

  it('returns an empty draft for pure Rex batches', () => {
    assertSplit(`${REX_A} ${REX_B}`, [REX_A, REX_B], '');
    assertSplit(`${REX_A}\n${REX_B}`, [REX_A, REX_B], '');
  });

  it('preserves every non-batch gap between consecutive complete Rex notices', () => {
    for (const gap of ['  ', '\t', '\n\n', ' \n', '\n ', '\r', '\r\n', '\u00a0']) {
      assertSplit(`foo${REX_A}${gap}${REX_B}bar`, [REX_A, REX_B], `foo${gap}bar`);
    }
    const malformed = '[rex-worker] started: nope (worker p)';
    assertSplit(`foo${REX_A} ${malformed} ${REX_B}bar`, [REX_A, REX_B], `foo ${malformed} bar`);
  });

  it('preserves all surrounding draft whitespace around a Rex batch', () => {
    assertSplit(` ${REX_A} ${REX_B} `, [REX_A, REX_B], '  ');
    assertSplit(`\n${REX_A}\n${REX_B}\n`, [REX_A, REX_B], '\n\n');
    assertSplit(`foo ${REX_A} ${REX_B} bar`, [REX_A, REX_B], 'foo  bar');
    assertSplit(`foo\n${REX_A} ${REX_B}\nbar`, [REX_A, REX_B], 'foo\n\nbar');
  });

  it('keeps Orca newline framing and mixed-transport rules unchanged', () => {
    assertSplit(`foo${REX_A} ${ORCA}bar`, [REX_A, ORCA], 'foo bar');
    assertSplit(`foo${ORCA} ${REX_A}bar`, [ORCA, REX_A], 'foo bar');
    assertSplit(`foo\n${ORCA}\n ${REX_A}bar`, [ORCA, REX_A], 'foo bar');
    assertSplit(`foo\n${ORCA}\n\n${REX_A}bar`, [ORCA, REX_A], 'foo\nbar');
    assertSplit(`foo${REX_A}\n\n${ORCA}\nbar`, [REX_A, ORCA], 'foo\nbar');
    assertSplit(`foo\n${ORCA}\n ${ORCA_REPEAT}\nbar`, [ORCA, ORCA_REPEAT], 'foo bar');
  });
});
