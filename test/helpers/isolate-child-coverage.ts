/**
 * Preloaded by the `test` and `test:coverage` scripts (`--import`) into every test process before any test runs.
 * Under `test:coverage` every Node child inherits NODE_V8_COVERAGE and writes a coverage file as it exits; a kill that
 * lands during that write (a deadline, a cancelled test, a teardown) leaves the file empty, and the test runner then
 * fails the whole run. spawn() copies the variable from process.env even when the given environment drops it, so it
 * is deleted here: a test process's children record no coverage, while the test process keeps its own, whose
 * directory Node fixed at startup. v8.stopCoverage() in each child is no alternative, as Node then prints an error to
 * the child's stderr at exit.
 */
delete process.env.NODE_V8_COVERAGE;
