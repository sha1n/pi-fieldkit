import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { runRow } from '../../extensions/subagents/ui/rows.ts';
import { recordingTheme } from './fixtures/recording-theme.ts';
import { NOW, runView } from './fixtures/run-views.ts';

// No pi stubs: the row is cut with pi-tui's own truncateToWidth, which closes styles and appends its ellipsis.
const CONTEXT_WIDTH = 11;
const COLUMNS = { type: 8, model: 8, description: 8, status: 8 };
// ` 1234M/456M ` takes 12 cells, one more than the context column.
// The description fits its column, so only the context cell is cut.
const OVERSIZED = { contextTokens: 1_234_000_000, contextWindow: 456_000_000, description: 'Find' };

describe('subagent row context chip cut to the column', () => {
  it('keeps the cut text and its ellipsis inside one inverse chip within the band colour', () => {
    const { text } = runRow(runView(OVERSIZED), { columns: COLUMNS, now: NOW, theme: recordingTheme });
    const chip = text.match(/<error>\x1b\[7m([^<]*)\x1b\[27m<\/>/);
    assert.ok(chip, `no chip in ${JSON.stringify(text)}`);
    const inside = chip[1]!;
    assert.doesNotMatch(inside, /\x1b/, `escape sequence inside the chip: ${JSON.stringify(inside)}`);
    assert.match(inside, /^ 1234M\/.*(?:…|\.\.\.)$/, JSON.stringify(inside));
    assert.equal(visibleWidth(inside), CONTEXT_WIDTH, JSON.stringify(inside));
  });

  it('draws the cut reading without escape sequences when there is no theme, as in RPC mode', () => {
    const { text } = runRow(runView(OVERSIZED), { columns: COLUMNS, now: NOW });
    assert.doesNotMatch(text, /\x1b/, JSON.stringify(text));
    assert.match(text, / 1234M\/\S*(?:…|\.\.\.) {2}/, JSON.stringify(text));
  });
});
