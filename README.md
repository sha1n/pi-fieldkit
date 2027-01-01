# pi-fieldkit

Personal extensions for the [pi](https://pi.dev) coding agent, packaged as one pi package. The package also ships the `pi-fieldkit-help` skill, which points the agent at this reference when you ask about a feature.

## Extensions

| Extension | Description |
|---|---|
| [`collapse-tool-output`](#collapse-tool-output) | Adds `/collapse` (`ctrl+alt+c`), which switches collapsed tool rows between a minimal `<tool>: <argument>` line with a result summary and pi's own view, and stores the switch for sessions that use the same agent directory, from their next session start or `/reload` |
| [`context-usage`](#context-usage) | Tells the model how full its context window is, at every 10% step |
| [`footer`](#footer) | Replaces pi's footer with where the session works and a tree of the main session and its subagent runs, with their models and context use |
| [`paste-expand`](#paste-expand) | Expands collapsed `[paste #n …]` markers when you paste the same large text twice in a row |
| [`pr-status`](#pr-status) | Shows the current branch's PR in the footer, linked to the PR and marked by its status |
| [`prompt-search`](#prompt-search) | Adds `/prompts` (`ctrl+alt+r`), which searches your prompts from every saved session and puts the chosen one in the editor |
| [`search-tools`](#search-tools) | Enables pi's built-in `grep` and `find` tools in every session |
| [`subagents`](docs/subagents.md) | Adds `Agent`, `SendMessage` and `TaskStop` tools that run tasks in separate pi processes |
| [`web-search`](docs/web-search.md) | Adds a `WebSearch` tool backed by the session provider's native search (Anthropic, DeepSeek, Gemini, xAI API keys) or OpenAI web search on your ChatGPT plan |
| [`worker-notice`](#worker-notice) | Keeps the prompt you are typing out of the submission when Orca or Rex types a worker's notice into the editor |

### Settings location

An extension with settings reads its own object from `~/.pi/agent/settings.json`, or from a project's `.pi/settings.json`. Every key is optional.

```json
{
  "collapseToolOutput": { "style": "off" },
  "contextUsage": { "step": 5 },
  "promptSearch": { "shortcut": ["ctrl+alt+r", "f2"] }
}
```

### collapse-tool-output

Collapsed tool rows (pi's default view, before `ctrl+o` or a click expands them) follow one of two styles, for every tool: built-in, extension and MCP tools.

| Style | A collapsed row shows |
|---|---|
| `minimal` (default) | `<tool>: <argument>` while the call runs: the tool's name as pi knows it (such as `bash`, `Agent` or `mcp__server__tool`), then a one-line preview of its main argument, or the name alone when no argument qualifies. Once the call has completed, a second line follows: `✓` or `✗`, the result's line count (and image count), the duration when pi reports one, and the expand key. Both lines sit on the row's status background (running, success or error), without pi's blank padding lines above and below |
| `off` | What pi shows without this extension |

In `minimal` a collapsed row shows one argument: `command` for `bash`; `path` for `read`, `write`, `edit` and `ls`; `pattern` for `grep` and `find`, followed by ` in <path>` when a path is given; `description` for `Agent`; `query` for `WebSearch`; `message` for `SendMessage`; `task_id` for `TaskStop`; and `code` for `codemode`. For other tools, or when that argument is missing or blank, it shows the first non-blank string argument. An argument that starts with an escape sequence not ending within its first 800 characters counts as blank. The preview has complete escape sequences and control characters removed and ends where an escape sequence that does not end within the previewed text starts, whitespace runs and newlines collapsed to one space, is cut to 200 characters, and the row is cut to the terminal width; expand the row to see all arguments. Expanded rows render as pi renders them in both styles. The line count is the result's text lines, which can differ from what a tool's own renderer shows (`read`, `edit`).

- **Switch:** `/collapse minimal` or `/collapse off` sets a style; `/collapse` alone opens a picker in interactive mode, and in RPC mode reports the current style (print mode has no UI). `ctrl+alt+c` (the `shortcut` setting) toggles between `minimal` and `off`. Rows already on screen redraw at once.
- **Persistence:** a switch is stored in `<agent dir>/collapse-tool-output.json` (`~/.pi/agent/collapse-tool-output.json` by default) and applies to sessions that use the same agent directory from their next session start (`/new`, `/resume`, `/fork`) or `/reload`. Once stored, it takes precedence over the `style` setting; delete the file to return to the setting. The file is used only when it is a regular file, not a symbolic link, of at most 4 KiB (`MAX_STATE_FILE_BYTES`); otherwise the setting applies. If the file cannot be written, the switch still applies to the current session, with a one-line warning of at most 512 characters when the session has a UI (not in print mode).
- **Modes:** the styles apply only to interactive mode. In print and RPC mode tool renderers pass through unchanged.

Limits:

- **Images:** pi draws a result's inline images below the row itself, so they stay visible below a collapsed `minimal` row.
- **Frame:** the extension draws every defined tool's row itself. In `minimal`, a collapsed row is the extension's own lines, also for a tool that draws its own frame (such as `Agent`), whose collapsed view is replaced. In `off` and in expanded rows, the extension draws pi's tool-row frame (background and padding) so that it can draw collapsed rows without an empty result area. It follows pi 1.7.0's layout, and the package's tests compare `off` and expanded rows with pi's own rows; a later pi that changes its frame can make these rows differ slightly. A tool whose renderers draw nothing at all shows no row in `off`, where pi leaves one blank line. Clicking a drawn frame's padding lines toggles the row's expansion, also in `off`, where pi ignores clicks there.
- **Fallback rendering:** a tool with a definition but no renderer of its own is drawn like pi's generic call and output fallback, which this extension reimplements from pi 1.7.0, also in `off`. A tool pi has no definition for at all (such as an MCP tool before its server connects) passes through, so pi keeps its raw view, and no style applies to it. The fallback removes complete escape sequences as the `/agents` viewer does, so its text can differ from pi's for an unusual escape sequence, and reads a hidden image's size from the first 64 KiB of its base64 data, showing no size when it is not found there. A collapsed fallback preview shows at most 10 lines and 1024 characters of output, line breaks included; when the character limit cuts a line and no whole lines are hidden, it ends with `... (preview truncated, <expand key>)`.
- **HTML export:** pi's `/export` draws `bash`, `read`, `write`, `edit` and `ls` from its own HTML template, so these are unaffected. Other tools it renders through their renderers, and so through this extension, in both styles. It exports the call collapsed and as running: in `minimal` the call is exported as `<tool>: <argument>` with the same one-argument preview, and in `off` as pi's collapsed call. It renders the result both collapsed and expanded, and shows the collapsed view as a preview that expands on click when both are not blank and differ; otherwise it shows the expanded view directly. In `minimal` the preview is the summary line (without a duration, which export does not report), and the full result is shown on click: the tool's expanded view, or the generic text output for a tool without a result renderer; in `off` the preview is the result as pi shows it collapsed. When a tool's expanded view is blank, pi's template falls back to the result's text content, shown as an expandable preview of its first 10 lines, without the summary line. To keep call details in an export, switch to `off` before running `/export`.
- **Subagents viewer:** the `/agents` viewer draws a subagent's tool rows itself, so the styles do not apply there.

#### Settings

The `collapseToolOutput` object ([location](#settings-location)). Changes apply at the next session start or `/reload`. An unknown key is reported as a warning and ignored; the other keys still apply. An invalid value of a known key is reported as a warning, and that key's default is used. A stored style (see **Persistence**) still takes precedence over the `style` setting.

| Key | Default | Description |
|---|---|---|
| `style` | `"minimal"` | Style a session uses while no switch is stored (see Persistence): `minimal` or `off`. The names of earlier versions, `one-line`, `summary` and `result`, are still accepted and read as `minimal`; so are `one-line` and `summary` in the stored switch file, until the next switch rewrites it |
| `shortcut` | `"ctrl+alt+c"` | Key that toggles between the styles, or `null` for none. Uses pi's [key syntax](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/keybindings.md#key-syntax), written in ASCII in any letter case; any other value is reported as a warning and `ctrl+alt+c` is used |

Keys with `alt` need the terminal to send Option as Meta on macOS. A key removed from the setting stays bound until `/reload`, but does nothing.

### context-usage

Pi does not show the model how much of its context window it uses. This extension adds a short reading to the session after a turn, as a message the model sees and the chat does not show:

```text
[context-usage] 20% of 1.0M tokens. Informational; act only if your instructions set a context budget.
```

- **When:** at the first turn where pi knows the usage, so the model learns the window size early; then whenever usage rises into a 10% step above the highest step reported so far; and when the context window changes, for example after a model switch, which starts the count again. A jump over several steps in one turn adds one reading.
- **Drops:** a drop in usage, or a return to a step already reported, adds no reading. The model learns of a lower usage only from the next fresh reading: after a context window change, or after compaction at the first turn where pi knows the usage again.
- **Print mode:** in `pi -p`, only a turn with tool results gets a reading, because pi prints the answer only when it is the last message. A print run without tool results therefore adds no reading, also when it continues a session. A reading left out this way is added after the next turn that can get one, if it is still due.
- **State:** taken from the readings on the current branch, so it survives `/resume`, `/reload` and forks. A reading outside 0 to 200% (`MAX_READING_PERCENT`) or with an invalid context window is neither added nor read back.
- **Restored readings:** before each model call, a reading from the session file reaches the model only as the text rebuilt from its percentage and context window; one whose numbers are invalid is left out. Compaction and branch summarization run in pi without this step, so the summarizing model sees a reading's stored text.
- **Prompt cache:** readings are appended as new messages, and a restored reading that already holds its rebuilt text keeps it. A restored reading with other text is rewritten, and one with invalid numbers is dropped, which can invalidate the cached prompt prefix.

The extension only reports. Acting on the reading, such as handing off at a set percentage, is up to the model's instructions. It runs in every session, subagent sessions included.

#### Settings

The `contextUsage` object ([location](#settings-location)). Changes apply at the next session start or `/reload`. An invalid `step` falls back to the default and an unknown key is ignored; both are reported as warnings in modes with a UI.

| Key | Default | Description |
|---|---|---|
| `step` | `10` | Percentage points between readings, a positive number, or `"off"` for no readings |

### footer

```text
alpine/eng-4781-pr-5788  ⎇ ENG-4781-api-server-admission-list-deploy    my-session  ● PR #5788  ctrl+alt+down agents
 ◆ main               opus-4-1 • high  ↑1.2M ↓84k R12M W610k CH95.2%  (sub)                 142k/1.0M
 ├─● explore          haiku-4-5        Find footer layout tests               12 tools        38k/200k     42s
 ├─✓ explore          gpt-5-mini       Audit README footer section            done            64k/200k   1m05s
 └─○ general-purpose  sonnet-4-5       Update CHANGELOG                       queued                 –
```

- **Line 1, where:** the folder, from the repository name (`<repo>[/<worktree>][/<subdirectory>]`; a `~` path outside a repository), and the branch on the left; the session name, the `where:*` statuses and, while subagent rows are shown, the key that selects them (`ctrl+alt+down agents`; the agents panel key when no navigate key is bound, and nothing when neither is) on the right. While a row is selected, the keys that act on it are shown there instead.
- **Line 2, main session:** `◆ main` (only while subagent rows are shown under it), the provider (only with more than one), the model without a leading `claude-` (cut with `…` at 24 cells) in a theme color picked from its name, and the thinking level; then token totals (`↑` input, `↓` output, `R` cache read, `W` cache write, `CH` last cache hit rate), the cost (`(sub)` on a subscription), and `usage:*` statuses; at the right edge the context use as a chip ` <used>/<window> `, its background the theme's color for the threshold (`success` below 20%, `warning` from 20%, `error` from 50% of the window) and its text the terminal background, and a dim `?/<window>` before the first response.
- **Subagent rows:** with the [`subagents`](docs/subagents.md) extension loaded, the runs its agents widget would list follow as a tree under the main row, at most five and then `+<n> more`: the status mark, the agent type, the model (cut with `…` at 24 cells), the description, the status, the context use as the same chip (`–` before the subagent's first response), and the elapsed time. While rows are shown, line 1 ends with the hint described under line 1 when line 1 has room for it after the shrink steps below; the hint never takes room from the `where:*` statuses. The model, context and elapsed columns line up on every row; a context value wider than its column is cut with `…`.
- **Session entries:** a `session_info` name longer than 1024 characters, a usage record whose token counts or cost are not finite non-negative numbers, a usage that would make a total non-finite, and an entry that is not an object are skipped.
- **Branch:** read from the repository's `HEAD` when the footer mounts, when pi reports a branch change, and on a timer every second (`BRANCH_POLL_MS`) until the session shuts down; a `HEAD` that is not a regular file, or a `HEAD` or `.git` file over 4 KiB, shows no branch, and a `HEAD` that names no local branch shows `detached`. Pi's own footer data provider still reads these files to detect changes.
- **Other statuses** go before the session name on line 1, or on a final line after the tree when line 1 has no room for them.

If line 1 still does not fit after every shrink step below, its left side is cut with `…`, so the `where:*` statuses and any shortcut shown stay at the right edge at any width wider than they are.

When a line does not fit, its items shrink in this order until it does:

| Line | Order |
|---|---|
| 1 | Session name dropped; branch shortened in the middle (a `user/` prefix collapses to `…/` first, keeping the ticket ID); folder reduced to its last part |
| Tree | Provider dropped; context column narrowed to its widest value; descriptions cut with `…` down to 10 cells; status column dropped; elapsed column dropped; thinking level abbreviated; the main row's token totals and cost cut with `…`; the main row's thinking level, then the name column's padding, then the name column given up; any line still too wide cut with `…` at the width |

The PR and other `where:*` statuses, the context use, and the models have priority: the other cells give way before them. A context count wider than its 11-cell column is cut with `…` at any width. On a terminal too narrow for them, they are shortened or left out too.

#### Placing a status

An extension chooses where its status appears by the prefix of its `setStatus` key:

| Key | Placement |
|---|---|
| `where:<name>` | Line 1, at the right edge, after the session name |
| `usage:<name>` | Line 2, after the cost |
| anything else | Line 1 before the session name, or a final line after the tree when line 1 has no room |

Statuses with the same placement are ordered by key.

A status string keeps the colors of the theme it was built with. To have the footer redraw it in the current theme, emit on `pi.events` before each `setStatus` that sets it:

```typescript
pi.events.emit('footer:themed-status', { key, text, build: theme => label(theme) });
ctx.ui.setStatus(key, text);
```

While the status under `key` equals `text`, the footer shows `build(theme)` instead, so after a theme change it shows the new theme's colors. `build` runs during footer renders, possibly after the session that published it ended, so it must not read `ctx`. Any other status set under the key shows as set.

The footer replaces pi's built-in footer and any other footer extension. Load only one footer extension; with two, the last one loaded wins.

### paste-expand

Pi collapses a paste of more than 10 lines or 1000 characters into a marker such as `[paste #1 +42 lines]`. Paste the same text again right away and the second paste is not inserted; instead every paste marker in the editor is replaced by its full text, as in Claude Code.

- **Right away:** any other input between the two pastes, such as a keystroke, cancels the expansion, and the second paste is inserted as usual.
- **Undo:** the editor's undo key (`ctrl+-`) restores the markers.
- **Cursor:** moves to the end of the text.
- **Control characters:** the expanded editor text has control characters removed, except tabs and line breaks; a CRLF line break becomes LF.
- **Notice:** each expansion adds an `Expanded pasted text` line to the chat.

Pi has no API that reports whether it collapsed a paste, so the extension repeats pi's collapse rule. If a pi release changes that rule, a repeated paste may be inserted again instead of expanding the markers. `ctrl+g` (open in the external editor) always shows the expanded text. Interactive mode only.

### pr-status

Runs `gh pr view` for the branch checked out in the session's working directory and sets the `where:pr-status` status, which the `footer` extension shows at the right edge of its first line, in the current theme's colors. The label links to the PR with an OSC 8 hyperlink; terminals without OSC 8 support show the same label, unlinked.

| Label | Color | Meaning |
|---|---|---|
| `○ PR #n` | Grey | Draft |
| `◆ PR #n` | Purple, GitHub's merged color for the theme's light or dark appearance | Merged |
| `⊘ PR #n` | Red | Closed without merging |
| `✗ PR #n` | Red | A check failed or errored, changes were requested, or the branch has merge conflicts |
| `◐ PR #n` | Yellow | A check is pending, or a review is still required |
| `● PR #n` | Green | Open, all checks passed, and approved or no review required |

Red takes precedence over yellow. When a check ran more than once on the head commit, only its latest run counts, so a cancelled run that a later run superseded does not turn the label red. The label refreshes at session start, after every agent run, and every 60 seconds. It is hidden when the branch has no PR, when the directory is not a GitHub repository, or when `gh` is missing or not logged in.

Requirements: [GitHub CLI](https://cli.github.com) on `PATH`, logged in with `gh auth login`.

Only remotes on `github.com` or on a host `gh` is logged in to count. Like `gh`, it reads the logged-in hosts from `hosts.yml` in `GH_CONFIG_DIR`, else in `XDG_CONFIG_HOME/gh`, else (on Windows) in `AppData/GitHub CLI`, else in `~/.config/gh`; when `GH_HOST` is set and nonempty, that host alone counts. Remote detection, after the Git directory is found, stops at the first remote that counts, runs `ssh -G` for at most 8 SSH host aliases, ignores a remote whose decoded URL path exceeds 1024 characters, and names no repository once 10 seconds have elapsed; a `git` or `ssh` run already in flight keeps its own timeout.

The label is linked only when `gh` reports the PR's URL as exactly `https://<host>/<owner>/<repo>/pull/<n>` where the host, owner and repository together match one of the checkout's remotes (its host as written, or as `ssh -G` resolved its alias during detection) on a host that counts, and the label's PR number; otherwise it is shown unlinked. Checking the link starts no process, so the PR of an SSH remote whose alias detection did not resolve, or whose `ssh -G` failed, shows an unlinked label, as does a `gh repo set-default` repository that is not one of the remotes. An owner or repository of `.` or `..`, in the URL or a remote, is never linked.

The link is emitted unless stdout is not a terminal, `TERM` is unset or `dumb`, or the session runs in GNU screen outside tmux (`TERM` starts with `screen` and `TMUX` is unset or empty). Unlike pi's own hyperlink detection, it does not depend on recognizing the terminal, so it also works over SSH. Force it on or off with `PI_HYPERLINKS=1|0`; the `terminal.hyperlinks` setting does not apply to this label.

### prompt-search

`/prompts [query]`, or `ctrl+alt+r` (the `shortcut` setting) with an empty query, lists the prompts you sent in recent saved sessions on this machine, newest first, and filters them as you type. Each row shows the time, the project folder (at most 20 cells) and the prompt's first line; the time and folder give way at narrow widths so that 20 cells of the prompt stay visible where the width permits. A prompt whose text, after control characters and surrounding whitespace are removed, starts with `!` or `/` is marked `[cmd]`, since pi would run it as a shell or slash command when submitted; the check is syntactic, so a slash followed by a name that pi does not run is marked too. Control characters are removed from the folder and prompt shown; bidirectional and zero-width format characters are not removed. In text pasted into the query or given to `/prompts`, each line break or tab becomes one space and control characters are removed; pasted text also loses complete escape sequences. The query holds at most 1024 UTF-16 code units: a longer paste is cut, and a key or yank that would exceed the limit is ignored. Enter replaces the editor text with the full prompt; Esc closes without changing it. While the picker is open, pi reports itself as waiting for the user.

- **Matching:** a prompt matches when its text or its session's working directory contains every space-separated term, ignoring case, so `/prompts pi-fieldkit footer` finds footer prompts from that project. Only the first 32 terms in the first 1024 UTF-16 code units of the query are used, and only the first 65,536 UTF-16 code units of a prompt and of its working directory are searched, so a term that appears only later in a longer prompt does not match.
- **Scope:** every project folder under `~/.pi/agent/sessions/`. With a custom session directory (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting), only that directory, as in `/resume`.
- **Lookback:** the 200 most recently modified session files, modified in the last 90 days (the `maxSessions` and `maxDays` settings).
- **Skipped:** subagent sessions (stored below a session's own folder), prompts without text, copies of a prompt in forked or cloned sessions, and session lines longer than 1 MiB (a very large pasted prompt or expanded skill invocation).
- **History limits:** one scan reads at most 64 MiB of session files, newest first, and at most 16 MiB of any one file, lists at most 10,000 directory entries, and returns at most the newest 50,000 prompts holding 32 MiB of text. When a limit leaves prompts out, the title ends with `partial: history limit reached`, shortened to `partial` in a narrow terminal. Directory entries are listed in file-system order, so past that limit the newest sessions can be missed.
- **Memory:** between scans, the prompts of the newest session files are kept in memory, up to 50,000 prompts and 32 MiB of text; other files are read again on the next scan. While a scan runs, the prompts it has read are bounded only by the 64 MiB read limit.
- **Session headers:** a session whose header id is not a string is skipped; a header without an id, as in older sessions, is accepted.
- **Changed files:** a session file whose size, modification time or status-change time changed since it was cached is read again from its start.
- **Skills:** a skill invocation is listed as the `/skill:name args` you typed, not the expanded instructions pi stores.

The picker opens at once and fills in as session files are read, newest first; closing it stops the scan. Interactive mode only.

The default `ctrl+alt+r` does not conflict with pi's own keys. To open the picker with `ctrl+r` instead, set `"promptSearch": { "shortcut": "ctrl+r" }`. Pi binds `ctrl+r` to renaming a session in the `/resume` picker, so with that setting pi lists an extension shortcut conflict under `[Extension issues]` at startup; renaming in `/resume` still works.

#### Settings

The `promptSearch` object ([location](#settings-location)). Changes apply at the next session start or `/reload`. An invalid value or unknown key is reported as a warning, and the default is used.

| Key | Default | Description |
|---|---|---|
| `shortcut` | `"ctrl+alt+r"` | Key that opens the picker, a list of keys, or `null` (or `[]`) for none. Uses pi's [key syntax](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/keybindings.md#key-syntax) |
| `maxSessions` | `200` | Most recently modified session files searched, across all projects; a positive integer, or `null` for no limit |
| `maxDays` | `90` | Only session files modified within this many days are searched; a positive integer, or `null` for no limit |

Settings apply to every terminal, so to cover terminals that pass different keys through, list a key for each. Keys with `alt` need the terminal to send Option as Meta on macOS. A key removed from the setting stays bound until `/reload`, but does nothing.

### search-tools

Adds pi's built-in `grep` (ripgrep) and `find` (fd) tools to the active tools at every session start other than `/reload`, keeping the tools already active. A `/reload` keeps the current selection, so `grep` or `find` deactivated in the session stays inactive. Pi downloads `rg` and `fd` on first use when they are not on `PATH`.

A `--tools` list of plain names still limits the session to the tools it names, so `pi --tools read` runs without `grep` and `find`.

### worker-notice

Orca and Rex tell a coordinating session about its workers by typing a notice into the terminal and pressing Enter. Without this extension, a prompt you are still writing is submitted together with the notice, or run as a shell command when it starts with `!`. With it, pi submits the notice alone and your draft goes back into the editor.

- **Notices:** Rex's `[rex-worker] <event>: <title> (worker <pane>)` for the events `settled`, `blocked`, `error`, `gone` and `timeout`, and Orca's two `You have <n> … orchestration message(s)` notices, anywhere in the editor text. Several notices are submitted together, in order.
- **Submission:** pi handles its own Enter, so the notice normally steers a running agent, is queued or starts a turn like any prompt. A remapped submit key works too.
- **Orca Run wakeups:** Before a standalone wakeup starts or steers the model, the extension checks for unread mail with `orca orchestration check --peek --json`. It uses the notice's `--run run_<12 hex digits> --terminal term_<UUID>` only when the terminal matches `ORCA_TERMINAL_HANDLE` and the route is local. It never consumes or acknowledges mail. Only a confirmed empty inbox skips the wakeup. Mixed text, images, older delivery notices and Rex notices bypass this check.
- **Overlapping completions:** While the coordinator handles a notice, one more steering notice for the same Run can wait for the coordinator to finish, then check once more. This applies only when the peek shows normal-priority worker completions and nothing else. Other mail, including urgent messages, does not wait for the coordinator to finish.
- **On by default:** it has no settings; to turn it off, [filter the extension](#load-only-some-extensions) with `!extensions/worker-notice/index.ts`. Interactive mode only.

Limits:

- **Orca checks:** Each peek has a one-second deadline and a 128 KiB output cap. The wait for the coordinator is limited to 12 seconds. On timeout, error or uncertainty the notice goes through, so duplicates are still possible. The extension skips the check if `ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE`, `ORCA_REMOTE_PAIRING`, `ORCA_CLI_COMMAND` or `ORCA_DEV_REPO_ROOT` suggests a different destination or executable.
- **Visible notice:** the notice is visible in the editor until its Enter arrives.
- **Cursor:** moves to the end of the draft.
- **Collapsed pastes:** `[paste #n …]` markers in the draft come back as their full text.
- **Control characters:** when a notice is mixed with a draft, removed from both, except tabs and line breaks. A notice alone is submitted as typed.
- **Wording:** a notice is recognized by its exact wording. If an Orca or Rex release changes it, the notice is not recognized and is submitted merged with the draft again. A truncated notice is not recognized either and counts as part of the draft.
- **Quoted notices:** a prompt of your own that quotes a complete notice is split when you submit it: the rest stays in the editor. A literally identical standalone notice is indistinguishable from one Orca typed.
- **Dialogs:** when the notice is already in the editor and a dialog takes its Enter, the notice stays in the editor with the draft. When the notice is typed while a dialog or overlay has the focus, its keys and its Enter go to the dialog, as without this extension, and can confirm it; the draft is not touched.
- **Custom editors:** an extension that replaces pi's editor must clear it as soon as it handles Enter, as pi's editor does; otherwise the draft or the notice can be lost or repeated. The same can happen with another extension that changes the editor text on Enter.

## Installation

Requires pi 1.7.0 or later and Node.js 22.19 or later on the 22 line or 23.8 or later: pi requires 22.19, and 23.0–23.7 lack the `zlib.createZstdDecompress` API pi's HTTP client uses.

Install the package from git:

```sh
pi install git:github.com/sha1n/pi-fieldkit
```

Pin a tag or commit with `@<ref>`, for example `git:github.com/sha1n/pi-fieldkit@v0.1.0`. Pi clones a missing checkout on start but does not fetch an existing one; `pi update --extensions` fetches and resets it to the configured ref. Only temporary `-e` git sources are refreshed on each start and `/reload`.

Add `-l` to install into the current project's `.pi/settings.json` instead of `~/.pi/agent/settings.json`.

Then run `/reload` in a running session, or start pi.

### Load only some extensions

Replace the package entry in `~/.pi/agent/settings.json` with the object form and filter the extensions:

```json
{
  "packages": [
    {
      "source": "git:github.com/sha1n/pi-fieldkit",
      "extensions": ["!extensions/pr-status/index.ts"]
    }
  ]
}
```

`pi config` toggles each extension interactively.

### Uninstall

```sh
pi remove git:github.com/sha1n/pi-fieldkit
```

## Development

Install the working copy as a local package. Pi loads it in place, so `/reload` picks up edits:

```sh
pi install ~/code/pi-fieldkit
```

Try one extension for a single session without installing it:

```sh
pi -e ./extensions/pr-status
```

Run the tests (tested on Node.js 22.19.0 and 24.22.3):

```sh
npm test
```

CI also runs the suite on Node.js 22.19.0 against pi 1.7.0, installed from `ci/pi-floor/package-lock.json`. `ci/pi-floor/package.json` is a copy of `package.json` that pins the pi packages to 1.7.0 and overrides the vulnerable `cross-spawn` and `minimatch` versions pi 1.7.0 pins. `package.json` overrides a vulnerable `minimatch` that pi pins, for the development tree only; `test/package-policy.test.ts` fails once pi stops pinning it. CI's `npm audit` covers this repository's locked development trees, where `package.json` overrides `minimatch` to 11.0.10. A host's pi installation resolves its own dependencies, which this package's audit does not cover: pi 1.8.0 pins `minimatch` 11.0.9, which advisory GHSA-3924-r96c-gp9w affects. Keep `ci/pi-floor/package.json` in step (`test/package-policy.test.ts` checks it) and regenerate its lockfile with `npm install --package-lock-only` in that directory.

Typecheck `extensions/` and `lib/` against the pi versions pinned in `devDependencies`:

```sh
npm ci --ignore-scripts
npm run typecheck
```

CI installs with `--ignore-scripts` too: no dependency install script is needed.

Dependabot bumps the pi packages but not `typebox`, which must match the exact version `@earendil-works/pi-coding-agent` depends on. When a pi bump changes that version, set the `typebox` devDependency to it; CI fails while two copies are installed.

### Pull requests

CI runs these checks on every pull request to `main`:

| Check | Requires |
| --- | --- |
| `test` | The typecheck and the tests pass. |
| `pr-title` | The title is a [Conventional Commits](https://www.conventionalcommits.org/) title, such as `fix(footer): keep the label on one line`. |
| `release-gate` | A change under `extensions/`, `lib/` or `skills/` (the directory name in any ASCII letter case, or any top-level directory whose name has a non-ASCII character or a `~`; either end of a rename counts), or to a `package.json` field other than metadata, `scripts`, `devDependencies`, and `overrides` while the package declares no runtime dependencies, comes with a version bump and its changelog entry. A base commit without `package.json` is the first release: there is no version to raise, but the changelog still needs the entry for the head version. For a change that is not user-visible, apply the `no-release` label instead and state the reason. |
| `workflow-lint` | The workflows pass [actionlint](https://github.com/rhysd/actionlint) and [zizmor](https://docs.zizmor.sh/), and pin every action to a commit SHA. |
| `deps` | No dependency has a high-severity advisory. |

Run the first three locally with `npm test`, `npm run typecheck`, `PR_TITLE='<title>' node scripts/pr-title.ts` and `node scripts/release-gate.ts origin/main`.

A pull request merges by squash once the checks pass, CodeQL reports no high-severity alert, and every review thread is resolved. Coding agents maintain this repository: [AGENTS.md](AGENTS.md) is their entry point, [docs/engineering-standards.md](docs/engineering-standards.md) holds the rules they follow, including the security rules, and [`.agents/skills/review-pr/SKILL.md`](.agents/skills/review-pr/SKILL.md) is the local review a second agent performs before a push.

### Release

Bump `version` in `package.json` and add a `## [x.y.z] - YYYY-MM-DD` entry at the top of `CHANGELOG.md` in the same change. CI fails when the changelog has no entry for the package version. Print an entry with `node scripts/release-notes.ts [version]`. The release scripts read `CHANGELOG.md` (at most 1 MiB) and the checkout's `package.json` (at most 64 KiB) only as regular files, not through symbolic links, and stop otherwise.

After CI passes on `main`, the release workflow updates a draft release that lists the pull requests merged since the last release, grouped by their Conventional Commits type. When the package version has no release yet, it publishes the draft as release `vx.y.z` with tag `vx.y.z`, and puts the changelog entry above the pull requests. It publishes only when `gh` reports a draft or no release for the tag (`release not found`); any other answer or error fails the job.

A version in `CHANGELOG.md` that has no release gets one after the next CI pass on `main`: the workflow runs `scripts/release-backfill.ts`, which releases each such version with its changelog entry alone as notes, and creates a missing tag at the commit that set that version. An existing tag is released only when it points at that commit (annotated tags are peeled) and the tag exists on GitHub; otherwise the version is reported and not released. Preview what it would release with `node scripts/release-backfill.ts --dry-run`.

### Add an extension

- A single-file extension goes in `extensions/<name>.ts`.
- A multi-file extension goes in `extensions/<name>/index.ts`; pi loads only `index.ts` from each subdirectory, so helper modules beside it are not loaded as extensions.
- Import local modules with the `.ts` extension, for example `./status.ts`.
- Keep logic that needs no pi runtime in its own module and test it in `test/<name>.test.ts`.
- Pi supplies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, and `typebox`. List the ones you import in `peerDependencies` with `"*"`; never in `dependencies`, because a second copy bypasses pi's module mapping. Also pin each imported pi package, and `typebox`, at an exact version in `devDependencies`, so `npm run typecheck` resolves their types.
- Do not add other runtime packages: `extensions/` and `lib/` import only `node:*` modules and the packages above, and a new entry in `dependencies` needs the owner's explicit consent. Dev dependencies are allowed; keep them minimal. `test/package-policy.test.ts` enforces this.
- Document it in this README, or in `docs/<name>.md` when the reference is long, and add its row to the table in `skills/pi-fieldkit-help/SKILL.md`.

See the pi [extension](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) and [package](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) documentation.

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

[MIT](LICENSE)
