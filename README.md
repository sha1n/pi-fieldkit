# pi-fieldkit

Personal extensions for the [pi](https://pi.dev) coding agent, packaged as one pi package. The package also ships the `pi-fieldkit-help` skill, which points the agent at this reference when you ask about a feature.

## Extensions

| Extension | Description |
|---|---|
| [`context-usage`](#context-usage) | Tells the model how full its context window is, at every 10% step |
| [`paste-expand`](#paste-expand) | Expands collapsed `[paste #n …]` markers when you paste the same large text twice in a row |
| [`pr-status`](#pr-status) | Shows the current branch's PR in the footer, linked to the PR and marked by its status |
| [`prompt-search`](#prompt-search) | Adds `/prompts` (`ctrl+r`), which searches your prompts from every saved session and puts the chosen one in the editor |
| [`search-tools`](#search-tools) | Enables pi's built-in `grep` and `find` tools in every session |
| [`subagents`](docs/subagents.md) | Adds `Agent`, `SendMessage` and `TaskStop` tools that run tasks in separate pi processes |
| [`web-search`](docs/web-search.md) | Adds a `WebSearch` tool backed by the session provider's native search (Anthropic, DeepSeek, Gemini, xAI API keys) or OpenAI web search on your ChatGPT plan |

### Settings location

An extension with settings reads its own object from `~/.pi/agent/settings.json`, or from a project's `.pi/settings.json`. Every key is optional.

```json
{
  "contextUsage": { "step": 5 },
  "promptSearch": { "shortcut": ["ctrl+r", "f2"] }
}
```

### context-usage

Pi does not show the model how much of its context window it uses. This extension adds a short reading to the session after a turn, as a message the model sees and the chat does not show:

```text
[context-usage] 20% of 1.0M tokens. Informational; act only if your instructions set a context budget.
```

- **When:** at the first turn where pi knows the usage, so the model learns the window size early; then whenever usage rises into a 10% step above the highest step reported so far; and when the context window changes, for example after a model switch, which starts the count again. A jump over several steps in one turn adds one reading.
- **Drops:** a drop in usage, or a return to a step already reported, adds no reading. The model learns of a lower usage only from the next fresh reading: after a context window change, or after compaction at the first turn where pi knows the usage again.
- **State:** taken from the readings on the current branch, so it survives `/resume`, `/reload` and forks.
- **Prompt cache:** readings are appended as new messages; earlier context is never changed.

The extension only reports. Acting on the reading, such as handing off at a set percentage, is up to the model's instructions. It runs in every session, subagent sessions included.

#### Settings

The `contextUsage` object ([location](#settings-location)). Changes apply at the next session start or `/reload`. An invalid `step` falls back to the default and an unknown key is ignored; both are reported as warnings in modes with a UI.

| Key | Default | Description |
|---|---|---|
| `step` | `10` | Percentage points between readings, a positive number, or `"off"` for no readings |

### paste-expand

Pi collapses a paste of more than 10 lines or 1000 characters into a marker such as `[paste #1 +42 lines]`. Paste the same text again right away and the second paste is not inserted; instead every paste marker in the editor is replaced by its full text, as in Claude Code.

- **Right away:** any other input between the two pastes, such as a keystroke, cancels the expansion, and the second paste is inserted as usual.
- **Undo:** the editor's undo key (`ctrl+-`) restores the markers.
- **Cursor:** moves to the end of the text.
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

Only remotes on `github.com` or on a host `gh` is logged in to count. Like `gh`, it reads the logged-in hosts from `hosts.yml` in `GH_CONFIG_DIR`, else in `XDG_CONFIG_HOME/gh`, else (on Windows) in `AppData/GitHub CLI`, else in `~/.config/gh`; when `GH_HOST` is set and nonempty, that host alone counts.

The link is emitted unless stdout is not a terminal, `TERM` is unset or `dumb`, or the session runs in GNU screen outside tmux (`TERM` starts with `screen` and `TMUX` is unset or empty). Unlike pi's own hyperlink detection, it does not depend on recognizing the terminal, so it also works over SSH. Force it on or off with `PI_HYPERLINKS=1|0`; the `terminal.hyperlinks` setting does not apply to this label.

### prompt-search

`/prompts [query]`, or `ctrl+r` (the `shortcut` setting) with an empty query, lists the prompts you sent in recent saved sessions on this machine, newest first, and filters them as you type. Each row shows the time, the project folder and the prompt's first line. Enter replaces the editor text with the full prompt; Esc closes without changing it. While the picker is open, pi reports itself as waiting for the user.

- **Matching:** a prompt matches when its text or its session's working directory contains every space-separated term, ignoring case, so `/prompts pi-fieldkit footer` finds footer prompts from that project.
- **Scope:** every project folder under `~/.pi/agent/sessions/`. With a custom session directory (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting), only that directory, as in `/resume`.
- **Lookback:** the 200 most recently modified session files, modified in the last 90 days (the `maxSessions` and `maxDays` settings).
- **Skipped:** subagent sessions (stored below a session's own folder), prompts without text, copies of a prompt in forked or cloned sessions, and session lines longer than 1 MiB (a very large pasted prompt or expanded skill invocation).
- **Skills:** a skill invocation is listed as the `/skill:name args` you typed, not the expanded instructions pi stores.

The picker opens at once and fills in as session files are read, newest first; closing it stops the scan. Interactive mode only.

Pi also binds `ctrl+r` to renaming a session in the `/resume` picker, so while `ctrl+r` is configured it lists an extension shortcut conflict under `[Extension issues]` at startup. Renaming in `/resume` still works.

#### Settings

The `promptSearch` object ([location](#settings-location)). Changes apply at the next session start or `/reload`. An invalid value or unknown key is reported as a warning, and the default is used.

| Key | Default | Description |
|---|---|---|
| `shortcut` | `"ctrl+r"` | Key that opens the picker, a list of keys, or `null` (or `[]`) for none. Uses pi's [key syntax](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/keybindings.md#key-syntax) |
| `maxSessions` | `200` | Most recently modified session files searched, across all projects; a positive integer, or `null` for no limit |
| `maxDays` | `90` | Only session files modified within this many days are searched; a positive integer, or `null` for no limit |

Settings apply to every terminal, so to cover terminals that pass different keys through, list a key for each. Keys with `alt` need the terminal to send Option as Meta on macOS. A key removed from the setting stays bound until `/reload`, but does nothing.

### search-tools

Adds pi's built-in `grep` (ripgrep) and `find` (fd) tools to the active tools at every session start other than `/reload`, keeping the tools already active. A `/reload` keeps the current selection, so `grep` or `find` deactivated in the session stays inactive. Pi downloads `rg` and `fd` on first use when they are not on `PATH`.

A `--tools` list of plain names still limits the session to the tools it names, so `pi --tools read` runs without `grep` and `find`.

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

CI also runs the suite on Node.js 22.19.0 against pi 1.7.0, installed from `ci/pi-floor/package-lock.json`. `ci/pi-floor/package.json` is a copy of `package.json` that pins the pi packages to 1.7.0 and overrides the vulnerable `cross-spawn` and `minimatch` versions pi 1.7.0 pins; keep it in step (`test/package-policy.test.ts` checks it) and regenerate its lockfile with `npm install --package-lock-only` in that directory.

Typecheck `extensions/` and `lib/` against the pi versions pinned in `devDependencies`:

```sh
npm ci
npm run typecheck
```

Dependabot bumps the pi packages but not `typebox`, which must match the exact version `@earendil-works/pi-coding-agent` depends on. When a pi bump changes that version, set the `typebox` devDependency to it; CI fails while two copies are installed.

### Pull requests

CI runs these checks on every pull request to `main`:

| Check | Requires |
| --- | --- |
| `test` | The typecheck and the tests pass. |
| `pr-title` | The title is a [Conventional Commits](https://www.conventionalcommits.org/) title, such as `fix(footer): keep the label on one line`. |
| `release-gate` | A change under `extensions/`, `lib/` or `skills/`, or to a `package.json` field other than metadata, `scripts` and `devDependencies`, comes with a version bump and its changelog entry. A base commit without `package.json` is the first release: there is no version to raise, but the changelog still needs the entry for the head version. For a change that is not user-visible, apply the `no-release` label instead and state the reason. |
| `workflow-lint` | The workflows pass [actionlint](https://github.com/rhysd/actionlint) and [zizmor](https://docs.zizmor.sh/), and pin every action to a commit SHA. |
| `deps` | No dependency has a high-severity advisory. |

Run the first three locally with `npm test`, `npm run typecheck`, `PR_TITLE='<title>' node scripts/pr-title.ts` and `node scripts/release-gate.ts origin/main`.

A pull request merges by squash once the checks pass, CodeQL reports no high-severity alert, and every review thread is resolved. Coding agents maintain this repository: [AGENTS.md](AGENTS.md) is their entry point, [docs/engineering-standards.md](docs/engineering-standards.md) holds the rules they follow, including the security rules, and [`.agents/skills/review-pr/SKILL.md`](.agents/skills/review-pr/SKILL.md) is the local review a second agent performs before a push.

### Release

Bump `version` in `package.json` and add a `## [x.y.z] - YYYY-MM-DD` entry at the top of `CHANGELOG.md` in the same change. CI fails when the changelog has no entry for the package version. Print an entry with `node scripts/release-notes.ts [version]`.

After CI passes on `main`, the release workflow updates a draft release that lists the pull requests merged since the last release, grouped by their Conventional Commits type. When the package version has no release yet, it publishes the draft as release `vx.y.z` with tag `vx.y.z`, and puts the changelog entry above the pull requests.

A version in `CHANGELOG.md` that has no release gets one after the next CI pass on `main`: the workflow runs `scripts/release-backfill.ts`, which releases each such version with its changelog entry alone as notes, and creates a missing tag at the commit that set that version. Preview what it would release with `node scripts/release-backfill.ts --dry-run`.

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
