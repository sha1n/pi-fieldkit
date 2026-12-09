import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { describe, it } from 'node:test';
import { isSameProjectCwd } from '../../extensions/subagents/session-file.ts';

// pi runs a resumed child in the header cwd as it resolves it, so a header is accepted only when it resolves, by the
// rules of the given platform, to the parent's cwd spelled exactly the same. The platform is passed in, so both rule
// sets are checked on any OS.

const accepts = (headerCwd: string, parentCwd: string, platform: NodeJS.Platform) =>
  assert.equal(isSameProjectCwd(headerCwd, parentCwd, platform), true, `${JSON.stringify(headerCwd)} is ${JSON.stringify(parentCwd)}`);
const refuses = (headerCwd: string, parentCwd: string, platform: NodeJS.Platform) =>
  assert.equal(isSameProjectCwd(headerCwd, parentCwd, platform), false, `${JSON.stringify(headerCwd)} is not ${JSON.stringify(parentCwd)}`);

describe('matching a session header cwd to the parent cwd on POSIX', () => {
  const parent = '/work/proj';

  it('accepts the exact parent cwd', () => {
    accepts('/work/proj', parent, 'linux');
    accepts('/work/proj', parent, 'darwin');
  });

  it('accepts a spelling that resolves to the parent cwd', () => {
    accepts('/work/proj/./nested/..', parent, 'linux');
    accepts('/work/proj/', parent, 'linux');
    accepts('/work//proj', parent, 'darwin');
  });

  it('refuses another directory, an alias, a subdirectory and the parent of the project', () => {
    refuses('/work/other', parent, 'linux');
    refuses('/work/proj-link', parent, 'linux');
    refuses('/work/proj/sub', parent, 'linux');
    refuses('/work', parent, 'linux');
  });

  it('refuses a relative path, a ~ path and an empty path', () => {
    refuses('proj', parent, 'linux');
    refuses('./work/proj', parent, 'linux');
    refuses('~/proj', parent, 'linux');
    refuses('~', '/home/user', 'linux');
    refuses('', parent, 'linux');
  });

  it('refuses a Windows path', () => {
    refuses('C:\\work\\proj', parent, 'linux');
  });
});

describe('matching a session header cwd to the parent cwd on Windows', () => {
  const parent = 'C:\\proj';

  it('accepts the exact parent cwd', () => {
    accepts('C:\\proj', parent, 'win32');
  });

  it('accepts a native spelling that resolves to the parent cwd', () => {
    accepts('C:\\proj\\.\\x\\..', parent, 'win32');
    accepts('C:\\proj\\', parent, 'win32');
    accepts('C:/proj', parent, 'win32');
  });

  it('accepts the exact parent cwd on a UNC share', () => {
    accepts('\\\\server\\share\\proj', '\\\\server\\share\\proj', 'win32');
    accepts('\\\\server\\share', '\\\\server\\share', 'win32');
  });

  it('accepts a UNC share spelled with forward slashes', () => {
    accepts('//server/share/proj', '\\\\server\\share\\proj', 'win32');
  });

  // Off Windows, path.win32.resolve resolves a path that is not fully qualified against the POSIX process cwd, so no
  // such path reaches a fixed `C:\proj`. A parent cwd computed as the alias's own resolution makes plain resolution
  // match, so only the fully qualified guard can refuse it.
  for (const [label, alias] of [
    ['a Git Bash drive path', '/c/proj'],
    ['a WSL drive path', '/mnt/c/proj'],
    ['a Cygwin drive path', '/cygdrive/c/proj'],
    ['a path rooted on the current drive', '\\proj'],
    ['a UNC prefix with a server only', '\\\\server'],
    ['a UNC prefix with a server and a trailing separator', '\\\\server\\'],
    ['a UNC prefix with an empty server', '\\\\\\proj'],
    ['a UNC prefix with an empty share', '\\\\server\\\\proj'],
    ['a drive-relative path', 'C:proj'],
  ] as const) {
    it(`refuses ${label} even when it resolves to the parent cwd`, () => {
      refuses(alias, win32.resolve(alias), 'win32');
    });
  }

  // Only drive-root and UNC-share spellings are accepted; anything else, a device path included, fails closed even when
  // the parent cwd is spelled identically.
  for (const device of ['\\\\?\\C:\\proj', '\\\\.\\C:\\proj', '//?/C:/proj', '//./C:/proj']) {
    it(`refuses the device path ${device} even when the parent cwd is the same`, () => {
      refuses(device, device, 'win32');
    });
  }

  // pi converts these shell drive spellings to `C:\proj`, while Node resolves them on the current drive.
  it('refuses Git Bash, MSYS, WSL and Cygwin drive paths', () => {
    refuses('/c/proj', parent, 'win32');
    refuses('/C/proj', parent, 'win32');
    refuses('/mnt/c/proj', parent, 'win32');
    refuses('/cygdrive/c/proj', parent, 'win32');
  });

  it('refuses a path rooted on the current drive and a path relative to a drive', () => {
    refuses('\\proj', parent, 'win32');
    refuses('/proj', parent, 'win32');
    refuses('C:proj', parent, 'win32');
  });

  it('refuses a relative path and an empty path', () => {
    refuses('proj', parent, 'win32');
    refuses('', parent, 'win32');
  });

  // path.win32.resolve keeps the drive letter as spelled, and pi runs the child in that spelling.
  it('refuses a drive letter in another case', () => {
    refuses('c:\\proj', parent, 'win32');
  });

  it('refuses another directory and a subdirectory', () => {
    refuses('C:\\other', parent, 'win32');
    refuses('C:\\proj\\sub', parent, 'win32');
    refuses('D:\\proj', parent, 'win32');
  });
});
