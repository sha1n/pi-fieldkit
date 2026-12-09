// Renders crafted tool results through the collapse renderer in a worker thread, so that the test can stop a cleanup
// that does not finish instead of hanging the suite. The size arrives as worker data; no source is generated from it.
import { parentPort, workerData } from 'node:worker_threads';
import { createCollapseResolver } from '../../extensions/collapse-tool-output/render.ts';
import type { CollapseStyle } from '../../extensions/collapse-tool-output/settings.ts';

const { size } = workerData as { size: number };

const fill = (unit: string) => unit.repeat(Math.floor(size / unit.length));
const bodies: [string, string][] = [
  ['unterminated 7-bit OSC starts', fill('\x1b]')],
  ['unterminated OSC starts after text', fill('a\x1b]')],
  ['unterminated OSC 8 starts', fill('\x1b]8;;')],
  ['unterminated OSC starts on separate lines', fill('\x1b]\n')],
  ['unterminated 8-bit OSC starts', fill('\x9d')],
  ['unterminated DCS starts', fill('\x1bP')],
  ['unterminated CSI starts', fill('\x1b[')],
  ['unterminated 8-bit CSI starts', fill('\x9b')],
  ['ESC intermediate runs', fill('\x1b ')],
];

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };

function render(style: CollapseStyle, expanded: boolean, body: string): number {
  const { resolve } = createCollapseResolver({ style: () => style, active: () => true });
  const renderers = resolve('generic', () => ({}));
  const ctx = {
    state: {},
    invalidate() {},
    expanded,
    isPartial: false,
    isError: false,
    durationMs: 1000,
    keyHint: (_key: string, description: string) => description,
    outputPad: 1,
    showImages: false,
    lastComponent: undefined,
  };
  const component = renderers?.renderResult?.(
    { content: [{ type: 'text', text: body }], isError: false } as never,
    { expanded, isPartial: false },
    theme as never,
    ctx as never,
  );
  // An expanded row draws all of its output by design; only building it is timed.
  return expanded ? 0 : (component?.render(80).length ?? 0);
}

const views: [string, CollapseStyle, boolean][] = [
  ['minimal summary', 'minimal', false],
  ['collapsed generic output', 'off', false],
  ['expanded generic output', 'off', true],
];

const results: { name: string; ms: number }[] = [];
for (const [bodyName, body] of bodies) {
  for (const [viewName, style, expanded] of views) {
    const started = performance.now();
    render(style, expanded, body);
    results.push({ name: `${viewName}: ${bodyName}`, ms: performance.now() - started });
  }
}

parentPort!.postMessage(results);
