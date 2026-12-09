// Renders crafted completion notifications in a worker thread, so that the test can stop a renderer that does not
// finish instead of hanging the suite. The sizes arrive as worker data; no source is generated from them.
import { parentPort, workerData } from 'node:worker_threads';
import { plainPiTheme, registerPiStubs } from './pi-stubs.ts';

registerPiStubs();
const { renderNotificationMessage } = await import('../../../extensions/subagents/ui/render.ts');

const { lengths, details } = workerData as { lengths: number[]; details: unknown };
const OPEN = '<result>';

const results = lengths.map((length) => {
  const content = OPEN.repeat(Math.ceil(length / OPEN.length)).slice(0, length);
  const message = { role: 'custom', customType: 'subagent-notification', content, display: true, details, timestamp: 0 };
  const started = performance.now();
  const lines = renderNotificationMessage(message as never, { expanded: true } as never, plainPiTheme)?.render(200) ?? null;
  return { length: content.length, lines, ms: performance.now() - started };
});
parentPort!.postMessage(results);
