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
- Pi matches the launched provider and id case-insensitively against its complete catalog, including models whose provider has no credentials (`ModelRegistry.getAll()`), and takes the first catalog match. So a selected model is rejected as ambiguous, listing the colliding `provider/id` entries, when any other catalog entry, runnable or not, has a provider that differs from its provider only by case, or has its provider and an id that differs from its id only by case. Pi compares catalog ids without trimming them, so an entry that differs only by surrounding whitespace is no collision. Pi does trim the requested reference, so as a restriction of this package a selected model whose provider or id has leading or trailing whitespace is rejected. These checks use the main session's view of Pi's catalog when `Agent` is called; the subagent loads its own. An ambiguity rejection renders each listed entry and the value on one line, each clipped to 256 bytes. Models without such a collision resolve normally.
- Every list in an error (split ambiguity, case twins, bare-id candidates, closest models) shows at most 10 entries, followed by "and N more" when there are others.
- A `:<thinking>` suffix (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) is not split off: a value such as `openai/gpt-5:high` is rejected unless the catalog has that literal id. Pi's own resolver tries an exact id first and otherwise strips a known suffix; this tool does not strip it.

A model given to `Agent` is launched as `pi --provider <provider> --model <provider>/<id>`, so the subagent runs on exactly the resolved provider and id, even when a provider name contains `/`. A model from the agent definition or the main session is passed as `--model` alone.

The definition file's `model` field is not validated: it is passed to the subagent's `--model` as written.

## Output limits

- **Results:** a run's text in a tool result or notification is capped at 16 KiB and 500 lines. A longer one keeps its start and ends with `[Output truncated at 16 KiB / 500 lines.]` and the path of the subagent's session file, which holds the full assistant messages. Startup errors and stderr may be missing from that file.
- **Agent catalog:** the list of agent types in the model's instructions is capped at 4 KiB, with each description cut to one line of 200 bytes. A shortened catalog says how to get the full descriptions: call `Agent` with `subagent_type "?"`, and the error lists the types, with their descriptions, that fit within the `Agent` output cap (16 KiB / 500 lines), skipping any that do not, and counts the rest. It echoes the requested type on one line, cut to 64 characters.

## Input limits

- **Prompts and messages:** an `Agent` prompt or a `SendMessage` message larger than 1 MiB of UTF-8 is refused with an error, and no run is started, resumed or messaged.
- **Subagent stdin:** the parent process holds at most 8 MiB of requests and dialog answers in its own write buffer for a subagent's stdin; bytes already passed to the operating system pipe, even if the subagent has not read them, are not counted. A request that would exceed the 8 MiB fails with `child stdin is full`, and a dialog answer that would exceed it stops the subagent. A 30-second deadline starts when a write reports backpressure (returns `false`) and runs until the stream emits its `drain` event; if no `drain` event comes by then, the subagent is stopped and its pending requests fail.

## Watching and stopping runs

The [footer](../README.md#footer) lists active runs, ended runs for 30 seconds after they end, and ended runs whose processes are still alive until the last of them exits, as a tree under its main session row. Without the footer extension loaded, and in RPC mode, a widget below the editor lists them instead. Each row shows a status mark (`○` queued, a blinking `●` running, `✓` completed, `✗` failed, stopped or interrupted), the agent type, the model the subagent runs on (without a leading `claude-`; the model the run was started with until the subagent reports its own, `–` when neither is known; cut with `…` at 24 cells); a reopened session restores a reported model only when it is one pi knows, the description, the status (tool count while running; in the footer, `pid <pids> alive` while an ended run's processes linger), the context use, and the elapsed time. The context column is ` <used>/<window> `: in the TUI a chip colored by the percent of the model's context window in use as in the footer, in RPC mode plain text; it is the token count when the window is unknown, and `–` until the subagent's first response and after a compaction. `alt+a` (the `shortcut` setting) or `/agents` opens the agents panel, which lists every run of the session with the same columns and its input and output tokens (`↑` `↓`): Enter opens a run's transcript (the transcript shows a tool's images as a text label rather than inline images, and its file paths as plain labels rather than links), `b` moves a foreground run to the background, `x` stops a run, Esc closes.

| Command | Action |
|---|---|
| `/agents` | Open the agents panel (interactive mode only) |
| `/agents list` | List the agent definitions, where each came from, and invalid definition files |
| `/agents reload` | Read the definition files again |
| `/agents stop <id\|all>` | Stop one run, or every active run |

- **Restart:** runs are recorded in the session. After a restart or `/resume` they are listed again; a run that was still active becomes `interrupted` and can be continued with `SendMessage`. A restored record is checked first, since a session file can be edited: only its known fields are read, and unknown fields are ignored and not kept; one whose agent id or type is malformed, or whose type is longer than 64 characters, is not listed; a description is cut to 512 bytes; an unusable model or provider is dropped together with the other, and a resume runs without them; a session file path longer than 4096 bytes is dropped. The extension does not write a record larger than 64 KiB (`MAX_RUN_RECORD_BYTES`).
- **Session files:** subagent sessions live in `<session dir>/<storage id>/subagents`, next to the main session file. The storage id comes from that file's name alone; the session header's id is not consulted. When the name is pi's, `<timestamp>_<id>.jsonl` with a timestamp such as `2026-01-01T00-00-00-000Z` and a UUID `<id>`, the storage id is `<id>`. Any other name is a custom one, as for `--session my-session.jsonl`: the storage id is the file name without `.jsonl` when that is 1 to 128 letters, digits, `_` or `-` and not shaped like a UUID; otherwise the session has no subagent directory. A header id copied from another session therefore never selects that session's directory, and neither does a custom file named after a pi session id. A subagent's session file is kept, whether restored or reported by the running subagent, only when it is an absolute `.jsonl` path inside that directory. A run without one cannot be resumed, and once its transcript leaves memory the viewer cannot show it. Without a main session file (`--no-session`), or without a valid storage id, no run has one, and subagents start with `--no-session`. Before a subagent starts, fresh or resumed, the `<storage id>` and `subagents` directories are created with mode 0700 where absent, one at a time without following a symbolic link, and both must be real directories (the session dir above them may be reached through a link); otherwise the run fails without writing its prompt file or starting a process. When the viewer loads a session file and when `SendMessage` resumes its run, the path is checked again with symbolic links resolved: the `<storage id>` and `subagents` directories must not be symbolic links (the session dir above them may be), and the file's real path must lie inside the real `subagents` directory. The viewer opens, and the resumed subagent receives as `--session`, that real path. The file must be a regular file of at most 64 MiB (`MAX_TRANSCRIPT_FILE_BYTES`); otherwise the viewer reports why it could not load it, and the resume fails without starting a subagent. The same holds for a file whose current branch, walked from its last entry to the root, has an entry without a string id or with a parent id that is neither a string nor null, a parent id no entry has, a repeated id, or more than 1,048,576 entries (`MAX_SESSION_BRANCH_ENTRIES`). A resume reads the entries as pi loads them; a header version must be a number when present, and for a file whose version is below 2, which pi relinks into one chain when it loads it, only the entry count is checked and every entry must be a JSON object. The viewer does not migrate: it applies the branch check to any file with entry ids, and shows a file without entry ids as pi projects it. A resume also requires the file's first line, of at most 64 KiB (`MAX_SESSION_HEADER_BYTES`), to be a session header whose `cwd` is an absolute path that names the main session's working directory with the same spelling once `.` and `..` segments, repeated separators and trailing separators are normalized. Symbolic links are not resolved, so a different spelling of the same directory is refused, as are a subdirectory and any other directory. On Windows the `cwd` must be fully qualified: it starts at a drive root, such as `C:\proj`, or at a complete UNC share with a server and a share name, such as `\\server\share\proj` or `//server/share/proj`. Anything else is refused, including a shell drive spelling such as `/c/proj`, `/mnt/c/proj` or `/cygdrive/c/proj`, a path rooted on the current drive such as `\proj`, a drive-relative path such as `C:proj`, and a device path starting with `\\?\` or `\\.\`. When this header check fails, the resume fails without starting a subagent, with a reason that names no path or file content.
- **Session end, switch, fork or `/reload`:** running subagents are stopped, within about 2 seconds. Switching or forking asks for confirmation first in modes with a UI; `/reload`, and modes without a UI, stop them without asking.
- **Cancelled call:** cancelling a foreground `Agent` or `SendMessage` call stops the run. If the run has not ended after 0.5 seconds the call returns and the result arrives as a notification, unless the session ends first. When several calls wait for the same run, only the first reports its result.
- **Inactivity:** a running subagent that sends no event for 30 minutes is stopped with "stopped after 30 minutes without activity"; while one of its dialogs waits for an answer the time does not count, and the 30 minutes restart when the last dialog is answered. A stopped run that has a session file can be resumed with `SendMessage`; a run without one, as under `--no-session`, cannot.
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

A subagent never gets a tool the main session cannot call when its process starts, whatever its definition (built in, user or project) lists. This covers built-in, extension and MCP tools. `Agent`, `SendMessage` and `TaskStop` are always removed.

The tools the main session can call are its active tools and, when one of its active tools reaches other tools (`codemode`, `tool_search`), the tools it calls through that tool without having them active: those registered with `codemode` or `deferred` exposure, such as MCP tools with the default `codemode` exposure. A subagent gets such a tool only when its own set keeps a tool that reaches tools; without one, nothing could call it, so it is dropped. Only `codemode` and `deferred` tools are admitted this way: a `hidden`, `model-only` or `direct` tool is never passed through a reaching tool. An active tool, `model-only` included, is eligible as an active tool under the rules below. A reaching tool counts only when its name reaches the subagent's `--tools`; one dropped there (see below) admits no tool.

- Each `tools` and `disallowedTools` entry is matched as pi matches a `--tools` entry: without `*` it is an exact tool name; with `*` it is anchored at both ends and `*` matches any characters. `mcp__radius__*` selects the callable tools of the `radius` MCP server; `*` selects every callable tool.
- The callable tools are read when the subagent process starts, after the project trust decision is read, not when the `Agent` call is made or queued. A tool deactivated while a run waits for a slot is not passed, unless the main session can still call it through `codemode` or `tool_search`: pi keeps `codemode`- and `deferred`-exposed tools callable from `codemode` whether active or not. One activated meanwhile is eligible. A resumed run reads them again when its process starts. Tools of an MCP server that has not connected in the main session by then are not passed.
- An entry that matches no callable tool selects nothing. The subagent gets the matching tools by name in `--tools`, and only names pi reads back as that exact name: a letter, digit or `_` followed by letters, digits, `_`, `.`, `:` or `-`. Any other tool name (with a comma, whitespace, `*`, a leading `+`, `-` or `.`, or a non-ASCII character) is dropped. When none remain, it starts with `--no-tools`.
- MCP tools: the subagent gets only the MCP tools in its set. When the set has no `mcp__` tool, including an empty set (`--no-tools`), for example after the server binding check below drops every tool, it starts with `--no-mcp` (unless the main session already did), so pi's built-in MCP support starts no server in it (`--no-mcp` does not stop a replacement MCP extension, which may still start its servers), and its `--exclude-tools` also carries `mcp__*` and the resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`), and its `--tools` carries one extra entry, `mcp__none`, which `--exclude-tools` also names. pi filters MCP-named tools through `--tools` only when an entry starts with `mcp__`, and `mcp__*` misses a name with a line terminator, since `*` does not match one; with `mcp__none` in `--tools`, pi drops every MCP-named tool the list does not name exactly, and excluding it keeps out a tool registered under that name. So the subagent has no MCP-named tool at all, including one another extension registers. A subagent started with `--no-tools` carries no `mcp__none`. When the set has `mcp__` tools, they are passed by exact name and the resource tools are excluded. With pi's built-in MCP support, a subagent that keeps `mcp__` tools starts every enabled MCP server in its configuration, not only those its tools name, and pi renders its MCP server section in the subagent's system prompt from the subagent's own configuration. `--no-extensions`, or settings that disable `builtin:mcp`, keep the built-in support from starting even with an `mcp__` tool selected. pi omits the section when no enabled server has `codemode` or `deferred` exposure, from its default exposure or a per-tool `toolExposure` override; otherwise it lists each such server, extension-registered ones included and including servers none of whose tools the subagent may call, under a 4,096-character budget that can replace trailing servers with a count of those omitted. Each server's line carries the first nonblank line of its `description` or, once the server connects, of the instructions it sends, so a server without `description` may have only its name before it connects. pi can append an updated section to the conversation when the listing changes. The main session gets its own section from its configuration, and the two can differ, for example by connection timing. Set `description` on each server so the listing uses your text.
- MCP tool names that collide: pi names an MCP tool `mcp__<server>__<tool>`, and when two tools end up with the same name, for example servers `a` with tool `b__c` and `a__b` with tool `c`, or servers `x.y` and `x_y`, the server that connects first keeps the plain name and the other gets a name ending in `_` and 8 hexadecimal characters. A subagent connects its servers itself, possibly in another order, and a server can offer a tool whose literal name equals another server's suffixed name, so when a plain name and a suffixed sibling of it are both present, neither is passed to it, nor is any further suffixed sibling, active or reached through `codemode` or `tool_search`. A suffixed name is passed only when it clears this check and the definition selects it as usual: even without its plain counterpart in the main session, it is withheld when another registered name shares the first 55 characters of its plain name (pi shortens a long name to 55 characters before adding the suffix) or carries a suffix added to its own first 55 characters (a chained sibling). A passed suffixed name keeps naming the same tool, subject to the limits below, only when pi registers that name in both sessions: when the subagent's servers connect in another order, that tool can get the plain name there instead, and the subagent cannot call it under the passed name. A main session started with `--tools` or `--exclude-tools` can hide a colliding tool, so the collision check cannot see it and passes the plain name. Two different tools can also get the same suffix, since it is 32 bits of a hash; this collision limit is accepted. To give a subagent the other tool, rename one of the servers so their names no longer collide.
- Size of the tool list: a subagent's exact tool list is passed on its command line, so with many MCP tools reached through `codemode` or `tool_search` it can outgrow what the operating system accepts (Windows caps a command line at 32,767 characters). When its `--tools` and `--exclude-tools` values together exceed 24 KiB (`CHILD_TOOL_ARGS_MAX_BYTES`, 24,576 bytes of UTF-8), the run fails to start with an error saying so; no tool is dropped and no pattern replaces the list. The error names no tools. To fix it, narrow whichever list is long: list the tools the subagent needs in its definition's `tools` field, exclude fewer tools in its `disallowedTools` field, or expose fewer MCP tools to the main session, for example with `hidden` exposure for servers it does not need.
- MCP resource tools: a subagent never gets `list_mcp_resources`, `list_mcp_resource_templates` or `read_mcp_resource`, active or reached through `codemode` or `tool_search`; its `--exclude-tools` always names them and its `--tools` never does. pi's resource tools together reach every enabled, non-hidden server with resources in the subagent, including one the main session could not reach when the subagent started; a single call can name a server, but pi offers no way to restrict a subagent's resource tools to some servers. A set that keeps no `mcp__` tool once they are dropped starts with `--no-mcp`.
- `disallowedTools` entries and `Agent`, `SendMessage` and `TaskStop` are passed in `--exclude-tools` as patterns, which pi applies before `--tools`. That argument is comma-delimited; definition validation rejects a `tools` or `disallowedTools` entry with a comma, whitespace or a leading `+` or `-`, so each entry stays one pattern.
- A subagent that gets an MCP tool reads its exposure from its own MCP configuration, as the main session does, so a `codemode`-exposed tool is by default not declared to its model: it is reachable through its `codemode`, or through `tool_search` when it keeps that tool, which can load `codemode`- and `deferred`-exposed tools. It connects every enabled MCP server, but pi registers only the MCP tools its `--tools` names. Under `--no-approve` it does not read the project's `.pi/mcp.json`, so a project server's tools stay unavailable to it.
- MCP server binding: pi names an MCP tool by its server name, and a server in the project's `.pi/mcp.json` replaces the user-level server of the same name. The main session reads that file only when the project is trusted (`ctx.isProjectTrusted()`, also true by pi's default and for a "this session only" choice); the subagent reads it only under `--approve`, which it gets only under a trust decision on record (see [Project trust](#project-trust)). When the two differ, a trusted main session with a subagent started with `--no-approve`, the same tool name can reach a different server definition under the same server name in the subagent, and pi offers no way to verify before the subagent starts which server a name will select there. The subagent then gets no MCP tool, active or reached through `codemode` or `tool_search`: it starts with `--no-mcp` and `--exclude-tools` carries `mcp__*`, as when its set has no MCP tool, even when no other tool remains and it starts with `--no-tools`. Its other tools are unaffected. To give it MCP tools, save a trust decision for the project. A subagent reads MCP configuration fresh when its process starts, so a server definition in a user or project `mcp.json` edited after the main session started can bind a name differently in the subagent, and pi offers no way to detect that; restart the main session after editing `mcp.json`.

### Project trust

Project definitions load only when pi trusts the project and a decision to do so is on record:

- a saved decision to trust the project or a parent folder: run `/trust`, then `/agents reload`;
- or starting pi with `--approve`.

Pi's default trust for a project without trust-gated resources, a "this session only" choice, the `defaultProjectTrust: "always"` setting, and the presence of other `.pi` resources are not such a decision. Without one, the project's definitions are skipped and a warning says so once per session, naming the directory and `/trust`; without a UI it goes to stderr. A project pi does not trust loads none, silently.

Pi can also save such a decision itself, without `/trust`. In interactive mode, pi 1.8.0 records the project as trusted after `/reload` when all of these hold: pi was started without `--approve` or `--no-approve` in a project that had no trust-gated resources then, the session is still in that directory and still trusted, the project has trust-gated resources now, and no decision is saved for it or a parent folder. Its status line then ends with "saved project trust". The extension accepts that record like any other saved decision.

Subagents follow the same rule: a subagent starts with `--approve`, and so loads the project's `.pi` settings, extensions, skills and other resources, only under such a decision; otherwise it starts with `--no-approve`, even when the main session loaded those resources.

The two are decided at different moments. Project definitions follow the decision as read at session start and on `/agents reload`; when it cannot be read then, a warning says so and no project definition loads. A subagent's trust flag is decided when its process starts, on the first start, on a queued run's start and on every resume, so a decision saved or revoked meanwhile applies to the next process without a reload; when the decision cannot be read at that moment, the subagent starts with `--no-approve`. When several subagents start together, each reads the decision as its turn to start comes.

A project-defined agent needs the decision at that moment too. When the project has no decision as its process is about to start (for example after the decision was revoked, even without `/agents reload`), or the decision cannot be read, nothing is started and the run fails with an error that names the agent type and points to `/trust`. Built-in and user-defined agents still start, with `--no-approve`.

This governs this extension's agent definitions and the trust it passes to subagents only. Pi itself loads context files such as `AGENTS.md` from a repository regardless of trust, in the main session and in every subagent; a main session started with `--no-context-files` passes it to its subagents.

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
