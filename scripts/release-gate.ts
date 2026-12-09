import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { type ExecLimits, execBounded, RELEASE_SCRIPT_LIMITS } from './bounded-exec.ts';
import { diagnosticField } from './diagnostic.ts';
import { readReleaseFile } from './release-files.ts';
import { sectionHeadings } from './release-notes.ts';
import { compareVersions, formatVersion as format, headingVersion, parseVersion, type Version } from './version.ts';

export interface ReleaseGateInput {
  /** Paths changed since the base, relative to the repository root. */
  changedFiles: string[];
  /** The base commit's `package.json`; undefined when the base has none, which makes the pull request the first release. */
  basePackageJson: string | undefined;
  headPackageJson: string;
  headChangelog: string;
  /** Names of the pull request's labels. */
  labels: string[];
}

const NO_RELEASE_LABEL = 'no-release';
const SHIPPED_DIRS = new Set(['extensions', 'lib', 'skills']);
/** How many shipped changes a problem names before it counts the rest. */
const MAX_LISTED_CHANGES = 20;

const asciiLowerCase = (text: string) => text.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));

// A case-insensitive checkout puts `Extensions/` in the same directory as `extensions/`. Some file systems also fold
// non-ASCII letters onto these ASCII names, and the folding rules differ between them, so a top-level directory with
// any non-ASCII character counts as shipped rather than being matched against each file system's rules. A Windows 8.3
// short name such as `EXTENS~1` can also name these directories, so a top-level directory with a `~` counts as well.
function isShippedPath(path: string): boolean {
  const slash = path.indexOf('/');
  if (slash <= 0) return false;
  const dir = path.slice(0, slash);
  return /[^\x00-\x7f]|~/.test(dir) || SHIPPED_DIRS.has(asciiLowerCase(dir));
}

function parsePackageJson(text: string, which: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // JSON.parse quotes the input in its message.
    throw new Error(`The ${which} package.json is not valid JSON.`);
  }
}

function listChanges(changes: string[]): string {
  const listed = changes.slice(0, MAX_LISTED_CHANGES);
  const rest = changes.length - listed.length;
  return rest > 0 ? `${listed.join(', ')}, and ${rest} more` : listed.join(', ');
}
// Every other package.json field counts as shipped, so a field this list does not know needs a release.
const UNSHIPPED_PACKAGE_FIELDS = new Set([
  'version',
  'private',
  'description',
  'author',
  'license',
  'homepage',
  'repository',
  'bugs',
  'keywords',
  'scripts',
  'devDependencies',
]);
export const RUNTIME_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies'];

// npm applies overrides only in the root project. pi's git install runs `npm install --omit=dev` in the clone,
// so there they reach users through runtime dependencies alone.
function declaresRuntimeDependencies(pkg: Record<string, unknown>): boolean {
  return RUNTIME_DEPENDENCY_FIELDS.some((field) => {
    const value = pkg[field];
    return value !== undefined && (typeof value !== 'object' || value === null || Object.keys(value).length > 0);
  });
}

function changedShippedFields(base: Record<string, unknown>, head: Record<string, unknown>): string[] {
  const unshipped = (field: string) => UNSHIPPED_PACKAGE_FIELDS.has(field) || (field === 'overrides' && !declaresRuntimeDependencies(head));
  return [...new Set([...Object.keys(base), ...Object.keys(head)])].filter(
    (field) => !unshipped(field) && !isDeepStrictEqual(base[field], head[field]),
  );
}

/**
 * Returns what keeps a pull request from being releasable, one message per problem. A change that pi loads
 * (under `extensions/`, `lib/` or `skills/`, or a `package.json` field other than metadata, `scripts`,
 * `devDependencies`, and `overrides` while the package declares no runtime dependencies) needs a higher
 * `version` unless the pull request has the `no-release` label. In every pull request the changelog's `## `
 * headings are `## [x.y.z] - YYYY-MM-DD` in descending order, the top one is the package version, and the
 * version does not go down. A base without `package.json` has no version to compare against, so only the
 * changelog and the head version are checked.
 */
export function checkRelease(input: ReleaseGateInput): string[] {
  const problems: string[] = [];
  const head = parsePackageJson(input.headPackageJson, 'head');
  const headVersion = parseVersion(head.version);

  const headings = sectionHeadings(input.headChangelog);
  if (headings.length === 0) problems.push('CHANGELOG.md has no "## [x.y.z] - YYYY-MM-DD" heading.');
  const versions: Version[] = [];
  for (const heading of headings) {
    const version = headingVersion(heading);
    if (version) versions.push(version);
    else problems.push(`CHANGELOG.md heading "${diagnosticField(heading)}" must have the form "## [x.y.z] - YYYY-MM-DD".`);
  }
  for (let i = 1; i < versions.length; i++) {
    const [above, below] = [versions[i - 1], versions[i]];
    if (compareVersions(above, below) <= 0) {
      problems.push(`CHANGELOG.md lists ${format(above)} above ${format(below)}; each version must be lower than the one above it.`);
    }
  }

  if (!headVersion) {
    problems.push(`package.json version ${diagnosticField(String(JSON.stringify(head.version)))} must have the form x.y.z.`);
    return problems;
  }
  if (versions.length > 0 && compareVersions(versions[0], headVersion) !== 0) {
    problems.push(`The top CHANGELOG.md entry is ${format(versions[0])}, but package.json has version ${head.version}; they must match.`);
  }

  if (input.basePackageJson === undefined) return problems;
  const base = parsePackageJson(input.basePackageJson, 'base');
  const baseVersion = parseVersion(base.version);
  const direction = baseVersion ? compareVersions(headVersion, baseVersion) : 1;
  if (direction < 0) {
    problems.push(`package.json version ${head.version} is lower than the base version ${base.version}.`);
  }
  if (direction <= 0 && !input.labels.includes(NO_RELEASE_LABEL)) {
    const shipped = [
      ...input.changedFiles.filter(isShippedPath).map(diagnosticField),
      ...changedShippedFields(base, head).map((field) => `package.json "${diagnosticField(field)}"`),
    ];
    if (shipped.length > 0) {
      problems.push(
        `This pull request changes what pi loads (${listChanges(shipped)}) without raising the package.json version above ${base.version}. ` +
          `Bump the version and add its CHANGELOG.md entry, or apply the "${NO_RELEASE_LABEL}" label and state the reason when the change is not user-visible.`,
      );
    }
  }
  return problems;
}

/** Parses the `PR_LABELS` environment value, a JSON array of label names; unset means no labels. */
export function parseLabels(json: string | undefined): string[] {
  if (json === undefined) return [];
  let labels: unknown;
  try {
    labels = JSON.parse(json);
  } catch {
    throw new Error(`PR_LABELS is not valid JSON: ${diagnosticField(json)}`);
  }
  if (!Array.isArray(labels) || !labels.every((label) => typeof label === 'string')) {
    throw new Error(`PR_LABELS must be a JSON array of strings: ${diagnosticField(json)}`);
  }
  return labels;
}

/**
 * Reads the gate's input for the pull request from `baseRef` to the checkout at `root`, running `git` within
 * `limits`. Throws on a `baseRef` that starts with "-", which git would read as an option.
 */
export async function readInput(
  baseRef: string,
  root: URL = new URL('..', import.meta.url),
  limits: ExecLimits = RELEASE_SCRIPT_LIMITS,
): Promise<ReleaseGateInput> {
  if (baseRef.startsWith('-')) throw new Error(`The base ref must not start with "-": ${diagnosticField(baseRef)}`);
  const git = (...args: string[]) => execBounded('git', args, root, limits);
  // NUL-terminated names arrive unquoted whatever core.quotePath says, and without rename detection a file moved out
  // of a shipped directory is listed under its old path as well as its new one.
  const changedFiles = (await git('diff', '-z', '--name-only', '--no-renames', `${baseRef}...HEAD`)).split('\0').filter(Boolean);
  // ls-tree prints nothing for a path the commit lacks and fails on a bad ref, unlike `git show`, which fails on both.
  const baseHasPackageJson = (await git('ls-tree', '--full-tree', '--name-only', `${baseRef}^{commit}`, '--', 'package.json')) !== '';
  return {
    changedFiles,
    basePackageJson: baseHasPackageJson ? await git('show', `${baseRef}:package.json`) : undefined,
    headPackageJson: await readReleaseFile(root, 'package.json'),
    headChangelog: await readReleaseFile(root, 'CHANGELOG.md'),
    labels: parseLabels(process.env.PR_LABELS),
  };
}

// import.meta.main needs Node 24.2; the repo supports 23.6.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const baseRef = process.argv[2];
  // A leading "-" would reach git as an option.
  if (!baseRef || baseRef.startsWith('-')) {
    console.error('Usage: node scripts/release-gate.ts <base-ref>');
    process.exit(1);
  }
  let problems: string[];
  try {
    problems = checkRelease(await readInput(baseRef));
  } catch (error) {
    problems = [diagnosticField(error instanceof Error ? error.message : String(error))];
  }
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
}
