# Changelog

## [0.6.2] - 2027-01-01

### Fixed

- `worker-notice`: pi's TUI can skip a redundant local Orca Run wakeup before it reaches the model. It skips only on a confirmed empty inbox, without consuming or acknowledging mail. Draft handling is unchanged.

## [0.6.1] - 2026-12-23

### Fixed

- `context-usage`: `pi -p` prints the answer again; with the extension loaded it could print nothing and exit 0. In print mode only a turn with tool results now gets a reading, so a print run without tool results adds none, also when it continues a session. Other modes are unchanged.

## [0.6.0] - 2026-12-23

### Added

- `worker-notice`: when Orca or Rex types a worker's notice into the editor while you are writing a prompt, only the notice is submitted and your draft goes back into the editor, instead of both being submitted as one prompt (or run as a shell command when the draft starts with `!`). The cursor moves to the end of the draft, and collapsed pastes in it come back as their full text. On by default in interactive mode; filter `extensions/worker-notice/index.ts` to turn it off.

## [0.5.0] - 2026-12-11

### Added

- `subagents`: `ctrl+alt+down` (the new `navigateShortcut` setting) moves the keyboard selection from the prompt into the footer's subagent rows, without replacing the prompt. The selected row is marked `❯`; Up and Down move the selection, Enter opens the run's transcript and returns to the selection when it closes, `x` stops the run, `b` moves a foreground run to the background, and Esc, Up on the first row, or typing any other character returns to the prompt (the typed character is not entered). The footer's hint names this key while rows are shown, and the keys above while a row is selected. Without the footer extension loaded the key opens the agents panel. Set `"subagents": { "navigateShortcut": null }` to bind no key.

### Changed

- `subagents`: breaking: the agents panel opens with `ctrl+alt+a` by default instead of `alt+a`. To keep `alt+a`, set `"subagents": { "shortcut": "alt+a" }`.
- `prompt-search`: breaking: `/prompts` opens with `ctrl+alt+r` by default instead of `alt+r`. To keep `alt+r`, set `"promptSearch": { "shortcut": "alt+r" }`.
- `footer`: the main session row is labeled `◆ main` only while subagent rows are shown under it; without them the row starts with the model.
- Every default shortcut of the package now uses `ctrl+alt` (`ctrl+alt+a`, `ctrl+alt+down`, `ctrl+alt+r`, `ctrl+alt+c`), none of which pi binds.

## [0.4.21] - 2026-12-09

### Fixed

- CI: the test deadline wrapper signals the test command's process group only while the command has not exited. A SIGINT, SIGTERM or SIGHUP it receives is forwarded to the group once and followed by SIGKILL when the command has not exited 5000 ms later. Behavior change: after the command exits, processes it left behind are no longer killed. CI installs dependencies with `npm ci --ignore-scripts`, so no install script runs.
- Development: the lock files resolve `standardwebhooks` 1.4.2, which drops the `@stablelib/ed25519` development dependency that a moderate advisory (GHSA-x3ff-w252-2g7j) affects. The README and engineering standards state that CI's dependency audit covers this repository's development tree, not the dependencies a host's pi installation resolves. The security policy checks scope each exemption to a call site with an exact count, and prohibit aliasing the global object and loading modules by a computed specifier, and allow `process` and `pi` only by named member or destructuring (and `pi` as a call argument); the package policy also rejects root `prepublishOnly`, `publish` and `postpublish` scripts.

## [0.4.20] - 2026-12-09

### Fixed

- `subagents`: a foreground `Agent`, `SendMessage` or `TaskStop` result starts, after `TaskStop`'s status line, with a line naming the agent id and type and puts the subagent's answer, or its failure reason, last message and stderr tail, in one `<result>` element with `&`, `<` and `>` written as `&amp;`, `&lt;` and `&gt;`, before the `agent_id` line. Behavior change: the model-facing text of a foreground result has this new format; the `Agent`, `SendMessage` and `TaskStop` tool rows show the subagent's text as written, without that line or the element's markers. A truncated result or notification of a run without a session file says the full output is not available instead of naming an empty path, and such a notification has no `<transcript>` element. The expanded `Agent`, `SendMessage` and `TaskStop` tool rows and the transcript viewer link only `https:` URLs; other Markdown links are drawn as their label.

## [0.4.19] - 2026-12-09

### Fixed

- `web-search`: the OpenAI route sends the OpenAI credential only to `https://api.openai.com/v1`. When pi's `openai` provider, the configured `webSearch.model` or the resolved credential has another base URL, the search fails with a `config` error and the credential is not sent; the provider and model checks run before the credential is resolved. Behavior change: a gateway or proxy base URL configured for `openai` now makes the OpenAI route fail with a `config` error instead of sending to `api.openai.com`, and a Pi without `getProvider` on its model registry fails the same way.

## [0.4.18] - 2026-12-09

### Fixed

- `web-search`: the progress update shows the query as one line without control characters, cut at 200 characters, and an unknown `webSearch` settings key is named on one line, cut at 64 characters. Each domain filter entry must be a hostname or an `http(s)` URL of a host and an optional path; it is sent as its lowercase ASCII hostname (internationalized names in punycode, one trailing dot removed), and any other entry, or a filter of more than 100 entries, is an `input` error with fixed text, raised before any credential lookup or request. The tool description names the progress and settings-key cuts. An error body is read into a buffer of at most 64 KiB owned by the tool.

## [0.4.17] - 2026-12-09

### Fixed

- Release tooling: the release gate reads changed paths exactly as Git stores them, counts both ends of a rename and counts `extensions/`, `lib/` and `skills/` in any ASCII letter case, and any top-level directory whose name has a non-ASCII character or a `~`, as shipped. The backfill releases an existing tag only when it points at the commit that first set its version, and requires the tag to exist on GitHub. The release scripts read `CHANGELOG.md` (at most 1 MiB) and the checkout's `package.json` (at most 64 KiB) only as regular files. Their diagnostics show untrusted values on one line without control characters, each cut to 500 characters. The release workflow publishes only when `gh` reports a draft or no release for the version, and fails on any other lookup result.

## [0.4.16] - 2026-12-09

### Fixed

- `prompt-search`: in text pasted into the `/prompts` query or given to `/prompts`, each line break or tab becomes one space and control characters are removed; pasted text also loses complete escape sequences. The query holds at most 1024 UTF-16 code units, whether typed, pasted or given to `/prompts`: a longer paste is cut, and a key that would exceed the limit is ignored, and a yank that would exceed it is undone, which moves the cursor to the end; Undo does not restore a query over the limit.
- `paste-expand`: the expanded editor text has control characters removed, except tabs and line breaks; a CRLF line break becomes LF.
- `collapse-tool-output`: the generic output fallback and the `minimal` summary remove escape sequences in time linear in the text's length, as the `/agents` viewer does, and count and preview the lines of a large result without splitting all of it. The collapsed fallback preview shows at most 1024 characters of output, marking a cut line with `... (preview truncated, …)` when no whole lines are hidden. For a final result, the cleaned text and its line and image counts are computed once and reused when the row redraws, until the result's content changes; a partial result is recomputed on every render. Hidden images below the collapsed preview are counted without reading their size, and a hidden image's size is read from the first 64 KiB of its base64 data. The warning shown when the style cannot be stored is one line of at most 512 characters.

## [0.4.15] - 2026-12-09

### Fixed

- `prompt-search`: a `/prompts` scan reads at most 64 MiB of session files, newest first, and 16 MiB of any one file, lists at most 10,000 directory entries, and returns at most the newest 50,000 prompts holding 32 MiB of text; when a limit leaves prompts out, the picker title says `partial: history limit reached`, or `partial` in a narrow terminal. Between scans, only the prompts of the newest session files, up to 50,000 prompts and 32 MiB of text, stay cached. The picker uses at most 32 terms from the first 1024 UTF-16 code units of a query and searches only the first 65,536 UTF-16 code units of a prompt and of its working directory, so a term that appears only later in a longer prompt no longer matches. It lowercases and searches at most 1 MiB of text per event-loop turn, or one prompt, charging the work before doing it, and lowercases a shared working directory once. A session whose header id is present but not a string is skipped; a header without an id, as in older sessions, is still accepted. Cached prompts are reused only while the file's size, modification time and status-change time are unchanged; otherwise the file is read again once from its start. Rows show the project folder on one line, cap it at 20 cells and keep 20 cells of the prompt visible where the width permits, and a prompt whose trimmed text starts with `!` or `/` is marked `[cmd]` (a syntactic check that also marks names pi does not run).

## [0.4.14] - 2026-12-09

### Fixed

- `pr-status`: remote URLs, `.git` files and `hosts.yml` are parsed in time linear in their size, and a remote whose decoded URL path exceeds 1024 characters names no repository. Remote detection, after the Git directory is found, stops at the first remote on a host `gh` knows, runs `ssh -G` for at most 8 SSH host aliases, and names no repository once 10 seconds have elapsed; a run already in flight keeps its own timeout. The label is linked only when `gh` reports the PR's URL as exactly `https://<host>/<owner>/<repo>/pull/<n>` where the host, owner and repository together match one of the checkout's remotes on a host `gh` knows, with the remote's host as written or as `ssh -G` resolved its alias during detection, and the label's PR number; otherwise it is shown unlinked, including for an SSH remote whose alias was not resolved during detection or whose lookup failed, and for a `gh repo set-default` repository that is not a remote. An owner or repository of `.` or `..`, in the URL or a remote, is never linked.
- `footer`: a session name longer than 1024 characters, a usage record whose counts or cost are not finite non-negative numbers, a usage that would make a total non-finite, and a session entry that is not an object are skipped instead of breaking the footer or showing non-finite totals, and the cache-hit rate stays finite.

## [0.4.13] - 2026-12-09

### Fixed

- `context-usage`: before each model call, a reading restored from the session file reaches the model only as the text rebuilt from its percentage and context window, and a reading whose numbers are invalid is left out. Readings that already hold their rebuilt text are passed on unchanged.
- `footer`: the branch is read by the footer itself from `HEAD`, through a `.git` file for a linked worktree, only from a regular file of at most 4 KiB opened without blocking; otherwise no branch is shown. The footer reads the branch at mount, on Pi's branch-change notice and on a timer every second until the footer is disposed or the session shuts down. It no longer runs `git` for a reftable `HEAD` and shows `detached` there.

## [0.4.12] - 2026-12-09

### Fixed

- `subagents`: an agent definition whose `model` is longer than 256 characters or has a leading `-`, whitespace or control characters, or whose `tools` or `disallowedTools` entries contain control characters, no longer loads and is reported as invalid; choose a valid value, or remove `model` to use the main session's model. A `thinking` string that is not exactly one of Pi's thinking levels is no longer passed to Pi: the definition loads with a warning, shown at startup and under "Definition warnings" in `/agents list` and counted in the `/agents reload` message, and the subagent starts without `--thinking`, so Pi's own fallback applies (such as the saved session level or the default thinking setting). Earlier, Pi ignored such a value with a warning and applied the same fallback, except that a value with a NUL character kept the subagent from starting. A `thinking` value that is not a string, or is empty, is reported as invalid as before. A subagent does not start when its model, provider or thinking level begins with `-`, or when its definition lists a tool name that breaks these rules. Definition frontmatter is parsed in time linear in its size, and a warning that quotes text from a definition file shows it on one line without control characters, cut to 256 bytes.

## [0.4.11] - 2026-12-09

### Fixed

- `subagents`: ended runs keep at most 8 MiB of published output in memory together; beyond it the oldest ended runs' output, including their stderr tail and failure reason, is released and their result reads `[output released from memory]`, while the runs keep their status, stay listed, and those with a session file can still be resumed. A subagent transcript keeps only stop reasons pi defines, and no stop reason or error message once its run ended. A restored turn count that is not a safe non-negative integer is restored as 0, a restored start or end time outside 0 to 5 minutes past the restore is dropped, a run whose end time lies after the current time is not listed as recently ended, and a restored turn cap that is not a safe positive integer is dropped; a resumed run uses the lower of its restored turn cap and its definition's current `maxTurns`. The transcript viewer releases what it built for messages a running subagent no longer holds and the earlier messages it read for a run once that run ends, keeps a running subagent's earlier messages up to 64 MiB, and caches loaded transcripts of ended runs up to 64 MiB of session file bytes as well as 8 runs.

## [0.4.10] - 2026-12-09

### Fixed

- `subagents`: a restored subagent notification is drawn only when its details have the shape the extension writes; otherwise it is drawn as `Subagent notification (details unavailable)`. Its result is drawn only when the stored content is within the display limit and has the expected result markers, otherwise `(result unavailable)` is drawn, and its type and description are drawn on one bounded line without terminal control sequences. The `shortcut` setting must be an ASCII Pi key id or `null`; any other value is reported as a warning and the default `alt+a` is used, and the shortcut drawn in hints carries no terminal control sequences.
- `collapse-tool-output`: a `shortcut` setting with a character outside ASCII, which earlier versions could accept, is now reported as a warning and the default `ctrl+alt+c` is used.

## [0.4.9] - 2026-12-09

### Fixed

- `subagents`: a subagent session file path belongs to the first run of the main session that records or reports it; restored records are compared by path, reports of one path are decided in the order they arrive, a report not checked before its run attempt ends is dropped, and a reported file not written yet is kept by its path alone. The transcript viewer and `SendMessage` refuse, before reading it, a session file whose path another run holds or whose device and inode another run was resumed on, and they refuse a session file with more than one hard link or reached through a symbolic link below the subagent session directory; such a symlinked session file, which earlier versions resumed and showed, is no longer resumed by `SendMessage` or shown by the transcript viewer. An existing subagent session or prompt directory that is not owned by the current user, or that has group or other permission bits, is refused instead of used; the temporary prompt directory of a session without a session file is checked again before each prompt file. A run's prompt file and the temporary prompt directory are removed only while their device, inode and, where the platform reports one, birth time (for a written file also its change time) still match what was recorded.

## [0.4.8] - 2026-12-09

### Fixed

- `subagents`: the live transcript does not keep a message, tool arguments, result or usage that a subagent event nests deeper than 64 levels or that cannot be measured. The event's turn, stop reason, tool and compaction state still take effect, and its usage totals, bounded assistant and error text, and a tool result's text, cut to 512 KiB, are kept. The transcript viewer can read such a message back from the subagent's session file, when the run has one and the message is found there by its anchors; a message pi does not persist as a session entry cannot be read back. Before the viewer hands a message, tool arguments or a tool result to pi's renderers, any part nested deeper than 64 levels is replaced by `[too deeply nested]`; the renderers may not show every argument or detail field. An extension error that is not a string is recorded as `[non-string error]`.

## [0.4.7] - 2026-12-09

### Fixed

- `subagents`: an `Agent` prompt or `SendMessage` message over 1 MiB is refused; the parent's write buffer for a subagent's stdin is capped at 8 MiB, and a subagent whose stdin emits no drain event within 30 seconds of a write reporting backpressure is stopped; unknown model and agent id errors echo the value on one line, cut; and an error a subagent reports is labelled as a subagent RPC error.

## [0.4.6] - 2026-12-09

### Fixed

- `subagents`: a running subagent that sends no event for 30 minutes, outside its pending dialogs, is stopped; a malformed response from a subagent fails its request instead of being taken as an answer, a subagent's error text is cut to 16 KiB, and the error messages of a failed `Agent` start, `SendMessage` send or resume, and `TaskStop` stop are cut to 16 KiB and 500 lines.

## [0.4.5] - 2026-12-09

### Fixed

- `subagents`: the transcript viewer and `SendMessage` refuse a session file whose current branch is not a valid entry tree, with "the session file holds an invalid entry tree".
- `context-usage`: a reading outside 0 to 200% or with an invalid context window is neither added nor read back, and reading back the current branch stops at an invalid or repeated parent id.

## [0.4.4] - 2026-12-09

### Fixed

- `subagents`: the transcript viewer removes control characters from tool result text, draws no terminal images, and shows a transcript tool's path without a hyperlink.

## [0.4.3] - 2026-12-09

### Fixed

- `web-search`: a search keeps the session model, credential, endpoint and rates it started with; the OpenAI route sends an OpenAI credential only when it is an API key or the ChatGPT login; a provider `baseUrl` with a query or fragment is refused and the endpoint stays on its origin; the OpenAI key is trimmed before it is sent; a failed credential lookup is reported as an `auth` error without the lookup's own text.

## [0.4.2] - 2026-12-09

### Fixed

- `subagents`: a model override that Pi could resolve to a different catalog entry, one differing only by case, is refused, including entries of providers without credentials; a model whose provider or id has leading or trailing whitespace is refused too.

## [0.4.1] - 2026-12-09

### Fixed

- `subagents`: a resumed run is refused unless its session belongs to the main session's project.

## [0.4.0] - 2026-12-08

### Fixed

- `subagents`: a subagent gets the tools, such as MCP tools with the default `codemode` exposure, that the main session calls through `codemode` or `tool_search` without having them active, when its own tools keep `codemode` or `tool_search`. It still gets no tool the main session cannot call.

### Changed

- `subagents`: breaking for agent definitions that use MCP tools: a subagent of a main session that trusts the project without a trust decision on record (a saved decision or `--approve`), such as pi's default or a "this session only" choice, gets no MCP tools, including active ones, since it does not read the project's `.pi/mcp.json` and an MCP tool name could reach a different server. Save a trust decision, or start pi with `--approve`, to give subagents MCP tools.
- `subagents`: breaking for agent definitions that use MCP resource tools: a subagent no longer gets the MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`), since they read every enabled, non-hidden MCP server offering resources in the subagent, including one the main session could not reach.
- `subagents`: a subagent with no MCP tool always starts with pi's built-in MCP support disabled (`--no-mcp`), including one started with no tools at all.
- `subagents`: breaking for agent definitions that use colliding MCP tool names: a subagent no longer gets an MCP tool whose name collides with another MCP tool's, such as servers `a` with tool `b__c` and `a__b` with tool `c`: the server that connects first keeps the plain name, so it could reach the other tool in the subagent. Its names with pi's 8-character suffix, and any suffixed sibling chained from one of them, are withheld too, since a server's literal tool name can equal one of them. This removes tools earlier definitions could use, active `direct` tools included. A suffixed name whose plain name is not listed in the main session is passed only when it clears the same check, which also withholds it when another name shares the first 55 characters of its plain name or is suffixed from its own, and satisfies the normal tool selection.
- `subagents`: a subagent whose `--tools` and `--exclude-tools` values together exceed 24 KiB of UTF-8 fails to start with an error that says so, since a long command line can outgrow what the operating system accepts. Narrow whichever list is long: the agent definition's `tools` or `disallowedTools` field, or the MCP tools exposed to the main session.

## [0.3.0] - 2026-12-08

### Changed

- `prompt-search`: breaking: `/prompts` now opens with `alt+r` by default instead of `ctrl+r`, which pi binds to renaming a session in `/resume` and which made pi report an extension shortcut conflict at startup. To keep `ctrl+r`, set `"promptSearch": { "shortcut": "ctrl+r" }`; pi then reports the conflict again.

## [0.2.0] - 2026-12-05

### Changed

- `footer`, `subagents`: the context reading `<used>/<window>` is drawn as a chip, its background the theme's color for the context threshold, instead of a colored used count and a dim window.

## [0.1.1] - 2026-12-05

### Fixed

- `collapse-tool-output`: a collapsed tool call or summary line cut to the terminal width keeps the row's background on its `...` and the cells after it.

## [0.1.0] - 2026-12-05

### Added

- Initial release of pi-fieldkit, a pi package of extensions for the pi coding agent:
  - `collapse-tool-output`: `/collapse` (`ctrl+alt+c`) switches collapsed tool rows between a minimal `<tool>: <argument>` line and pi's own view.
  - `context-usage`: tells the model how full its context window is, at every 10% step.
  - `footer`: replaces pi's footer with the session's location and a tree of the main session and its subagent runs.
  - `paste-expand`: expands collapsed `[paste #n …]` markers when the same large text is pasted twice in a row.
  - `pr-status`: shows the current branch's pull request in the footer, linked and marked by its status.
  - `prompt-search`: `/prompts` (`ctrl+r`) searches the prompts of recent saved sessions (by default the 200 most recently modified in the last 90 days) and puts the chosen one in the editor.
  - `search-tools`: enables pi's built-in `grep` and `find` tools in every session.
  - `subagents`: `Agent`, `SendMessage` and `TaskStop` tools that run tasks in separate pi processes, with the `/agents` panel.
  - `web-search`: a `WebSearch` tool backed by the session provider's native search or OpenAI web search on a ChatGPT plan.
- The `pi-fieldkit-help` skill, which points the agent at the reference for a feature.
