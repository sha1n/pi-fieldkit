import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ExecLimits, execBounded, RELEASE_SCRIPT_LIMITS } from './bounded-exec.ts';
import { packageVersion, readReleaseFile } from './release-files.ts';
import { releaseNotes, sectionHeadings } from './release-notes.ts';
import { compareVersions, formatVersion, headingVersion } from './version.ts';

export interface VersionCommit {
  sha: string;
  /** The package.json version at this commit; undefined when the file is missing or has no readable version. */
  version: string | undefined;
}

export interface BackfillInput {
  changelog: string;
  /** package.json's version, which the release workflow publishes itself. */
  currentVersion: string;
  /** Existing git tags. */
  tags: string[];
  /** Tags of the published releases; drafts do not count. */
  releasedTags: string[];
  /** The commits that changed package.json, oldest first. */
  history: VersionCommit[];
}

export interface BackfillRelease {
  version: string;
  tag: string;
  /** The commit to create the tag at; absent when the tag exists. */
  target?: string;
  notes: string;
}

export interface BackfillPlan {
  /** Oldest version first. */
  releases: BackfillRelease[];
  problems: string[];
}

/** Runs a command without a shell and returns its standard output; throws when it fails. */
export type Run = (command: string, args: string[]) => Promise<string>;

/**
 * Plans a release `v<version>` for every version in the changelog, other than the current one, that has no
 * published release. Its notes are the version's changelog entry. A version without a tag is tagged at the
 * first commit whose package.json has that version. A version with an empty entry, or with neither a tag nor
 * such a commit, is a problem instead of a release.
 */
export function planBackfill(input: BackfillInput): BackfillPlan {
  const tags = new Set(input.tags);
  const released = new Set(input.releasedTags);
  const versions = sectionHeadings(input.changelog)
    .map(headingVersion)
    .filter((version) => version !== undefined)
    .sort(compareVersions)
    .map(formatVersion);

  const plan: BackfillPlan = { releases: [], problems: [] };
  for (const version of new Set(versions)) {
    const tag = `v${version}`;
    if (version === input.currentVersion || released.has(tag)) continue;
    const notes = releaseNotes(input.changelog, version);
    if (!notes) {
      plan.problems.push(`${tag} has no release, and its CHANGELOG.md entry is empty.`);
      continue;
    }
    if (tags.has(tag)) {
      plan.releases.push({ version, tag, notes });
      continue;
    }
    const target = input.history.find((commit) => commit.version === version)?.sha;
    if (target) plan.releases.push({ version, tag, target, notes });
    else plan.problems.push(`${tag} has no release and no tag, and no commit has package.json at version ${version}.`);
  }
  return plan;
}

const lines = (text: string) => text.split('\n').filter(Boolean);

function releasedTags(listing: string): string[] {
  let releases: unknown;
  try {
    releases = JSON.parse(listing);
  } catch {
    // JSON.parse quotes the input in its message.
    releases = undefined;
  }
  if (!Array.isArray(releases) || !releases.every((release) => typeof release?.tagName === 'string')) {
    throw new Error('gh release list did not return a JSON array of releases with tag names.');
  }
  return releases.map((release: { tagName: string }) => release.tagName);
}

async function versionAt(run: Run, sha: string): Promise<string | undefined> {
  let packageJson: string;
  try {
    packageJson = await run('git', ['show', `${sha}:package.json`]);
  } catch {
    // The commit removed package.json.
    return undefined;
  }
  return packageVersion(packageJson);
}

/** Reads the state of the repository's tags, releases and package.json history through `git` and `gh`. */
export async function readBackfillInput(run: Run, files: { changelog: string; packageJson: string }): Promise<BackfillInput> {
  const currentVersion = packageVersion(files.packageJson);
  if (!currentVersion) throw new Error('package.json version must have the form x.y.z.');
  const released = releasedTags(await run('gh', ['release', 'list', '--limit', '1000', '--exclude-drafts', '--json', 'tagName']));
  const tags = lines(await run('git', ['tag', '--list', 'v*']));
  const history: VersionCommit[] = [];
  for (const sha of lines(await run('git', ['log', '--first-parent', '--reverse', '--format=%H', '--', 'package.json']))) {
    history.push({ sha, version: await versionAt(run, sha) });
  }
  return {
    changelog: files.changelog,
    currentVersion,
    tags,
    releasedTags: released,
    history,
  };
}

/** Returns the `gh` arguments that create a planned release with the notes in `notesFile`. */
export function releaseCreateArgs(release: BackfillRelease, notesFile: string): string[] {
  return [
    'release',
    'create',
    release.tag,
    '--title',
    release.tag,
    '--notes-file',
    notesFile,
    // It must not take the "Latest" badge from the current release.
    '--latest=false',
    // Without --verify-tag, gh creates a tag the remote lacks at the default branch tip.
    ...(release.target ? ['--target', release.target] : ['--verify-tag']),
  ];
}

/**
 * Why the existing tag of `release` must not be released, or undefined when the tag's commit, annotated tags peeled,
 * is the first commit in `history` whose package.json has the release's version: the commit a missing tag would get.
 */
export async function tagProblem(run: Run, release: BackfillRelease, history: VersionCommit[]): Promise<string | undefined> {
  const intended = history.find((commit) => commit.version === release.version)?.sha;
  if (!intended) return `${release.tag} has a tag, but no commit has package.json at version ${release.version}; it was not released.`;
  const tagged = (await run('git', ['rev-parse', '--verify', `refs/tags/${release.tag}^{commit}`])).trim();
  return tagged === intended
    ? undefined
    : `${release.tag} is tagged at a commit other than the first one with package.json at version ${release.version}; it was not released.`;
}

export const describeRelease = (release: BackfillRelease) =>
  release.target ? `${release.tag}: new tag at ${release.target}` : `${release.tag}: from its existing tag`;

async function createRelease(run: Run, release: BackfillRelease): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'release-backfill-'));
  try {
    const notesFile = join(dir, 'notes.md');
    writeFileSync(notesFile, `${release.notes}\n`);
    await run('gh', releaseCreateArgs(release, notesFile));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Returns a `Run` that runs each command in `root` within `limits`. */
export const commandRunner =
  (root: URL, limits: ExecLimits = RELEASE_SCRIPT_LIMITS): Run =>
  (command, args) =>
    execBounded(command, args, root, limits);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function main(args: string[]): Promise<number> {
  if (args.some((arg) => arg !== '--dry-run')) {
    console.error('Usage: node scripts/release-backfill.ts [--dry-run]');
    return 1;
  }
  const dryRun = args.includes('--dry-run');
  const root = new URL('..', import.meta.url);
  const run = commandRunner(root);

  let plan: BackfillPlan;
  let history: VersionCommit[];
  try {
    const input = await readBackfillInput(run, {
      changelog: await readReleaseFile(root, 'CHANGELOG.md'),
      packageJson: await readReleaseFile(root, 'package.json'),
    });
    history = input.history;
    plan = planBackfill(input);
  } catch (error) {
    console.error(message(error));
    return 1;
  }

  if (plan.releases.length === 0 && plan.problems.length === 0) console.log('Every older version has a release.');
  let failed = plan.problems.length > 0;
  for (const release of plan.releases) {
    try {
      const problem = release.target ? undefined : await tagProblem(run, release, history);
      if (problem) {
        console.error(problem);
        failed = true;
        continue;
      }
      console.log(describeRelease(release));
      if (dryRun) continue;
      await createRelease(run, release);
    } catch (error) {
      console.error(`${release.tag} was not released: ${message(error)}`);
      failed = true;
    }
  }
  for (const problem of plan.problems) console.error(problem);
  return failed ? 1 : 0;
}

// import.meta.main needs Node 24.2; the repo supports 23.6.
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
