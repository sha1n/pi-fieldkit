import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { type ExecError, execBounded } from './bounded-exec.ts';
import { diagnosticField } from './diagnostic.ts';
import { readPackageVersion, readReleaseFile } from './release-files.ts';
import { releaseNotes } from './release-notes.ts';

/** What gh 2.106.1 prints, with exit status 1, when no release or draft has the tag. */
const RELEASE_NOT_FOUND = 'release not found';

/**
 * Whether `tag` has a published release: false when its release is a draft or gh reports none. Throws on any other
 * answer, so that a failed lookup stops the release instead of publishing again.
 */
export async function isReleased(root: URL, tag: string): Promise<boolean> {
  let answer: string;
  try {
    answer = await execBounded('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'], root);
  } catch (error) {
    const failure = error as ExecError;
    if (failure.status === 1 && failure.stderr.trim() === RELEASE_NOT_FOUND) return false;
    throw new Error(`Could not tell whether ${tag} is released: ${diagnosticField(failure.stderr || failure.message)}`);
  }
  // Release Drafter names its draft after the next patch version, so a draft with this tag is not a release.
  if (answer.trim() === 'false') return true;
  if (answer.trim() === 'true') return false;
  throw new Error(`Could not tell whether ${tag} is released: gh answered ${JSON.stringify(diagnosticField(answer))}.`);
}

/**
 * The GitHub Actions step outputs for the checkout at `root`: `version`, `tag` and `publish`, and, when publishing,
 * `header` with the version's changelog entry under a random delimiter that no changelog line can match by chance.
 */
export async function releaseStatus(root: URL): Promise<string> {
  const version = await readPackageVersion(root);
  const tag = `v${version}`;
  const outputs = `version=${version}\ntag=${tag}\n`;
  if (await isReleased(root, tag)) {
    console.error(`${tag} is already released.`);
    return `${outputs}publish=false\n`;
  }
  const notes = releaseNotes(await readReleaseFile(root, 'CHANGELOG.md'), version);
  if (!notes) throw new Error(`CHANGELOG.md has no entry for ${version}; add a "## [${version}]" section.`);
  const delimiter = `changelog_${randomBytes(16).toString('hex')}`;
  return `${outputs}publish=true\nheader<<${delimiter}\n## Changes\n\n${notes}\n\n${delimiter}\n`;
}

// import.meta.main needs Node 24.2; the repo supports 23.6.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(await releaseStatus(new URL('..', import.meta.url)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
