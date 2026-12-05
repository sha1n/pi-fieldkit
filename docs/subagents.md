# subagents

Lets the model hand a task to a subagent: a separate `pi` process in RPC mode with its own context, system prompt and tools. Only the subagent's final message comes back to the main session. Several `Agent` calls in one assistant message run in parallel.

| Tool | Behavior |
|---|---|
| `Agent` | Starts a subagent. In the foreground, returns its final message and an `agent_id`, or on failure the reason, its last message and the tail of its stderr. In the background, returns at once; a notification with the result, status, usage and transcript path arrives when it finishes |
| `SendMessage` | Steers a running subagent, or resumes a finished, stopped or interrupted one on its session with the message as the next prompt. A steer waits at most 5 seconds for the subagent to acknowledge it, then says the message may still arrive. A subagent that does not acknowledge it within 30 seconds fails |
| `TaskStop` | Stops a running or queued subagent and returns its status and last output. When the call is cancelled first, the stop goes on and its result arrives as a notification, unless the session ends first |

A subagent is told it cannot ask the user questions, and it cannot start subagents of its own. When an extension in a subagent asks the user something (a permission gate, for example), the dialog appears in the main UI with its title prefixed `[<type> · <description>]`.

The tokens a subagent spends in the background, after it starts there, moves there or resumes there, count in pi's session usage and cost from pi 1.8.0; with pi 1.7.0 they show only in the run's notification.

## Model

`Agent`'s optional `model` argument picks the subagent's model for that call. Without it, the agent definition's `model` applies, unless it is `inherit`; then the subagent uses the main session's model. A given value must name a runnable model: one whose provider has credentials configured (Pi's `ModelRegistry.getAvailable()`). It is resolved before the subagent starts:

- An exact `provider/id` is used as is. Provider names and ids may both contain `/`, so a value can name two runnable models through different splits (for example `p/x/y` when provider `p` has id `x/y` and provider `p/x` has id `y`); such a value is ambiguous and rejected, naming each provider and id.
- Otherwise the whole value is a bare id (ids may contain `/`). The main session's provider wins when it has that id; otherwise the one provider that has it is used. An id that several other providers have is ambiguous and rejected, listing the candidates.
- Matching is exact and case-sensitive. Anything else, including an empty or whitespace-only value, is rejected with a tool error that names the value, lists up to 10 (`MAX_LISTED_MODELS`) runnable models closest to it followed by "and N more" when there are others, and points to `pi --list-models`.
- Pi matches the launched provider and id case-insensitively and takes the first catalog match. So a selected model that has a runnable twin differing only by case (in the id, the provider, or both) is rejected as ambiguous, listing the colliding `provider/id` entries. Models without such a twin resolve normally.
- Every list in an error (split ambiguity, case twins, bare-id candidates, closest models) shows at most 10 entries, followed by "and N more" when there are others.
- A `:<thinking>` suffix (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) is not split off: a value such as `openai/gpt-5:high` is rejected unless the catalog has that literal id. Pi's own resolver tries an exact id first and otherwise strips a known suffix; this tool does not strip it.

A model given to `Agent` is launched as `pi --provider <provider> --model <provider>/<id>`, so the subagent runs on exactly the resolved provider and id, even when a provider name contains `/`. A model from the agent definition or the main session is passed as `--model` alone.

The definition file's `model` field is not validated: it is passed to the subagent's `--model` as written.

## Output limits

- **Results:** a run's text in a tool result or notification is capped at 16 KiB and 500 lines. A longer one keeps its start and ends with `[Output truncated at 16 KiB / 500 lines.]` and the path of the subagent's session file, which holds the full assistant messages. Startup errors and stderr may be missing from that file.
- **Agent catalog:** the list of agent types in the model's instructions is capped at 4 KiB, with each description cut to one line of 200 bytes. A shortened catalog says how to get the full descriptions: call `Agent` with `subagent_type "?"`, and the error lists the types, with their descriptions, that fit within the `Agent` output cap (16 KiB / 500 lines), skipping any that do not, and counts the rest. It echoes the requested type on one line, cut to 64 characters.

## Watching and stopping runs

The [footer](../README.md#footer) lists active runs, ended runs for 30 seconds after they end, and ended runs whose processes are still alive until the last of them exits, as a tree under its main session row. Without the footer extension loaded, and in RPC mode, a widget below the editor lists them instead. Each row shows a status mark (`○` queued, a blinking `●` running, `✓` completed, `✗` failed, stopped or interrupted), the agent type, the model the subagent runs on (without a leading `claude-`; the model the run was started with until the subagent reports its own, `–` when neither is known; cut with `…` at 24 cells); a reopened session restores a reported model only when it is one pi knows, the description, the status (tool count while running; in the footer, `pid <pids> alive` while an ended run's processes linger), the context use, and the elapsed time. The context column is ` <used>/<window> `: in the TUI a chip colored by the percent of the model's context window in use as in the footer, in RPC mode plain text; it is the token count when the window is unknown, and `–` until the subagent's first response and after a compaction. `alt+a` (the `shortcut` setting) or `/agents` opens the agents panel, which lists every run of the session with the same columns and its input and output tokens (`↑` `↓`): Enter opens a run's transcript, `b` moves a foreground run to the background, `x` stops a run, Esc closes.

| Command | Action |
|---|---|
| `/agents` | Open the agents panel (interactive mode only) |
| `/agents list` | List the agent definitions, where each came from, and invalid definition files |
| `/agents reload` | Read the definition files again |
| `/agents stop <id\|all>` | Stop one run, or every active run |

- **Restart:** runs are recorded in the session. After a restart or `/resume` they are listed again; a run that was still active becomes `interrupted` and can be continued with `SendMessage`. A restored record is checked first, since a session file can be edited: only its known fields are read, and unknown fields are ignored and not kept; one whose agent id or type is malformed, or whose type is longer than 64 characters, is not listed; a description is cut to 512 bytes; an unusable model or provider is dropped together with the other, and a resume runs without them; a session file path longer than 4096 bytes is dropped. The extension does not write a record larger than 64 KiB (`MAX_RUN_RECORD_BYTES`).
- **Session files:** subagent sessions live in `<session dir>/<storage id>/subagents`, next to the main session file. The storage id comes from that file's name alone; the session header's id is not consulted. When the name is pi's, `<timestamp>_<id>.jsonl` with a timestamp such as `2026-01-01T00-00-00-000Z` and a UUID `<id>`, the storage id is `<id>`. Any other name is a custom one, as for `--session my-session.jsonl`: the storage id is the file name without `.jsonl` when that is 1 to 128 letters, digits, `_` or `-` and not shaped like a UUID; otherwise the session has no subagent directory. A header id copied from another session therefore never selects that session's directory, and neither does a custom file named after a pi session id. A subagent's session file is kept, whether restored or reported by the running subagent, only when it is an absolute `.jsonl` path inside that directory. A run without one cannot be resumed, and once its transcript leaves memory the viewer cannot show it. Without a main session file (`--no-session`), or without a valid storage id, no run has one, and subagents start with `--no-session`. Before a subagent starts, fresh or resumed, the `<storage id>` and `subagents` directories are created with mode 0700 where absent, one at a time without following a symbolic link, and both must be real directories (the session dir above them may be reached through a link); otherwise the run fails without writing its prompt file or starting a process. When the viewer loads a session file and when `SendMessage` resumes its run, the path is checked again with symbolic links resolved: the `<storage id>` and `subagents` directories must not be symbolic links (the session dir above them may be), and the file's real path must lie inside the real `subagents` directory. The viewer opens, and the resumed subagent receives as `--session`, that real path. The file must be a regular file of at most 64 MiB (`MAX_TRANSCRIPT_FILE_BYTES`); otherwise the viewer reports why it could not load it, and the resume fails without starting a subagent.
- **Session end, switch, fork or `/reload`:** running subagents are stopped, within about 2 seconds. Switching or forking asks for confirmation first in modes with a UI; `/reload`, and modes without a UI, stop them without asking.
- **Cancelled call:** cancelling a foreground `Agent` or `SendMessage` call stops the run. If the run has not ended after 0.5 seconds the call returns and the result arrives as a notification, unless the session ends first. When several calls wait for the same run, only the first reports its result.
- **Process that will not exit:** a subagent whose process survives `SIGKILL` is shown with its process id and keeps its `maxConcurrent` slot while the process may be alive, also after `/reload` or a session switch. A warning says how many slots are still usable; without an interactive UI it goes to stderr.

## Agent definitions

A definition is a Markdown file with YAML frontmatter; the body is the subagent's system prompt, added to pi's own.

```markdown
---
name: reviewer
description: Reviews a diff for correctness and style. Use after code changes.
tools: read, grep, find, ls, bash
model: anthropic/claude-sonnet-5-5
thinking: high
maxTurns: 40
---
You are a code reviewer. …
```

| Field | Required | Meaning |
|---|---|---|
| `name` | Yes | The `subagent_type`: lowercase letters, digits and hyphens, at most 64 characters, matched case-insensitively |
| `description` | Yes | Tells the main agent when to use it |
| `tools` | No | Selects among the main session's active tools, comma-separated or a YAML list; see [Tools](#tools). Default: all of the main session's active tools |
| `disallowedTools` | No | Tools removed from that set, matched the same way. Also passed to the subagent's `--exclude-tools` |
| `model` | No | `provider/id`, a pattern `--model` accepts, or `inherit` (the default: the main session's model) |
| `thinking` | No | Thinking level. Default: the main session's |
| `maxTurns` | No | Stops the run after this many turns |
| `background` | No | `true` runs this agent in the background unless the call says otherwise |

| Location | Scope |
|---|---|
| `.pi/agents/*.md` in the project | Project, loaded only after a [trust decision](#project-trust) |
| `~/.pi/agent/agents/*.md` | User |
| Built in | `general-purpose` (the main session's tools) and `explore` (`read`, `grep`, `find`, `ls`, those of them the main session has active) |

Higher rows win on equal names, with one exception: a project definition never replaces a built-in agent. A project file named `general-purpose` or `explore` is skipped and reported, at session start and under "Invalid definition files" in `/agents list`; a user definition of that name does replace the built-in. Files are read at every session start and on `/agents reload`; an invalid file is skipped and reported as a warning.

### Tools

A subagent never gets a tool that is not active in the main session when its process starts, whatever its definition (built in, user or project) lists. This covers built-in, extension and MCP tools. `Agent`, `SendMessage` and `TaskStop` are always removed.

- Each `tools` and `disallowedTools` entry is matched as pi matches a `--tools` entry: without `*` it is an exact tool name; with `*` it is anchored at both ends and `*` matches any characters. `mcp__radius__*` selects the active tools of the `radius` MCP server; `*` selects every active tool.
- The active tools are read when the subagent process starts, after the project trust decision is read, not when the `Agent` call is made or queued. A tool deactivated while a run waits for a slot is not passed; one activated meanwhile is eligible. A resumed run reads them again when its process starts.
- An entry that matches no active tool selects nothing. The subagent gets the matching tools by name in `--tools`, and only names pi reads back as that exact name: a letter, digit or `_` followed by letters, digits, `_`, `.`, `:` or `-`. Any other active tool name (with a comma, whitespace, `*`, a leading `+`, `-` or `.`, or a non-ASCII character) is dropped. When none remain, it starts with `--no-tools`.
- MCP tools: the subagent gets only the MCP tools in its set. When the set has no `mcp__` tool, it starts with `--no-mcp` (unless the main session already did) and its `--exclude-tools` also carries `mcp__*` and the resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`), and its `--tools` carries one extra entry, `mcp__none`, which `--exclude-tools` also names. pi filters MCP-named tools through `--tools` only when an entry starts with `mcp__`, and `mcp__*` misses a name with a line terminator, since `*` does not match one; with `mcp__none` in `--tools`, pi drops every MCP-named tool the list does not name exactly, and excluding it keeps out a tool registered under that name. So the subagent has no MCP-named tool at all, including one another extension registers and the resource tools even when the set lists them. A subagent started with `--no-tools` carries no `mcp__none`. When the set has `mcp__` tools, they are passed by exact name and the resource tools the set does not list are excluded.
- `disallowedTools` entries and `Agent`, `SendMessage` and `TaskStop` are passed in `--exclude-tools` as patterns, which pi applies before `--tools`. That argument is comma-delimited; definition validation rejects a `tools` or `disallowedTools` entry with a comma, whitespace or a leading `+` or `-`, so each entry stays one pattern.
- MCP tools the main session reaches only through `codemode` or `tool_search`, without having them active, are not active tools, so a subagent does not get them, even with `codemode` or `tool_search` in its set. To give a subagent an MCP tool, make it active in the main session.

### Project trust

Project definitions load only when pi trusts the project and a decision to do so is on record:

- a saved decision to trust the project or a parent folder: run `/trust`, then `/agents reload`;
- or starting pi with `--approve`.

Pi's default trust for a project without trust-gated resources, a "this session only" choice, the `defaultProjectTrust: "always"` setting, and the presence of other `.pi` resources are not such a decision. Without one, the project's definitions are skipped and a warning says so once per session, naming the directory and `/trust`; without a UI it goes to stderr. A project pi does not trust loads none, silently.

Pi can also save such a decision itself, without `/trust`. In interactive mode, pi 1.8.0 records the project as trusted after `/reload` when all of these hold: pi was started without `--approve` or `--no-approve` in a project that had no trust-gated resources then, the session is still in that directory and still trusted, the project has trust-gated resources now, and no decision is saved for it or a parent folder. Its status line then ends with "saved project trust". The extension accepts that record like any other saved decision.

Subagents follow the same rule: a subagent starts with `--approve`, and so loads the project's `.pi` settings, extensions, skills and other resources, only under such a decision; otherwise it starts with `--no-approve`, even when the main session loaded those resources.

The two are decided at different moments. Project definitions follow the decision as read at session start and on `/agents reload`; when it cannot be read then, a warning says so and no project definition loads. A subagent's trust flag is decided when its process starts, on the first start, on a queued run's start and on every resume, so a decision saved or revoked meanwhile applies to the next process without a reload; when the decision cannot be read at that moment, the subagent starts with `--no-approve`. When several subagents start together, each reads the decision as its turn to start comes.

A project-defined agent needs the decision at that moment too. When the project has no decision as its process is about to start (for example after the decision was revoked, even without `/agents reload`), or the decision cannot be read, nothing is started and the run fails with an error that names the agent type and points to `/trust`. Built-in and user-defined agents still start, with `--no-approve`.

This governs this extension's agent definitions and the trust it passes to subagents only. Pi itself loads context files such as `AGENTS.md` from a repository regardless of trust.

### Limits

- **Location:** a project's `.pi/agents` must resolve, symlinks included, to a location inside the project; otherwise nothing is loaded from it.
- **File type:** a definition is a regular file. In a project, a symbolic link is refused; in the user directory, a symbolic link to a regular file is loaded.
- **Size:** a definition file is at most 256 KiB (`MAX_DEFINITION_BYTES`).
- **Count:** at most 200 directory entries (`MAX_DEFINITION_FILES`), of any kind, are examined per agents directory; a warning says when a directory has more.

Whatever these limits skip is reported like an invalid file.

## Settings

The `subagents` object ([location](../README.md#settings-location)). Changes apply at the next session start. Unknown keys and wrong types are reported as warnings, and the default is used.

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | `false` removes the three tools from the active tools at session start |
| `maxConcurrent` | `4` | Subagents running at once, an integer from 1 to 16; further runs wait as `queued`. An ended run keeps its slot until its process has exited. At most 64 runs and resumes wait at once; beyond that, `Agent` and `SendMessage` return an error until a run leaves the queue |
| `shortcut` | `"alt+a"` | Key that opens the agents panel; `null` registers none |
| `defaultBackground` | `false` | Default for `run_in_background` when neither the call nor the definition sets it |

## Modes

| Mode | Behavior |
|---|---|
| Interactive | Everything; runs show in the footer, or in the widget without the footer extension |
| RPC | Tools, notifications, dialogs, and the widget as plain lines. No panel or transcript viewer |
| Print, JSON | Foreground only: `run_in_background` is ignored and the result says so, because the process exits when the prompt settles. Dialogs from subagents are answered as cancelled |


## Environment

- **`PI_SUBAGENT_DEPTH`:** the extension sets it to `1` in the environment of every subagent it starts. When it is set, the subagents extension registers nothing, which is how a subagent is kept from starting subagents of its own. It is internal: do not set it yourself, or the main session loses `Agent`, `SendMessage`, `TaskStop` and `/agents`.
