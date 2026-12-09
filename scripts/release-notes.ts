import { fileURLToPath } from 'node:url';
import { diagnosticField } from './diagnostic.ts';
import { readPackageVersion, readReleaseFile } from './release-files.ts';

const isSectionHeading = (line: string) => line.startsWith('## ');

/** Returns the `## ` heading lines of a changelog, one per section, top first. */
export function sectionHeadings(changelog: string): string[] {
  return changelog.split('\n').filter(isSectionHeading);
}

/** Returns the body of the `## [version]` section of a changelog, or undefined when it is missing or empty. */
export function releaseNotes(changelog: string, version: string): string | undefined {
  const lines = changelog.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) return undefined;
  const end = lines.findIndex((line, i) => i > start && isSectionHeading(line));
  const body = lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join('\n')
    .trim();
  return body || undefined;
}

// import.meta.main needs Node 24.2; the repo supports 23.6.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL('..', import.meta.url);
  try {
    const version = process.argv[2] ?? (await readPackageVersion(root));
    const notes = releaseNotes(await readReleaseFile(root, 'CHANGELOG.md'), version);
    if (!notes) {
      const field = diagnosticField(version);
      throw new Error(`CHANGELOG.md has no entry for ${field}; add a "## [${field}]" section.`);
    }
    console.log(notes);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
