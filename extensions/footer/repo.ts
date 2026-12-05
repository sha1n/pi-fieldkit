import { basename, dirname, relative } from 'node:path';
import { stripControlChars } from '../../lib/terminal.ts';

/**
 * Labels the working directory by its repository: `<repo>[/<worktree>][/<subdir>]`.
 * Outside a repository, falls back to the path with the home directory shown as `~`.
 */
export function repoLabel(cwd: string, home: string, toplevel?: string, commonDir?: string): string {
  // Directory names are untrusted and the label is written raw to the terminal.
  return stripControlChars(rawLabel(cwd, home, toplevel, commonDir));
}

function rawLabel(cwd: string, home: string, toplevel?: string, commonDir?: string): string {
  if (!toplevel || !commonDir) {
    if (cwd === home) return '~';
    return cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
  }
  const repo = basename(commonDir) === '.git' ? basename(dirname(commonDir)) : basename(commonDir).replace(/\.git$/, '');
  const worktree = basename(toplevel);
  const root = worktree === repo ? repo : `${repo}/${worktree}`;
  // The two paths can differ by a symlink (macOS /tmp -> /private/tmp), which makes `rel` climb out.
  const rel = relative(toplevel, cwd);
  return rel && !rel.startsWith('..') ? `${root}/${rel}` : root;
}
