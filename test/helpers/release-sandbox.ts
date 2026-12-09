import { type SpawnSyncReturns, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const REPO = join(import.meta.dirname, '..', '..');

/** Raw control bytes a terminal or the Actions log could act on; LF is the only one a diagnostic may hold. */
export const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

/**
 * Records each call on one line of `$GH_STUB_LOG` and answers from fixed environment variables, so no test value
 * becomes source: `release view` prints `$GH_STUB_VIEW_OUT` to stdout and `$GH_STUB_VIEW_ERR` to stderr and exits
 * `$GH_STUB_VIEW_STATUS`; `release list` prints `$GH_STUB_LIST_OUT` (default `[]`) and `$GH_STUB_LIST_ERR` and exits
 * `$GH_STUB_LIST_STATUS`; `release create` prints `$GH_STUB_CREATE_ERR` and exits `$GH_STUB_CREATE_STATUS`.
 */
const GH_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_STUB_LOG"
case "$1 $2" in
  "release view")
    printf '%s' "\${GH_STUB_VIEW_OUT-}"
    printf '%s' "\${GH_STUB_VIEW_ERR-}" >&2
    exit "\${GH_STUB_VIEW_STATUS:-0}" ;;
  "release list")
    printf '%s' "\${GH_STUB_LIST_OUT-[]}"
    printf '%s' "\${GH_STUB_LIST_ERR-}" >&2
    exit "\${GH_STUB_LIST_STATUS:-0}" ;;
  "release create")
    printf '%s' "\${GH_STUB_CREATE_ERR-}" >&2
    exit "\${GH_STUB_CREATE_STATUS:-0}" ;;
esac
echo "unexpected gh call" >&2
exit 99
`;

export interface ReleaseSandbox {
  /** The checkout root: holds copies of `scripts/` and `lib/`, so a script's own root is this directory. */
  root: string;
  /** Where the stub `gh` is; first on the PATH of `run`. */
  bin: string;
  ghLog: string;
  /** Runs `git` in the root without the user's or system configuration. */
  git: (...args: string[]) => string;
  /** Commits the index (or nothing) and returns the commit id. */
  commit: (message: string) => string;
  /** Runs `node scripts/<script>` in the root with the stub `gh`; isolated by a deadline so a blocking read cannot hang the suite. */
  run: (script: string, args?: string[], env?: Record<string, string>) => SpawnSyncReturns<string>;
  ghCalls: () => string[];
  cleanup: () => void;
}

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export function releaseSandbox(prefix: string): ReleaseSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cpSync(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
  cpSync(join(REPO, 'lib'), join(root, 'lib'), { recursive: true });
  // Node takes the module type from the nearest package.json; these keep it from reading the root one a test breaks.
  writeFileSync(join(root, 'scripts', 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(root, 'lib', 'package.json'), '{"type":"module"}\n');
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
  const bin = join(root, '.stub-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), GH_STUB);
  chmodSync(join(bin, 'gh'), 0o755);
  const ghLog = join(root, '.gh-calls');
  writeFileSync(ghLog, '');
  const env = (extra: Record<string, string>) => ({
    ...process.env,
    ...GIT_ENV,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    GH_STUB_LOG: ghLog,
    ...extra,
  });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: env({}),
    }).trim();
  git('init', '-q', '-b', 'main');
  return {
    root,
    bin,
    ghLog,
    git,
    commit: (message) => {
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    run: (script, args = [], extra = {}) =>
      spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
        cwd: root,
        encoding: 'utf8',
        env: env(extra),
        timeout: 10_000,
        maxBuffer: 64 * 1024 * 1024,
        killSignal: 'SIGKILL',
      }),
    ghCalls: () => readFileSync(ghLog, 'utf8').split('\n').filter(Boolean),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
