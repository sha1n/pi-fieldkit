# Engineering standards

The rules for changing this repository. Every rule binds the author of a change. A rule ends with its check: a named test or CI check covers the cases it lists, and review covers the rest; `review` alone means only the reviewer checks it. A change that makes a `review` rule checkable adds the test and names it here.

## Threat model

Extensions run inside pi with the user's permissions. Untrusted input is anything from the model (tool arguments, subagent output), the repository (file, branch and remote names, project files, project settings), a session file, or a remote service (`gh` output, HTTP responses). The rules defend against content at rest and against what the model or a remote service sends.

- File state: whatever is on disk when an operation examines it is in scope, whoever put it there and whenever, symlinks included.
- Out of scope: a change made between one operation's check and the use that check guards; defending against that needs an OS boundary (container, VM, separate user) that an extension cannot provide.
- Checks apply to the opened file where possible: open without following links, then check the type, identity and byte cap on the open file. This is required wherever a helper already provides it.

## Security rules

### Processes

- Start a process with an argv array through `pi.exec` or `spawn`, without a shell, and only from the modules allowed to (`test/security-policy.test.ts`).
- Give it a timeout, an output cap and the session's abort signal. The program reads an untrusted value as exactly one value, never as an option: put it after `--`, or, where it is a flag's value, check how that program parses the flag and reject a leading `-` and the delimiters the flag splits on (review). Tests: the footer's and `pr-status`'s `git` and `ssh` runs, `test/footer-frames.test.ts`, `test/pr-status-index.test.ts` and `test/pr-status-repo.test.ts`; the release scripts' `git` and `gh` runs, `test/bounded-exec.test.ts`, `test/release-gate-cli.test.ts` and `test/release-backfill-cli.test.ts` (on POSIX the command's process group gets SIGKILL at the deadline or output cap, or when the script receives SIGINT, SIGTERM or SIGHUP, so its descendants die even when they ignore SIGTERM or hold the output pipes; the group is never signaled after the command exits on its own, since its id may be reused; on Windows only the command is killed, and the deadline still holds); the startup child the public-interface tests run, `test/public-interface-checks.test.ts` (killed at its deadline or on the calling test's cancellation even when it ignores SIGTERM or a descendant holds its output pipes; settles only once it has exited).

### Terminal

- An untrusted string passes `singleLine` or `stripControlCharsByLine` from `lib/terminal.ts` before it is styled, drawn, or handed to `notify`, `setStatus` or the editor. An OSC 8 hyperlink this package builds itself goes through `hyperlink` from `lib/terminal.ts`, which links only an `https:` URL without control characters (`test/hyperlink-policy.test.ts`, which scans for direct sequences and pi-tui `hyperlink` imports and names what it does not catch; `test/terminal.test.ts`; the PR badge's link from `gh`, `test/pr-status-index.test.ts`). The rule does not cover Markdown rendered through pi's components (pi-tui `Markdown`, pi's message components), which turn Markdown link targets of any scheme into OSC 8 links. Tests: the `Agent` unknown-type error, `test/subagents/tools-unknown-type.test.ts`; the `Agent` model ambiguity refusals, `test/subagents/model.test.ts` ("resolveModel collision refusal bound"); the argument preview in collapsed `minimal` rows, `test/collapse-tool-output.test.ts` (control characters, DEL, C1 and escape sequences from an argument stay out of the line); the footer tree's and the agents widget's run rows, `test/footer-layout-tree.test.ts` and `test/subagents/widget.test.ts`.
- Extensions write to the terminal only through pi's UI, never through `console` or `process.stdout`. The one exception is a warning written to `process.stderr` when no UI exists, from the modules allowed to (`test/security-policy.test.ts`).

### Network

- Make requests with `fetch` only. The modules allowed to read the global `fetch` pass it to the modules that send, so a test can replace it (`test/security-policy.test.ts`).
- A request that carries a credential goes to an `https:` URL, or an `http:` URL whose host is loopback (`localhost`, `127.0.0.0/8`, `[::1]`, judged by the parsed WHATWG hostname, so `LOCALHOST`, `127.1` and an expanded IPv6 loopback are loopback and `localhost.` is not), has no userinfo, refuses redirects, has a deadline and honors the abort signal (review; for web search, `test/web-search-hardening.test.ts`).

### Credentials

- A key travels only in a request header. It stays out of URLs, error text, tool output, `details`, notifications and session entries; a key a remote service echoes is redacted from the decoded text before it is cut, and the response is parsed unaltered, so protocol values stay intact. In WebSearch, the limit is this: every exact occurrence of a credential of at least 8 characters (`MIN_REDACTED_KEY_CHARS`) is replaced with `[secret]`, or a run of a character the credential lacks when it overlaps the marker, in the text as it is emitted (tool result, `details`, error and notification), and undecoded provider wire text is never emitted; a credential in another form inside decoded text (base64, percent-encoding, HTML entities, a change of case) and a key shorter than 8 characters are out of scope and can appear if the provider echoes them; every other credential restriction holds. An OAuth or subscription token is used only with the provider that issued it (review; for web search, `test/web-search-hardening.test.ts`; for a child-reported model identity kept out of the subagent usage entry, `test/subagents/background-usage.test.ts`).

### Bounds

- Every buffer filled by a child process, a file or a remote service has a byte cap, and model-facing text is capped by the constants its tool description names (review).
- Tests: agent definition discovery, `test/subagents/definition-discovery-bounds.test.ts`; the transcript viewer and resumed sessions, `test/subagents/viewer-session-file-bounds.test.ts`, `test/subagents/transcript-file-limit.test.ts` and `test/subagents/resume-session-file.test.ts`; run records, `test/subagents/run-record-size.test.ts`, `test/subagents/persisted-model-bounds.test.ts` and `test/subagents/restored-observed-model.test.ts`; the `Agent` unknown-type error, `test/subagents/tools-unknown-type.test.ts`; the footer's and `pr-status`'s `git` and `ssh` output, `test/footer-frames.test.ts` and `test/pr-status-index.test.ts`; a child's tool arguments, `test/subagents/child-tools-argv-bound.test.ts`; subagent concurrency and the run queue, `test/subagents/settings-max-concurrent-bound.test.ts` and `test/subagents/registry-queue-bounds.test.ts`; the test sources the name guard parses, `test/test-file-names.test.ts`.

### Files

- A path built from an untrusted value stays inside the directory the extension owns.
- Directories the user or pi configures (the agent directory and its `agents` directory of user definitions, the session directory, the repository's `.git`) are read as given, links followed; a file read through a followed link still gets the opened-file checks below. A directory the extension derives below such a root from an untrusted value, or creates itself (such as `<session id>/subagents` below the session directory), must resolve to its expected place below the root before anything in it is used.
- Within a checked directory, a name the extension created is validated against a strict character set and opened without following links; anything else that is not a regular file is rejected, never resolved.
- Any other path is resolved (symlinks included) and checked for containment, and the resolved path is the one opened, again without following links.
- Read only regular files, checked on the opened file, up to a byte cap.
- A file holding a prompt or a secret is created exclusively with mode 0600 in a 0700 directory.
- Cleanup removes only what this process created.
- Checks: review. Tests: opened-file reads, `test/bounded-read.test.ts`; agent definition discovery, `test/subagents/definition-discovery-bounds.test.ts` and `test/subagents/definition-examined-path.test.ts`; collapse state, `test/collapse-tool-output-state-opened-file.test.ts`; git metadata, `test/pr-status-repo-opened-file.test.ts`; session prompts, `test/prompt-search-opened-file.test.ts`; subagent session files, `test/subagents/reported-session-file.test.ts`, `test/subagents/viewer-session-file-bounds.test.ts`, `test/subagents/session-id-containment.test.ts`, `test/subagents/session-storage-id.test.ts`, `test/subagents/fresh-launch-session-dir.test.ts`, `test/subagents/session-file-symlinks.test.ts`, `test/subagents/session-dir-symlinks.test.ts` and `test/subagents/resume-session-file.test.ts`; repository files the tests read and write, `test/repository-file-links.test.ts`; extension entry points the tests load, `test/extension-entry-points.test.ts`.

### Session data

- Entries read back from a session file are untrusted. Each entry type an extension appends has a defined shape, a size cap and no credential. Reading one back checks every field against that shape before use, and a value used as an id, a path or an argument against the rule for that sink (review).
- Tests: subagent run records, `test/subagents/restored-run-records.test.ts`, `test/subagents/crafted-session-records.test.ts`, `test/subagents/session-storage-id.test.ts`, `test/subagents/run-record-size.test.ts`, `test/subagents/run-record-measure.test.ts` and `test/subagents/restored-observed-model.test.ts`; subagent usage entries, their shape and bounded counters, `test/subagents/background-usage.test.ts`; the session header of a resumed child session, `test/subagents/resume-session-file.test.ts`.

### Model

- Untrusted text enters the model's context as data, in a tool result or a follow-up message that names its source, under a byte cap.
- System prompts, tool descriptions and guidelines are built from the package's own text and from definitions the user or a trusted project supplies (review).
- The two rules above govern text this package places in the model's context. Pi's own `mcp_servers` system-prompt section is out of scope. Pi's built-in MCP extension renders it in a child that keeps an MCP tool from the child's own configuration, and omits it when no enabled server has `codemode` or `deferred` exposure, from its default exposure or a per-tool `toolExposure` override. It lists each such server, extension-registered ones included and including servers none of whose tools the child may call, under a 4,096-character budget that can replace trailing server lines with an omission count. A server's summary is the first nonblank line of its configured `description` or, once it connects, of its `initialize` instructions; without one, its name is still listed unless the budget omits it. Pi builds it from servers the user configured or the user's extensions registered, offers no flag to suppress it apart from disabling built-in MCP, and can append an updated section to the conversation when the listing changes. The parent session gets its own section from its configuration; the two texts can differ even under equal trust (review).

### Project content

- Project-supplied instructions or definitions take effect only after a trust decision that is on record: a saved trust decision or `--approve`. Pi's default trust, a session-only choice and the presence of trust-gated resources are not one, although `ctx.isProjectTrusted()` is true for them.
- The decision is read again when a subagent process starts, and a project-defined agent starts or resumes only with one. A project definition never replaces a built-in.
- The two rules above govern project content this package loads or passes trust for. Context files Pi loads itself (`AGENTS.md`, `CLAUDE.md` and other context files from the agent directory, the project and its ancestors) are out of scope: Pi loads them regardless of project trust, and it loads them independently in the parent session and in each child, so the two may see different content. A parent started with `--no-context-files` (or `-nc`) passes it to every child (`test/subagents/invocation.test.ts`, `test/subagents/index.test.ts`) (review).
- Tests: `test/subagents/project-trust.test.ts`, `test/subagents/project-agent-trust.test.ts`, `test/subagents/definitions.test.ts`; a resumed child bound to the parent's project, `test/subagents/resume-project-binding-real-pi.test.ts`.

### Subagents

- A child gets no more trust than its parent, cannot start subagents, and receives its prompt outside argv. A resumed child starts only when the first line of its session file is a session header whose `cwd` is absolute and, normalized lexically without resolving symbolic links, spells the parent's working directory exactly, on Windows fully qualified as a drive root or a complete UNC share, never a device path; anything else fails the resume before a process starts (`test/subagents/session-cwd.test.ts`, `test/subagents/resume-session-file.test.ts`; with a real pi child, `test/subagents/resume-project-binding-real-pi.test.ts`).
- Its tools are the parent's active tools at launch, plus, when the parent has an active tool that reaches other tools (`reachesTools`) and the child keeps one, the tools the parent can call through it (`codemode` or `deferred` exposure), passed by exact name; narrowed to those its definition selects when it lists any. It never gets a tool, built-in, extension or MCP, that the parent cannot call, whatever its definition (`test/subagents/invocation.test.ts`, `test/subagents/child-tools-within-parent.test.ts`, `test/subagents/child-tools-within-parent-index.test.ts`, `test/subagents/child-mcp-tools-within-parent.test.ts`, `test/subagents/child-codemode-mcp-tools.test.ts`; with a real pi child, a local MCP server and a scripted model, `test/subagents/child-codemode-mcp-real-pi.test.ts`).
- That rule holds for the tool names and the trust state at spawn. It does not cover a name that selects a different MCP server or operation in the child, since pi's `ToolInfo` for an MCP tool carries the configured server name (`namespace.aliases[0]`) but not the tool's raw operation name, and pi offers no way to verify before spawn which server and operation a name will select in the child, a separate `pi` process that loads its own configuration, connects its own servers and binds names itself. The owner accepted these cases as stated limits:
  - MCP configuration changed after the parent session loaded it (a project or user `mcp.json` edited after the parent started);
  - a server that offers the child a different tool inventory than it offered the parent, under unchanged configuration and equal trust; pi maps `a-b` and `a_b` to one name;
  - a server not connected in the parent at spawn, or a colliding sibling the parent's own `--tools` or `--exclude-tools` filter hides from `getAllTools()` (pi applies that filter after MCP assigns names), whose tools and name collisions the parent cannot see, so a colliding name looks unambiguous;
  - a replacement MCP extension, or a non-MCP or project extension that registers an `mcp__` or same-name tool;
  - a collision of pi's 32-bit hash suffix (8 hexadecimal characters of SHA-256 of server and tool).

  An agent definition's tool list selects by callable name, as in other agent harnesses (Claude Code resolves a subagent's `tools` against names in the available tool pool), and pi offers nothing more: no way to verify before spawn which server and operation a name will select in the child.
  The same limit applied to active `direct` MCP tools before (review).
- When the parent is project-trusted but the child starts with `--no-approve`, the two may load different MCP server configurations under the same tool names, so the child gets no MCP-classified tool (`test/subagents/child-mcp-binding.test.ts`).
- A child never gets an MCP resource tool, and a child whose tool set has no MCP-classified tool, an empty one included, starts with `--no-mcp` (`test/subagents/child-mcp-binding.test.ts`, `test/subagents/child-mcp-exclusion.test.ts`, `test/subagents/child-mcp-tools-within-parent.test.ts`; with a real pi child and a local MCP server that records its start, `test/subagents/child-codemode-mcp-real-pi.test.ts`).
- An MCP tool name pi gave the first of two colliding operations, which a disambiguated sibling `<name[0, 55)>_<8 hex>` in the parent's registered tools (any exposure) shows, is not passed, and neither is that sibling or any sibling chained from it (`<sibling[0, 55)>_<8 hex>`): which operation keeps the plain name depends on the order servers connect, a child connects its own, and a server's literal tool name can equal another server's suffixed name, so connection order also decides what a suffixed name selects. The set is read from the whole listing, independent of its order. The rule fails closed on a name that shares its first 55 characters with a sibling pi hashed only for its length (`test/subagents/child-mcp-name-identity.test.ts`).
- Its `--tools` and `--exclude-tools` values together stay within `CHILD_TOOL_ARGS_MAX_BYTES` (24 KiB): the cap covers only the UTF-8 bytes of those two flag values and leaves headroom for the rest of the command line under Windows' limit; over it the launch fails with an error that names the cap and the remedy and lists no tool names, and no name is dropped or replaced by a pattern to fit (`test/subagents/child-tools-argv-bound.test.ts`). The cap measures only those two values, so Windows' total command-line limit stays best effort.
- Those tools are read when its process starts; only names pi's `--tools` reads back exactly are passed, and without a selected `mcp__` tool it excludes the MCP namespace (`test/subagents/child-tools-snapshot.test.ts`, `test/subagents/child-tools-snapshot-sync.test.ts`, `test/subagents/child-tool-names.test.ts`, `test/subagents/child-mcp-exclusion.test.ts`).
- A `model` override starts a child only when it selects a runnable model whose provider and id have no leading or trailing whitespace and that no other entry of Pi's complete catalog (`ModelRegistry.getAll()`) can match under Pi's case-insensitive `--provider` and `--model` resolution: a provider spelled differently but equal under case folding, or the same provider with an id equal under case folding (Pi compares catalog ids untrimmed, so a whitespace-padded sibling is no collision). The whitespace refusal is this package's restriction: Pi trims the `--model` reference, so a padded provider or id may launch as another entry or not at all. Otherwise the `Agent` call fails and no run starts. The check reads the parent's snapshot of the catalog at the call; the child loads its own catalog, so a catalog changed in between is not covered (`test/subagents/model.test.ts`: "resolveModel case-insensitive collisions in the complete catalog" and "resolveModel names Pi normalizes"; `test/subagents/tools-model.test.ts`; Pi's resolution pinned in `test/subagents/pi-model-resolution.test.ts`).
- It is started with `--approve` only under a trust decision on record (see Project content), read when its turn to start comes, otherwise with `--no-approve` (`test/subagents/project-agent-trust.test.ts`).

### Code execution

- Code runs only from files in the package: no `eval`, `new Function` or `vm` (`test/security-policy.test.ts`).

## Extension conventions

### Module loading

- Import the package's own modules (`extensions/`, `lib/`) statically, never with a deferred `import()` or `require()`. Pi updates installed packages in place under running sessions, so a file loaded later can come from a newer version than the modules already in memory (`test/static-imports.test.ts`).

### UI

- Gate component factories (`setFooter`, factory widgets, custom components) on `ctx.mode === 'tui'`. `ctx.hasUI` is also true in RPC mode, where Pi ignores factories. Plain calls such as `notify` and `setStatus` need no gate.
- Test contexts mirror Pi's: when a context sets `hasUI`, it also sets `mode`.

### Tools

- Every tool declares `annotations`; with none, it falls back to the MCP defaults (possibly destructive). `test/security-policy.test.ts` checks the tools a default startup registers; a tool registered only under another condition (a mode, a setting, a trusted project) has its own annotation test. The hints match what the tool does (review, and the tool's own tests).
- A tool description states its output truncation limits, built from the constants that enforce them.
- A description's claims hold in every run mode: with and without a session file, in TUI, RPC and print mode.

### Public interface

- Tool names, parameters, settings keys and commands are a public interface: keep them unchanged, or declare the change breaking (review). A change to the tools, commands, shortcuts, settings keys or environment variables updates `test/fixtures/public-interface.json` with `UPDATE_PUBLIC_INTERFACE=1 npm test`, and the pull request calls it out, breaking or not (`test/public-interface.test.ts`). The snapshot holds the registrations made under every startup condition in `STARTUP_CONDITIONS` (`test/helpers/extensions.ts`); a registration that depends on another condition adds it there. Each startup condition loads the extensions in a fresh process, and shipped code calls no member through a computed name except on a `const` lookup table initialised with an object literal (`test/helpers/api-access.ts`). Settings are read only as `reader(pi.getSettings())` with a reader listed in that test, and the environment only in the forms `ENV_NAME` (`test/helpers/environment.ts`) describes, inside a function and never at module scope. Shipped code in `extensions/` and `lib/` is `.ts` only, so these checks read all of it (`test/helpers/sources.ts`).

### Dependencies

- `extensions/` and `lib/` import only `node:*` modules and the `peerDependencies` pi supplies; a new runtime dependency needs the owner's explicit consent. Dev dependencies are allowed; keep them minimal (`test/package-policy.test.ts`).
- No dependency has a high-severity advisory (`deps`).

### Tests and docs

- A behavior change has a test that fails without it (review), and `npm test` and `npm run typecheck` pass (`test`), also on the oldest supported pi and Node.js (`test-pi-floor`). Biome lint and format checks pass with `npm run lint` (`test`); `npm run check` runs the typecheck, lint and tests.
- Line, branch and function coverage of `extensions/` and `lib/` stay at or above the thresholds in the `test:coverage` script of `package.json` (`test`); every module there loads in the test run, so an untested one counts against them (`test/shipped-modules-load.test.ts`); a change that lowers a threshold states its reason in the pull request (review).
- Test file names and `describe`/`it` names name the behavior they cover, not a review round or phase (`test/test-file-names.test.ts`); a test that needs `waitFor` or `sleep` imports it from `test/helpers/wait.ts` and does not define its own under either name (`test/shared-wait-helpers.test.ts`).
- Tests never act on a repository that an inherited `GIT_DIR`, `GIT_WORK_TREE` or other `GIT_*` variable points to, as under `git rebase -x` or a git hook: the `test` and `test:coverage` scripts preload `test/helpers/isolate-git-environment.ts`, which deletes every `GIT_*` variable before any test runs, so git run by a test, a child process or shipped code finds only the repository a test made; a test that needs a git variable sets it itself (`test/test-suite-git-env-isolation.test.ts`).
- A Node child of a test process does not inherit the suite's coverage directory, so it writes no coverage file there and a kill during its exit cannot leave the empty coverage file that fails the `test:coverage` run: both scripts also preload `test/helpers/isolate-child-coverage.ts`, which deletes `NODE_V8_COVERAGE` before any test runs; code under the thresholds is covered by tests that run it in the test process (`test/test-suite-child-coverage.test.ts`).
- A new allowlist entry in `test/security-policy.test.ts` or `test/package-policy.test.ts`, a new `# zizmor: ignore`, a `no-release` label, or a weakened or deleted assertion carries a stated reason that holds (review).
- `README.md`, `docs/` and `skills/pi-fieldkit-help/SKILL.md` match the new behavior (review). They name every tool, command, shortcut and environment variable in the public-interface snapshot, list exactly the keys of each settings object in its Settings section, and name no command that neither this package nor pi provides (`test/docs-contract.test.ts`).

### Releases

- A user-visible change ships with a `version` bump and a `CHANGELOG.md` entry that describes the change as a user sees it; a breaking change says so. Pi shows "Extension Updates" only when both exist.
- A shipped change raises `version` and adds its `CHANGELOG.md` entry; `checkRelease` in `scripts/release-gate.ts` defines what counts as shipped and the entry's heading and order. A pull request whose base commit has no `package.json` is the first release: there is no version to raise, but `CHANGELOG.md` still needs the entry for its version (`test/release-gate.test.ts`, `test/release-gate-cli.test.ts`). When such a change is not user-visible, apply the `no-release` label instead and state the reason in the pull request (`release-gate`).
- Leave tags and releases to the workflow; never tag or create a release by hand. Once CI passes on `main`, `.github/workflows/release.yml` keeps a Release Drafter draft of merged pull requests, and on a version bump publishes it as `v<version>` with the changelog entry above them, grouped by the type in their titles (`.github/release-drafter.yml`). CI fails when the entry is missing. The same workflow repairs a skipped version: `scripts/release-backfill.ts` releases every older changelog version that has no release.

### Pull requests

Each rule names the check that enforces it; all must pass before merge, and the review rule before the push.

- The title is a Conventional Commits title that `checkPrTitle` in `scripts/pr-title.ts` accepts (`pr-title`).
- The release rules above hold (`release-gate`).
- Workflows pass actionlint and zizmor, and pin every action to a full commit SHA with its version in a comment (`workflow-lint`).
- The dependency rules above hold (`deps`, `test/package-policy.test.ts`).
- Before a push, an agent other than the author reviews the unpushed commits by following `.agents/skills/review-pr/SKILL.md` and reports its findings to the author locally; nothing is posted to GitHub. The author answers every finding with a fix or a reason before pushing, and a `blocking:` finding the reviewer still holds open waits for the owner's decision. Commits made after the review get reviewed before they are pushed. A pull request someone else pushed gets the same review, reported to the owner, before merge. Dependabot pull requests need only the checks (review).
- Every review thread is resolved before merge, and merges are squash-only (repository ruleset).
