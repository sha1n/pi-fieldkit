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
      const target = /^gitdir:\s*(.+?)\s*$/m.exec((await readText(dotGit)) ?? '')?.[1];
      if (target) return resolve(dir, target);
    }
    if (dirname(dir) === dir) return undefined;
  }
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
  const parts = path.replace(/^\/+|\/+$/g, '').split('/');
  if (!u.hostname || parts.length !== 2) return undefined;
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  return { host: u.hostname, owner: parts[0], name: parts[1].replace(/\.git$/, ''), ssh: scheme === 'ssh' || scheme === 'git+ssh' };
}

/** Returns the top-level keys of gh's hosts.yml: the hosts gh is logged in to. */
export function ghHosts(hostsYml: string): string[] {
  return [...hostsYml.matchAll(/^([^\s#:][^:]*):\s*$/gm)].map((m) => m[1].toLowerCase());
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
async function sshHostname(exec: Exec, host: string, signal: AbortSignal | undefined): Promise<string> {
  if (!SSH_HOST.test(host)) return host;
  try {
    const r = await exec('ssh', ['-G', '--', host], { timeout: EXEC_TIMEOUT_MS, signal, maxBuffer: MAX_EXEC_OUTPUT });
    return (r.code === 0 && /^hostname\s+(\S+)\s*$/m.exec(r.stdout)?.[1]) || host;
  } catch {
    return host;
  }
}

function git(exec: Exec, cwd: string, args: string[], signal: AbortSignal | undefined): Promise<string | undefined> {
  return exec('git', args, { cwd, timeout: EXEC_TIMEOUT_MS, signal, maxBuffer: MAX_EXEC_OUTPUT }).then(
    (r) => (r.code === 0 ? r.stdout : undefined),
    () => undefined,
  );
}

/**
 * Finds the repositories gh can resolve in `cwd` from git's effective remote URLs (after includes and
 * `url.*.insteadOf`), SSH aliases resolved as gh resolves them, and the hosts gh knows. Each value is the
 * `host/owner/repo` of a remote; the result is empty when gh cannot work here. `signal` aborts the git and ssh runs;
 * once it aborts, no further run starts and the result is empty.
 */
export async function detectRepo(
  cwd: string,
  exec: Exec,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<string[]> {
  if (signal?.aborted) return [];
  const remotes = await git(exec, cwd, ['remote', '-v'], signal);
  const parsed = remoteRepos(remotes ?? '');
  if (parsed.length === 0) return [];
  const known = await ghKnownHosts(env);
  const resolved = new Map<string, Promise<string>>();
  const repos = new Set<string>();
  for (const { host, owner, name, ssh } of parsed) {
    let effective = host;
    if (ssh) {
      if (!resolved.has(host)) {
        if (signal?.aborted) return [];
        resolved.set(host, sshHostname(exec, host, signal));
      }
      effective = await resolved.get(host)!;
      if (signal?.aborted) return [];
    }
    const normalized = normalizeHost(effective);
    if (known.has(normalized)) repos.add(`${normalized}/${owner}/${name}`.toLowerCase());
  }
  return signal?.aborted ? [] : [...repos].sort();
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
