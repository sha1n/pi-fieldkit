// Parses crafted gh hosts.yml text in a worker thread, so that the test can stop a parser that does not finish
// instead of hanging the suite. The size arrives as worker data; no source is generated from it.
import { parentPort, workerData } from 'node:worker_threads';
import { ghHosts } from '../../extensions/pr-status/repo.ts';

const { bytes } = workerData as { bytes: number };

const inputs: [string, string][] = [
  ['single-character lines without a colon', 'a\n'.repeat(Math.floor(bytes / 2))],
  ['two-character lines without a colon', 'ab\n'.repeat(Math.floor(bytes / 3))],
  ['lines without a colon, then a colon with a value', `${'a\n'.repeat(Math.floor(bytes / 2) - 2)}:x`],
];

const results = inputs.map(([name, text]) => {
  const started = performance.now();
  const hosts = ghHosts(text);
  return { name, length: text.length, hosts, ms: performance.now() - started };
});
parentPort!.postMessage(results);
