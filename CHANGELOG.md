# Changelog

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
