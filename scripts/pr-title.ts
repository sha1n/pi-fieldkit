import { fileURLToPath } from 'node:url';
import { diagnosticField } from './diagnostic.ts';

const TYPES = ['feat', 'fix', 'docs', 'test', 'refactor', 'perf', 'ci', 'build', 'chore', 'revert'];
const FORMAT = 'type(scope): summary';
const HEADER = /^([^\s(!:]+)(?:\(([^)]*)\))?!?: (.+)$/;
const SCOPE = /^[a-z0-9-]+(,[a-z0-9-]+)*$/;

/** Returns what keeps a pull request title from being a Conventional Commits title, or undefined when it is one. */
export function checkPrTitle(title: string): string | undefined {
  if (title !== title.trim()) return 'The title has leading or trailing whitespace.';
  const header = HEADER.exec(title);
  if (!header) {
    return `The title must have the form "${FORMAT}", such as "fix(footer): keep the label on one line". The type is one of: ${TYPES.join(', ')}.`;
  }
  const [, type, scope, summary] = header;
  if (!TYPES.includes(type)) return `The type "${diagnosticField(type)}" is not allowed. Use one of: ${TYPES.join(', ')}.`;
  if (scope !== undefined && !SCOPE.test(scope)) {
    return `The scope "${diagnosticField(scope)}" must be one or more names of lowercase letters, digits and hyphens, separated by commas without spaces.`;
  }
  if (/^\s/.test(summary)) return 'The summary must follow the colon after exactly one space.';
  if (summary.endsWith('.')) return 'The summary must not end with a period.';
  return undefined;
}

// import.meta.main needs Node 24.2; the repo supports 23.6.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const title = process.env.PR_TITLE;
  const problem = title === undefined ? 'PR_TITLE is not set.' : checkPrTitle(title);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
}
