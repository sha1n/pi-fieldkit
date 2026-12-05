/**
 * Preloaded by the `test` and `test:coverage` scripts (`--import`) into every test process before any test runs.
 * Git reads GIT_* variables to locate the repository (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_COMMON_DIR, ...)
 * and to inject configuration (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT); a caller such as `git rebase -x` or a git
 * hook sets some of them, and every git a test runs, directly or through shipped code, would then act on that
 * repository. Deleting them all here, rather than per test, covers every child process, since each inherits this
 * environment; a test that needs a git variable sets it after this runs.
 */
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
