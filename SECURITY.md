# Security Policy

## Report a vulnerability

Report it privately through [GitHub's vulnerability reporting](https://github.com/sha1n/pi-fieldkit/security/advisories/new). Do not open a public issue or pull request for a security-sensitive report.

Include the package version or commit, the pi version, the steps to reproduce, and what an attacker gains.

## Supported versions

Only the latest release receives fixes.

## Scope

These extensions run inside the pi process with the permissions of the user who started it. Pi's own [security documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) describes that model.

In scope are defects in this package that give an attacker something the local user did not grant, for example:

- Content from a repository, a session file, a remote service or a model response that runs a command, writes outside its directory, or sends a credential somewhere it does not belong.
- Terminal escape sequences from such content that reach the terminal.
- Project-supplied files that take effect without the project being trusted.
- A subagent that gets tools or trust its parent session does not have.

Out of scope are prompt injection that only changes what the model says, the absence of a sandbox, and the behavior of pi itself or of other extensions; report pi issues under pi's [security policy](https://github.com/earendil-works/pi/blob/main/SECURITY.md).
