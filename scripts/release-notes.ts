import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  const version = process.argv[2] ?? JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
  const notes = releaseNotes(readFileSync(new URL('CHANGELOG.md', root), 'utf8'), version);
  if (!notes) {
    console.error(`CHANGELOG.md has no entry for ${version}; add a "## [${version}]" section.`);
    process.exit(1);
  }
  console.log(notes);
}
