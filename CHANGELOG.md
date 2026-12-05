# Changelog

## [0.1.0] - 2026-12-05

### Added

- Initial release of pi-fieldkit, a pi package of extensions for the pi coding agent:
  - `context-usage`: tells the model how full its context window is, at every 10% step.
  - `paste-expand`: expands collapsed `[paste #n …]` markers when the same large text is pasted twice in a row.
  - `search-tools`: enables pi's built-in `grep` and `find` tools in every session.
- The `pi-fieldkit-help` skill, which points the agent at the reference for a feature.
