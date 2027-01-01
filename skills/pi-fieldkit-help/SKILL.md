---
name: pi-fieldkit-help
description: Explain, configure, or troubleshoot the features the sha1n/pi-fieldkit package adds to pi — the footer, its tree of subagent runs, and its PR label, `[context-usage]` readings, paste expansion, `/prompts` (ctrl+alt+r), collapsed tool output (`/collapse`, ctrl+alt+c), `grep`/`find` availability, subagents (`Agent`, `SendMessage`, `TaskStop`, `/agents`, agent definitions), `WebSearch` (`/websearch`), and worker notices (redundant Orca wakeups and prompt draft preservation for Orca and Rex). Use when the user asks how one of these behaves, how to change or turn it off, why it is missing or failing, or how to install, update, or filter the package.
---

# pi-fieldkit help

Answer from the reference for the feature in question; read only that row. Paths are relative to this skill's directory.

| Feature | Reference |
|---|---|
| Collapsed tool rows, `/collapse`, `ctrl+alt+c` | `../../README.md`, section `collapse-tool-output` |
| `[context-usage]` readings | `../../README.md`, section `context-usage` |
| Footer lines and subagent rows, what shrinks, where a status appears | `../../README.md`, section `footer` |
| PR label, its symbol and color | `../../README.md`, section `pr-status` |
| Repeated paste, `[paste #n]` markers | `../../README.md`, section `paste-expand` |
| `/prompts`, `ctrl+alt+r` | `../../README.md`, section `prompt-search` |
| `grep` and `find` tools | `../../README.md`, section `search-tools` |
| Subagent tools, `/agents`, agent definitions | `../../docs/subagents.md` |
| `WebSearch`, `/websearch`, its search routes and failures | `../../docs/web-search.md` |
| Orca wakeup suppression and Orca or Rex prompt draft preservation | `../../README.md`, section `worker-notice` |
| Settings file location | `../../README.md`, section `Settings location` |
| Install, update, pin, filter, uninstall | `../../README.md`, section `Installation` |

When the reference is silent, read the extension's source in `../../extensions/<name>` and answer from that.

## A feature is missing

This skill loads even when its extension is filtered out, so establish that the extension is loaded before describing its behavior as active:

1. The `packages` entry for this package in `~/.pi/agent/settings.json` or the project's `.pi/settings.json`: an `extensions` filter there, or a toggle in `pi config`, removes an extension.
2. The extension's own switch and requirements, in its reference: an `enabled` setting, a login, a tool on `PATH`, or a mode it does not run in.
