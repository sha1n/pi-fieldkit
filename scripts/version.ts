export type Version = [major: number, minor: number, patch: number];

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION_HEADING = /^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/;

/** Parses `x.y.z`; anything else, including a pre-release or build suffix, is undefined. */
export function parseVersion(text: unknown): Version | undefined {
  const match = typeof text === 'string' ? VERSION.exec(text) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export const formatVersion = (version: Version) => version.join('.');

export function compareVersions(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Returns the version of a changelog heading of the form `## [x.y.z] - YYYY-MM-DD`. */
export function headingVersion(heading: string): Version | undefined {
  return parseVersion(VERSION_HEADING.exec(heading)?.[1]);
}
