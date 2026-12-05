import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { layoutFooter, type FooterInput, type Measure, type Span } from '../extensions/footer/layout.ts';

// pi-tui is a peer dependency provided by pi, not installed in this repository, so these cases run against the
// copy in the local pi install (or PI_TUI_DIR) and skip where pi is not installed, as in CI.
function piTuiEntry(): string | undefined {
  if (process.env.PI_TUI_DIR) return join(process.env.PI_TUI_DIR, 'dist/index.js');
  const install = join(homedir(), '.pi/agent/install');
  try {
    const version = readFileSync(join(install, 'current-version'), 'utf8').trim();
    const entry = join(install, 'releases', version, 'node_modules/@earendil-works/pi-tui/dist/index.js');
    return existsSync(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

const entry = piTuiEntry();
const visibleWidth: Measure | undefined = entry ? (await import(pathToFileURL(entry).href)).visibleWidth : undefined;
const skip = visibleWidth ? false : 'pi-tui is not installed locally';

const PR = '\x1b[32m● PR #9\x1b[39m';

function input(overrides: Partial<FooterInput>): FooterInput {
  return {
    folder: 'repo',
    where: [PR],
    usage: [],
    others: [],
    contextTokens: 20_000,
    contextPercent: 10,
    contextWindow: 200_000,
    stats: '',
    cost: '',
    model: 'm',
    ...overrides,
  };
}

const text = (spans: Span[]) => spans.map((s) => s.text).join('');
const line1 = (i: FooterInput, width: number) =>
  layoutFooter(i, width, visibleWidth)
    .at(0)!
    .map((s) => [s.role, s.text]);

describe('layoutFooter with pi-tui visibleWidth', { skip }, () => {
  it('never splits an emoji from its variation selector', () => {
    const folder = '❤️'.repeat(30);
    assert.deepEqual(line1(input({ folder }), 31), [
      ['folder', '❤️'.repeat(10)],
      ['folder', '…'],
      ['plain', '   '],
      ['raw', PR],
    ]);
    assert.deepEqual(line1(input({ folder }), 32), [
      ['folder', '❤️'.repeat(11)],
      ['folder', '…'],
      ['plain', '  '],
      ['raw', PR],
    ]);
  });

  it('keeps ZWJ sequences, flags and wide characters whole', () => {
    assert.deepEqual(line1(input({ folder: '👨‍👩‍👧'.repeat(20) }), 30), [
      ['folder', '👨‍👩‍👧'.repeat(10)],
      ['folder', '…'],
      ['plain', '  '],
      ['raw', PR],
    ]);
    assert.deepEqual(line1(input({ folder: '🇯🇵'.repeat(20) }), 29), [
      ['folder', '🇯🇵'.repeat(9)],
      ['folder', '…'],
      ['plain', '   '],
      ['raw', PR],
    ]);
    assert.deepEqual(line1(input({ folder: 'ab漢字'.repeat(10) }), 30), [
      ['folder', 'ab漢字ab漢字ab漢字ab'],
      ['folder', '…'],
      ['plain', '  '],
      ['raw', PR],
    ]);
  });

  it('measures styled statuses without their escapes, so each line ends at the right edge', () => {
    const lines = layoutFooter(
      input({
        folder: '漢字/❤️',
        branch: 'feat/x',
        usage: ['\x1b[33m12% quota\x1b[39m'],
        others: ['\x1b[2mother\x1b[22m'],
      }),
      60,
      visibleWidth,
    );

    assert.equal(visibleWidth!(text(lines[0])), 60);
    assert.equal(visibleWidth!(text(lines[1])), 60);
    assert.match(text(lines[0]), /other/);
  });
});
