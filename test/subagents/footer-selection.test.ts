import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { fakeKeybindings, fakeRegistry, KEYS, runView } from './fixtures/run-views.ts';

registerPiStubs();
const { createFooterSelection, FOOTER_SELECTION_HINT } = await import('../../extensions/subagents/ui/footer-selection.ts');

type Result = Parameters<Parameters<typeof createFooterSelection>[0]['done']>[0];

const THREE = [
  runView({ agentId: 'a1', description: 'first task', background: true }),
  runView({ agentId: 'a2', description: 'second task' }),
  runView({ agentId: 'a3', description: 'third task', state: 'completed', endedAt: 1 }),
];

function selection(initial: readonly RunView[], selectedAgentId?: string) {
  let runs = [...initial];
  const registry = fakeRegistry(initial);
  const results: Result[] = [];
  let changes = 0;
  const component = createFooterSelection({
    runs: () => runs,
    registry,
    keybindings: fakeKeybindings,
    selectedAgentId,
    onChange: () => void changes++,
    done: (result) => void results.push(result),
  });
  return {
    component,
    registry,
    results,
    changes: () => changes,
    show(next: readonly RunView[]) {
      runs = [...next];
    },
  };
}

describe('footer selection hint', () => {
  it('names the keys the selection acts on', () => {
    assert.equal(FOOTER_SELECTION_HINT, '↑↓ select · enter open · x stop · b background · esc back');
  });
});

describe('footer selection start', () => {
  it('selects the first shown run', () => {
    assert.equal(selection(THREE).component.selectedAgentId, 'a1');
  });

  it('selects the requested run when it is shown', () => {
    assert.equal(selection(THREE, 'a3').component.selectedAgentId, 'a3');
  });

  it('selects the first run when the requested one is not shown', () => {
    assert.equal(selection(THREE, 'gone').component.selectedAgentId, 'a1');
  });

  it('draws no lines at any width, since the footer draws the selection', () => {
    const { component } = selection(THREE);
    for (const width of [0, 1, 80, 300]) assert.deepEqual(component.render(width), []);
  });
});

describe('footer selection keys', () => {
  it('moves down a row at a time, tells the footer, and stays on the last row', () => {
    const s = selection(THREE);
    s.component.handleInput(KEYS.down);
    assert.equal(s.component.selectedAgentId, 'a2');
    assert.equal(s.changes(), 1);
    s.component.handleInput(KEYS.down);
    s.component.handleInput(KEYS.down);
    s.component.handleInput(KEYS.down);
    assert.equal(s.component.selectedAgentId, 'a3');
    assert.deepEqual(s.results, []);
  });

  it('moves up a row at a time, and returns to the prompt from the first row', () => {
    const s = selection(THREE, 'a2');
    s.component.handleInput(KEYS.up);
    assert.equal(s.component.selectedAgentId, 'a1');
    assert.deepEqual(s.results, []);
    s.component.handleInput(KEYS.up);
    assert.deepEqual(s.results, [{ action: 'close' }]);
  });

  it('opens the selected run on confirm', () => {
    const s = selection(THREE, 'a2');
    s.component.handleInput(KEYS.enter);
    assert.deepEqual(s.results, [{ action: 'open', agentId: 'a2' }]);
  });

  it('returns to the prompt on cancel', () => {
    const s = selection(THREE);
    s.component.handleInput(KEYS.escape);
    assert.deepEqual(s.results, [{ action: 'close' }]);
  });

  it('stops an active run with x, and leaves an ended one alone', () => {
    const s = selection(THREE, 'a2');
    s.component.handleInput('x');
    assert.deepEqual(s.registry.stopped, ['a2']);
    s.component.handleInput(KEYS.down);
    s.component.handleInput('x');
    assert.deepEqual(s.registry.stopped, ['a2']);
    assert.deepEqual(s.results, []);
  });

  it('survives a stop the registry rejects', async () => {
    const s = selection(THREE);
    s.registry.stop = () => Promise.reject(new Error('gone'));
    s.component.handleInput('x');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.results, []);
  });

  it('moves a running foreground run to the background with b, and no other run', () => {
    const s = selection(THREE);
    s.component.handleInput('b');
    assert.deepEqual(s.registry.backgrounded, [], 'a1 is already in the background');
    s.component.handleInput(KEYS.down);
    s.component.handleInput('b');
    assert.deepEqual(s.registry.backgrounded, ['a2']);
    s.component.handleInput(KEYS.down);
    s.component.handleInput('b');
    assert.deepEqual(s.registry.backgrounded, ['a2'], 'a3 has ended');
  });

  for (const [label, key, text] of [
    ['a letter', 'a', 'a'],
    ['an uppercase X, which is not the stop key', 'X', 'X'],
    ['a space', ' ', ' '],
    ['a slash', '/', '/'],
    ['a character outside ASCII', 'é', 'é'],
    ['an emoji of several code points', '👍🏽', '👍🏽'],
    ['a key the Kitty protocol reports as a sequence', '\x1b[97u', 'a'],
  ] as const) {
    it(`returns to the prompt when ${label} is typed`, () => {
      const s = selection(THREE, 'a2');
      s.component.handleInput(key);
      assert.deepEqual(s.results, [{ action: 'close' }], text);
      assert.deepEqual(s.registry.stopped, []);
      assert.deepEqual(s.registry.backgrounded, []);
    });
  }

  it('reads the stop and background keys the Kitty protocol reports as sequences', () => {
    const s = selection(THREE, 'a2');
    s.component.handleInput('\x1b[98u');
    s.component.handleInput('\x1b[120u');
    assert.deepEqual(s.registry.backgrounded, ['a2']);
    assert.deepEqual(s.registry.stopped, ['a2']);
    assert.deepEqual(s.results, []);
  });

  it('keeps x and b as its own keys on a run they cannot act on, rather than typing them', () => {
    const s = selection(THREE, 'a3');
    s.component.handleInput('x');
    s.component.handleInput('b');
    assert.deepEqual(s.results, []);
    assert.equal(s.component.selectedAgentId, 'a3');
  });

  it('ignores a key that types nothing', () => {
    const s = selection(THREE, 'a2');
    // The last two are Kitty reports of DEL and of a C1 control, which an older pi decodes as text.
    const keys = [
      '',
      '\t',
      '\x1b[C',
      '\x1b[5~',
      '\x03',
      '\x7f',
      '\x1b[200~pasted\x1b[201~',
      'a\x1b[2J',
      'a\nb',
      '\x9b2J',
      '\x1b[127u',
      '\x1b[133u',
    ];
    for (const key of keys) {
      s.component.handleInput(key);
    }
    assert.equal(s.component.selectedAgentId, 'a2');
    assert.equal(s.changes(), 0);
    assert.deepEqual(s.results, []);
    assert.deepEqual(s.registry.stopped, []);
    assert.deepEqual(s.registry.backgrounded, []);
  });
});

describe('footer selection sync', () => {
  it('keeps the selection on its run when the rows around it change', () => {
    const s = selection(THREE, 'a2');
    s.show([THREE[1]!, THREE[2]!]);
    s.component.sync();
    assert.equal(s.component.selectedAgentId, 'a2');
    assert.equal(s.changes(), 0);
  });

  it('moves to the row now at the index of a run that left, and tells the footer', () => {
    const s = selection(THREE, 'a2');
    s.show([THREE[0]!, THREE[2]!]);
    s.component.sync();
    assert.equal(s.component.selectedAgentId, 'a3');
    assert.equal(s.changes(), 1);
  });

  it('moves to the last row when the selected last run left', () => {
    const s = selection(THREE, 'a3');
    s.show([THREE[0]!, THREE[1]!]);
    s.component.sync();
    assert.equal(s.component.selectedAgentId, 'a2');
  });

  it('returns to the prompt, once, when no run is shown any more', () => {
    const s = selection(THREE);
    s.show([]);
    s.component.sync();
    s.component.sync();
    assert.deepEqual(s.results, [{ action: 'close' }]);
    assert.equal(s.component.selectedAgentId, undefined);
  });

  for (const [label, key] of [
    ['confirm', KEYS.enter],
    ['the stop key', 'x'],
    ['the background key', 'b'],
    ['a typed character', 'q'],
    ['up', KEYS.up],
  ] as const) {
    it(`moves to the neighbor of a run that left and does nothing else on ${label}, so no key acts on a row never shown as selected`, () => {
      const s = selection([THREE[0]!, THREE[2]!, THREE[1]!], 'a3');
      s.show([THREE[0]!, THREE[1]!]);
      s.component.handleInput(key);
      assert.equal(s.component.selectedAgentId, 'a2');
      assert.equal(s.changes(), 1);
      assert.deepEqual(s.results, []);
      assert.deepEqual(s.registry.stopped, []);
      assert.deepEqual(s.registry.backgrounded, []);
    });
  }

  it('still returns to the prompt on cancel pressed as the selected run leaves, since cancel acts on no row', () => {
    const s = selection([THREE[0]!, THREE[2]!, THREE[1]!], 'a3');
    s.show([THREE[0]!, THREE[1]!]);
    s.component.handleInput(KEYS.escape);
    assert.deepEqual(s.results, [{ action: 'close' }]);
    assert.deepEqual(s.registry.stopped, []);
  });

  it('acts on the next key press once the selection has moved', () => {
    const s = selection(THREE, 'a2');
    s.show([THREE[0]!, THREE[2]!]);
    s.component.handleInput(KEYS.enter);
    s.component.handleInput(KEYS.enter);
    assert.deepEqual(s.results, [{ action: 'open', agentId: 'a3' }]);
  });
});

describe('footer selection end', () => {
  it('reports a result at most once and then ignores keys and syncs', () => {
    const s = selection(THREE);
    s.component.handleInput(KEYS.escape);
    s.component.handleInput(KEYS.enter);
    s.component.handleInput('x');
    s.show([]);
    s.component.sync();
    assert.deepEqual(s.results, [{ action: 'close' }]);
    assert.deepEqual(s.registry.stopped, []);
  });

  it('ignores keys and syncs after dispose, without reporting a result', () => {
    const s = selection(THREE);
    s.component.dispose();
    s.component.handleInput(KEYS.enter);
    s.component.handleInput('x');
    s.show([]);
    s.component.sync();
    assert.deepEqual(s.results, []);
    assert.deepEqual(s.registry.stopped, []);
  });
});
