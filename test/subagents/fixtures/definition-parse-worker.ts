// Discovers crafted definition files in a worker thread, so that the test can stop a parser that does not finish
// instead of hanging the suite. The directories arrive as worker data; no source is generated from them.
import { parentPort, workerData } from 'node:worker_threads';
import { discoverDefinitions } from '../../../extensions/subagents/definitions.ts';

const { cases } = workerData as { cases: Array<{ label: string; base: string }> };

for (const { label, base } of cases) {
  const started = performance.now();
  const result = await discoverDefinitions({
    projectRoot: base,
    projectAgentsDir: `${base}/project`,
    userAgentsDir: `${base}/user`,
    projectTrusted: true,
  });
  const ms = performance.now() - started;
  const tester = result.definitions.find((d) => d.name === 'tester');
  parentPort!.postMessage({
    label,
    ms,
    loaded: tester !== undefined,
    tools: tester?.tools,
    reasons: result.warnings.map((w) => w.reason),
  });
}
parentPort!.postMessage({ done: true });
