# pi-fieldkit

The rules live in [`docs/engineering-standards.md`](docs/engineering-standards.md) (the standards). Every rule binds the author; its opening paragraph says how each is checked.

## Before changing code

1. Check changes to tools, UI or `package.json` against Pi's `docs/extensions.md` and `docs/packages.md` in the installed `@earendil-works/pi-coding-agent`; they are the standard.
2. Read the standards' [Threat model](docs/engineering-standards.md#threat-model): it defines untrusted input and the file state in scope.
3. Read every standards section the change touches:
   - [Processes](docs/engineering-standards.md#processes): `pi.exec`, `spawn`, argv, child output.
   - [Terminal](docs/engineering-standards.md#terminal): drawing or styling text, `notify`, `setStatus`, the editor, hyperlinks, `console`, `process.stdout`, `process.stderr`.
   - [Network](docs/engineering-standards.md#network): `fetch`, request URLs, redirects, deadlines.
   - [Credentials](docs/engineering-standards.md#credentials): API keys, OAuth or subscription tokens.
   - [Bounds](docs/engineering-standards.md#bounds): buffers filled by a child process, a file or a remote service; model-facing text.
   - [Files](docs/engineering-standards.md#files): paths, reads, writes, temp files, cleanup, symlinks.
   - [Session data](docs/engineering-standards.md#session-data): `appendEntry`, entries read back from a session file.
   - [Model](docs/engineering-standards.md#model): tool results, follow-up messages, system prompts, tool descriptions, guidelines.
   - [Project content](docs/engineering-standards.md#project-content): project instructions, definitions, trust decisions.
   - [Subagents](docs/engineering-standards.md#subagents): child launch, child tools, `--approve`.
   - [Code execution](docs/engineering-standards.md#code-execution): `eval`, `new Function`, `vm`.
   - [Module loading](docs/engineering-standards.md#module-loading): imports of `extensions/` and `lib/` modules.
   - [UI](docs/engineering-standards.md#ui): footers, widgets, custom components, test contexts.
   - [Tools](docs/engineering-standards.md#tools) and [Public interface](docs/engineering-standards.md#public-interface): tool annotations, descriptions, names, parameters, settings keys, commands.
   - [Dependencies](docs/engineering-standards.md#dependencies): imports, `package.json`, `package-lock.json`.
   - [Tests and docs](docs/engineering-standards.md#tests-and-docs): tests, allowlists, `README.md`, `docs/`, `skills/`.

## Before reviewing

Follow [`.agents/skills/review-pr/SKILL.md`](.agents/skills/review-pr/SKILL.md).

## Before pushing

An agent other than the author reviews the unpushed commits by following [`.agents/skills/review-pr/SKILL.md`](.agents/skills/review-pr/SKILL.md) and reports locally; give it the draft "Security" section. Answer every finding with a fix or a reason first ([Pull requests](docs/engineering-standards.md#pull-requests)). Post no review, comment or thread to GitHub.

## Before opening a pull request

Security gate; each item holds before the pull request opens:

- The "Security" section of the pull request body lists every sink that shipped code or a workflow adds or changes, or says "none".
- Every untrusted value that reaches a sink satisfies the standards section for that sink.
- Every new allowlist entry, `# zizmor: ignore`, `no-release` label, or weakened or deleted assertion has its reason stated.
- A `review` rule the change makes checkable has its test, named in the standards.

The title passes `scripts/pr-title.ts`, and the version and changelog pass `scripts/release-gate.ts` ([Releases](docs/engineering-standards.md#releases)); read those scripts for the exact format.

Before merge, every rule in [Pull requests](docs/engineering-standards.md#pull-requests) holds.
