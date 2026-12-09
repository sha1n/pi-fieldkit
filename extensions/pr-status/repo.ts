import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readRegularFile } from '../../lib/bounded-read.ts';

/** The subset of `pi.exec` this module needs. */
export type Exec = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeout?: number; signal?: AbortSignal; maxBuffer?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const EXEC_TIMEOUT_MS = 5_000;
// `git remote -v` and `ssh -G` print well below this for any real configuration.
const MAX_EXEC_OUTPUT = 256 * 1024;
// ssh would read a leading `-` as an option and `%` tokens as expansions; IPv6 literals are not resolved through ssh.
const SSH_HOST = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

/** The largest `.git` file, `HEAD` or gh `hosts.yml` read; a larger one is treated as unreadable. */
export const MAX_GIT_FILE_BYTES = 64 * 1024;

/** The longest decoded URL path, leading slash included, of a remote that names a repository. */
export const MAX_REMOTE_PATH_LENGTH = 1024;

/** The most `ssh -G` runs one detection starts. */
export const MAX_SSH_LOOKUPS = 8;

/** One detection resolves within this many milliseconds of its call, with no repository when it has not finished. */
export const DETECT_DEADLINE_MS = 10_000;

/** The text of a regular file of at most MAX_GIT_FILE_BYTES, links followed; otherwise undefined. */
async function readText(path: string): Promise<string | undefined> {
  try {
    return await readRegularFile(path, MAX_GIT_FILE_BYTES, true);
  } catch {
    return undefined;
  }
}

/** Locates the git directory holding the HEAD of the checkout at `cwd`, without spawning git. */
export async function findGitDir(cwd: string): Promise<string | undefined> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    const info = await stat(dotGit).catch(() => undefined);
    if (info?.isDirectory()) return dotGit;
    if (info?.isFile()) {
      const target = gitdirTarget((await readText(dotGit)) ?? '');
      if (target) return resolve(dir, target);
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** The path of the first `gitdir:` line, whitespace around it removed; a linear scan, as the file is untrusted. */
function gitdirTarget(text: string): string | undefined {
  for (const line of text.split('\n')) {
    if (line.startsWith('gitdir:')) return line.slice('gitdir:'.length).trim() || undefined;
  }
  return undefined;
}

async function fileStamp(path: string): Promise<string> {
  const s = await stat(path, { bigint: true }).catch(() => undefined);
  return s ? `${s.ino}:${s.mtimeNs}:${s.size}` : '-';
}

/** A repository gh can resolve from a remote URL; `ssh` marks a host gh translates through the ssh configuration. */
export type RemoteRepo = { host: string; owner: string; name: string; ssh: boolean };

/**
 * Returns the repository gh resolves for each remote in `git remote -v` output: from the fetch URL, else from the push
 * URL when the fetch URL names no repository.
 */
export function remoteRepos(gitRemoteV: string): RemoteRepo[] {
  const byRemote = new Map<string, { fetch?: string; push?: string }>();
  for (const line of gitRemoteV.split('\n')) {
    const m = /^(\S+)\t(.+?) \((fetch|push)\)$/.exec(line);
    if (!m) continue;
    const entry = byRemote.get(m[1]) ?? {};
    entry[m[3] as 'fetch' | 'push'] = m[2];
    byRemote.set(m[1], entry);
  }
  return [...byRemote.values()].flatMap((r) => (r.fetch && parseRemote(r.fetch)) || (r.push && parseRemote(r.push)) || []);
}

const TENANCY_HOST = 'ghe.com';

/** Mirrors gh's hostname normalization, so equivalent spellings of a host compare equal. */
export function normalizeHost(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const root of ['github.com', 'github.localhost']) if (h.endsWith(`.${root}`)) return root;
  if (h.endsWith(`.${TENANCY_HOST}`)) {
    const labels = h.slice(0, -TENANCY_HOST.length - 1).split('.');
    return `${labels.at(-1)}.${TENANCY_HOST}`;
  }
  return h;
}

const URL_PREFIXES = ['ssh:', 'git+ssh:', 'git:', 'http:', 'git+https:', 'https:', 'ftp:', 'ftps:', 'file:'];

/** Parses a remote URL as gh's `git.ParseURL` and `ghrepo.FromURL` do; undefined when it names no repository. */
function parseRemote(raw: string): RemoteRepo | undefined {
  // Go's url.Parse rejects ASCII controls; WHATWG URL would drop tab, LF and CR and so join the host's pieces.
  // Checked before trimming, which would remove controls at either edge.
  if (/[\x00-\x1f\x7f]/.test(raw)) return undefined;
  const url = raw.trim();
  let normalized = url;
  if (!URL_PREFIXES.some((p) => url.startsWith(p)) && url.includes(':') && !url.includes('\\')) {
    normalized = `ssh://${url.replace(':', '/')}`;
  }
  let u: URL;
  let path: string;
  try {
    u = new URL(normalized);
    path = decodeURIComponent(u.pathname);
  } catch {
    return undefined;
  }
  if (path.length > MAX_REMOTE_PATH_LENGTH) return undefined;
  const parts = trimSlashes(path).split('/');
  if (!u.hostname || parts.length !== 2) return undefined;
  const name = parts[1].replace(/\.git$/, '');
  // URL parsing removes dot segments, but a name such as `..git` becomes one only once `.git` is removed.
  if (isDotSegment(parts[0]) || isDotSegment(name)) return undefined;
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  return { host: u.hostname, owner: parts[0], name, ssh: scheme === 'ssh' || scheme === 'git+ssh' };
}

function isDotSegment(segment: string): boolean {
  return segment === '.' || segment === '..';
}

function trimSlashes(path: string): string {
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === '/') start++;
  while (end > start && path[end - 1] === '/') end--;
  return path.slice(start, end);
}

/** Returns the top-level keys of gh's hosts.yml: the hosts gh is logged in to. */
export function ghHosts(hostsYml: string): string[] {
  // Per line: with the m flag, [^:]* would run across lines and make the match quadratic.
  return hostsYml.split('\n').flatMap((line) => {
    const key = /^([^\s#:][^:]*):\s*$/.exec(line)?.[1];
    return key === undefined ? [] : [key.toLowerCase()];
  });
}

function ghConfigDir(env: Record<string, string | undefined>): string {
  if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'gh');
  if (process.platform === 'win32' && env.AppData) return join(env.AppData, 'GitHub CLI');
  return join(homedir(), '.config', 'gh');
}

async function ghKnownHosts(env: Record<string, string | undefined>): Promise<Set<string>> {
  // gh resolves remotes against GH_HOST alone when it is set.
  if (env.GH_HOST) return new Set([normalizeHost(env.GH_HOST)]);
  const logged = ghHosts((await readText(join(ghConfigDir(env), 'hosts.yml'))) ?? '');
  return new Set(['github.com', ...logged.map(normalizeHost)]);
}

// gh translates SSH host aliases through the user's ssh configuration.
// Undefined when ssh fails, is killed or prints no hostname.
async function sshHostname(exec: Exec, host: string, signal: AbortSignal | undefined): Promise<string | undefined> {
  try {
    const r = await exec('ssh', ['-G', '--', host], { timeout: EXEC_TIMEOUT_MS, signal, maxBuffer: MAX_EXEC_OUTPUT });
    return (r.code === 0 && /^hostname\s+(\S+)\s*$/m.exec(r.stdout)?.[1]) || undefined;
  } catch {
    return undefined;
  }
}

function git(exec: Exec, cwd: string, args: string[], signal: AbortSignal | undefined): Promise<string | undefined> {
  return exec('git', args, { cwd, timeout: EXEC_TIMEOUT_MS, signal, maxBuffer: MAX_EXEC_OUTPUT }).then(
    (r) => (r.code === 0 ? r.stdout : undefined),
    () => undefined,
  );
}

/**
 * What one detection found: `repos` holds the `host/owner/repo` of the first remote gh can resolve, or nothing.
 * `identities` holds the `host/owner/repo` (owner and repository lowercased) of every remote whose host detection
 * established on a host gh knows: a host used as written, or an SSH alias `ssh -G` resolved during detection.
 */
export type Detection = { repos: string[]; identities: ReadonlySet<string> };

const NOTHING: Detection = { repos: [], identities: new Set() };

/** One detection's shared budget: MAX_SSH_LOOKUPS `ssh -G` runs and DETECT_DEADLINE_MS from its start. */
class Budget {
  // Monotonic, so a wall clock set back cannot extend the deadline.
  private readonly started = performance.now();
  // By alias: the hostname ssh printed, or undefined when the lookup failed.
  readonly hostnames = new Map<string, string | undefined>();
  private lookups = 0;
  timedOut = false;
  readonly exec: Exec;
  readonly signal: AbortSignal | undefined;

  constructor(exec: Exec, signal: AbortSignal | undefined) {
    this.exec = exec;
    this.signal = signal;
  }

  // A timer callback can run late on a busy event loop, so the clock also decides.
  stopped(): boolean {
    return this.timedOut || this.signal?.aborted === true || performance.now() - this.started >= DETECT_DEADLINE_MS;
  }

  /** Looks `alias` up once; false when the budget is spent or the detection stopped. */
  async lookUp(alias: string): Promise<boolean> {
    if (this.hostnames.has(alias)) return true;
    if (this.lookups >= MAX_SSH_LOOKUPS || this.stopped()) return false;
    this.lookups++;
    const hostname = await sshHostname(this.exec, alias, this.signal);
    if (this.stopped()) return false;
    this.hostnames.set(alias, hostname);
    return true;
  }
}

const lookedUp = (remote: RemoteRepo) => remote.ssh && SSH_HOST.test(remote.host);

/**
 * Finds the first remote gh can resolve in `cwd` from git's effective remote URLs (after includes and
 * `url.*.insteadOf`), SSH aliases resolved as gh resolves them, and the hosts gh knows. At most MAX_SSH_LOOKUPS
 * `ssh -G` runs start; a remote whose alias is past that budget is skipped. The detection resolves with no repository
 * at DETECT_DEADLINE_MS or once `signal` aborts, and then starts no further run; a run in flight keeps its own timeout.
 */
export async function detectRemotes(
  cwd: string,
  exec: Exec,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<Detection> {
  if (signal?.aborted) return NOTHING;
  const budget = new Budget(exec, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Detection>((resolveDeadline) => {
    timer = setTimeout(() => {
      budget.timedOut = true;
      resolveDeadline(NOTHING);
    }, DETECT_DEADLINE_MS);
  });
  try {
    return await Promise.race([detect(cwd, env, budget), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function detect(cwd: string, env: Record<string, string | undefined>, budget: Budget): Promise<Detection> {
  const output = await git(budget.exec, cwd, ['remote', '-v'], budget.signal);
  if (budget.stopped()) return NOTHING;
  const remotes = remoteRepos(output ?? '');
  if (remotes.length === 0) return NOTHING;
  const known = await ghKnownHosts(env);
  if (budget.stopped()) return NOTHING;
  let repo: string | undefined;
  for (const remote of remotes) {
    if (lookedUp(remote) && !(await budget.lookUp(remote.host))) {
      if (budget.stopped()) return NOTHING;
      continue;
    }
    // gh falls back to the alias as written when ssh cannot resolve it.
    const host = normalizeHost(lookedUp(remote) ? (budget.hostnames.get(remote.host) ?? remote.host) : remote.host);
    if (known.has(host)) {
      repo = `${host}/${remote.owner}/${remote.name}`.toLowerCase();
      break;
    }
  }
  if (repo === undefined) return NOTHING;
  const ids = identities(remotes, known, budget.hostnames);
  return budget.stopped() ? NOTHING : { repos: [repo], identities: ids };
}

// Built from what detection established, so checking a link starts no process. A failed or skipped lookup names no
// host: its PR is not linked.
function identities(remotes: RemoteRepo[], known: ReadonlySet<string>, hostnames: Map<string, string | undefined>): Set<string> {
  const ids = new Set<string>();
  for (const remote of remotes) {
    const effective = lookedUp(remote) ? hostnames.get(remote.host) : remote.host;
    if (effective === undefined) continue;
    const host = normalizeHost(effective);
    if (known.has(host)) ids.add(`${host}/${remote.owner.toLowerCase()}/${remote.name.toLowerCase()}`);
  }
  return ids;
}

/** The `host/owner/repo` of the first remote gh can resolve in `cwd`, as detectRemotes finds it; empty when none. */
export async function detectRepo(
  cwd: string,
  exec: Exec,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<string[]> {
  return (await detectRemotes(cwd, exec, env, signal)).repos;
}

/**
 * Returns HEAD's content (`ref: refs/heads/<branch>`, or a commit id when detached) and a stamp of the file itself;
 * git replaces HEAD on every checkout, so the stamp changes even when a checkout returns to the same branch.
 */
export async function readHead(gitDir: string): Promise<{ ref: string; stamp: string } | undefined> {
  const path = join(gitDir, 'HEAD');
  const [stamp, text] = await Promise.all([fileStamp(path), readText(path)]);
  return text === undefined ? undefined : { ref: text.trim(), stamp };
}
