---
name: review-pr
description: Review unpushed changes of this repository against its security rules and standards, and report the findings locally. Use when asked to review a branch, a pull request or changes here, or before a push.
---

# Review a change before it is pushed

You are the reviewer, a different agent than the author. Your output is a
findings report returned to the author or the user. Never post reviews,
comments or threads to GitHub. Review the change, leave the fixing to the
author.

The rules are in `docs/engineering-standards.md`. Read its "Threat model",
"Security rules", "Pull requests", "Tools", "UI" and "Module loading"
sections before step 1; this skill is the procedure.

## 1. Collect the change

The change is every commit on the branch that `origin/main` lacks, plus any
uncommitted work:

```sh
git fetch origin
git rev-parse HEAD
git log --oneline origin/main..HEAD
git diff origin/main...HEAD
git status --short && git diff HEAD
```

Read every changed file in full, not only its hunks, and the callers of each
changed function. Done when you can say what each changed file now does.

Running the change runs its code with your permissions. Run `npm run check`
only for the owner's own local work. For a pull request someone else pushed,
read it with `gh pr diff <n>` and `gh pr view <n> --json headRefOid,body`
(both read-only), review by reading and rely on the CI results; its
`headRefOid` is the sha you report.

## 2. Build the sink inventory

List every place the diff adds or changes one of these. This list is the spine
of the review; an empty list is a valid result for a change that touches none.

| Sink | Look for |
| --- | --- |
| Process | `pi.exec`, `spawn`, anything from `node:child_process`, argv built from variables |
| Network | `fetch`, URL construction, headers, base URLs, redirects |
| File | `fs` reads and writes, `join`/`resolve` with a non-constant part, temp files, `rm` |
| Terminal | strings reaching `Text`, `render()`, `notify`, `setStatus`, `setWidget`, `setEditorText`, OSC 8 links |
| Model | tool results, `sendMessage`, prompt text, tool descriptions and guidelines |
| Session | `appendEntry`, and every read of `getEntries()` or `getBranch()` |
| Trust | project files or settings that change behavior, `isProjectTrusted`, subagent launch flags |
| Workflow | `.github/**`, `scripts/**` run by CI, tokens, permissions, `uses:` |
| Dependency | `package.json`, `package-lock.json` |
| Test and CI code | what `test/**` and `scripts/**` newly execute, import, read or write when CI runs them |

Compare the list with the "Security" section of the pull request body, or the
draft the author gave you when the pull request does not exist yet. A sink in
shipped code or a workflow that the author did not declare is a finding; with
no draft, report the inventory as what the section must declare. Test and CI
code needs no declaration, but you review it the same way.

## 3. Trace each sink

For each sink, trace every value that reaches it back to its source and name
the source: constant, the user's own settings, or untrusted (the model, the
repository, a session file, a remote service). For each untrusted value, find
the rule in `docs/engineering-standards.md` "Security rules" that covers the
sink and point at the line
that satisfies it. A rule with no satisfying line is a finding.

Then try to break it. Write the hostile input down in the finding:

- a value that starts with `-`, or contains `..`, `/`, NUL, a newline or a comma
- `\x1b]0;x\x07`, `\x9b2J`, `\r` and `\x7f` in any displayed string
- a 100 MiB response, a stream that never ends, a FIFO or `/dev/zero` as a file
- a redirect, an `http:` base URL, an error body that echoes the request
- a crafted session entry, a project file present without a trust decision
- a second concurrent call, an abort halfway, a reload halfway

Done when every sink has either a satisfying line or a finding.

## 4. Check the standards

Check these sections of `docs/engineering-standards.md`: "Tests and docs",
"Releases", "Public interface", "Tools", "UI" and "Module loading", and the
opening paragraph's rule that a change making a `review` rule checkable adds
the test and names it there. Run the tests and the typecheck when step 1
allows, else read the `test` check. In "Pull requests", the review rule is this
procedure and the thread rule is a merge requirement; neither is a check of
the change. Done when each rule checked holds or has a finding.

## 5. Report the findings

Confirm `HEAD` and the working tree are still what you read; if they moved,
review the new changes first. Return one report, in your reply, never to
GitHub. List each finding as `path:line`, stating the rule, the hostile input
or failing case, and what would satisfy the rule. Prefix it with its severity:

- `blocking:` a rule in `docs/engineering-standards.md` is broken, a test is missing, or behavior is wrong
- `question:` you could not establish whether a rule holds
- `note:` an improvement the author may decline

Open the report with `Reviewed <HEAD sha>. Sinks: <the inventory>. Findings:
<b> blocking, <q> question, <n> note.`, adding `plus uncommitted changes`
after the sha when you reviewed any. Report even with no findings: that line
is the record of what was reviewed and checked. The author answers every
finding before the push. For a pull request someone else pushed, the report
goes to the owner, who answers or relays each finding before the merge.

## 6. Re-review

When the author answers, read what changed since the commit you reviewed with
`git diff <reviewed sha>` (for a pull request someone else pushed, `gh pr diff
<n>` once its `headRefOid` has moved) and repeat steps 2 to 4 for it. Mark a finding closed
when it is fixed or the author's reason holds; otherwise restate it.

Done when every finding is closed, or the open ones are listed in a new report
for the owner to decide; a `blocking:` finding you hold open stops the push or
the merge until the owner decides.
