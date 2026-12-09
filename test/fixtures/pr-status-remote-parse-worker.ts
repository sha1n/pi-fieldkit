// Parses crafted remote URLs and a crafted `.git` file in a worker thread, so that the test can stop a parser that
// does not finish instead of hanging the suite. The sizes and the directory arrive as worker data; no source is
// generated from them.
import { parentPort, workerData } from 'node:worker_threads';
import { findGitDir, remoteRepos } from '../../extensions/pr-status/repo.ts';

const { slashes, encodedSlashes, gitFileDir } = workerData as { slashes: number; encodedSlashes: number; gitFileDir: string };

const remotes: [string, string][] = [
  ['an interior run of slashes', `https://github.com/o${'/'.repeat(slashes)}x/r`],
  ['a leading run of slashes', `https://github.com/${'/'.repeat(slashes)}o/r`],
  ['a trailing run of slashes before a path character', `https://github.com/o/r${'/'.repeat(slashes)}x`],
  ['an interior run of slashes in scp-like syntax', `git@github.com:o${'/'.repeat(slashes)}x/r.git`],
  ['an interior run of percent-encoded slashes', `https://github.com/o${'%2F'.repeat(encodedSlashes)}x/r`],
];

const results: { name: string; length: number; repos: unknown; ms: number }[] = [];
for (const [name, url] of remotes) {
  const output = `origin\t${url} (fetch)\norigin\t${url} (push)\n`;
  const started = performance.now();
  const repos = remoteRepos(output);
  results.push({ name, length: output.length, repos, ms: performance.now() - started });
}

const started = performance.now();
const gitDir = await findGitDir(gitFileDir);
results.push({ name: 'a .git file with an interior run of spaces', length: 0, repos: gitDir, ms: performance.now() - started });

parentPort!.postMessage(results);
