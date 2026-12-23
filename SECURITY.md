# Security policy

See [Licenses and credits](docs/legal.md) for account responsibility and service terms.

## Reporting a vulnerability

Please report a vulnerability privately, through
[GitHub's private vulnerability reporting](https://github.com/ovflowd/vespiary/security/advisories/new),
and not in a public issue. Include what you found, how to reproduce it and what it affects. You will
get an answer within a week.

If that page does not open, open an issue that only says you have a security problem to report,
with no detail, and we will arrange a private channel.

## Scope

Vespiary runs coding agents with your provider accounts, git credentials and chat bots, and lets
people reach them from chat and a web dashboard. In scope are problems in this repository's code,
for example a way to:

- reach the REST API, the MCP endpoint or the dashboard without a passkey session or a token, or do
  more than a token's role allows;
- get a passkey registered without the setup code or an invite, or reuse a web session after logout;
- read a secret's plaintext through the API, the CLI, the dashboard, the logs or an event;
- approve a gated action without being an `owner` or `approver`, from a direct message when
  `messaging.approvals.inDm` is off, with a reference that is expired or belongs to another
  approval, or by making an agent produce the approval;
- make the router hand a message from an unknown sender to the orchestrator, or treat an attachment
  as anything but data;
- make a job write outside its worktree and scratch folder through Vespiary itself, or make a stale
  node overwrite a job another node holds;
- make the Compose files or the Helm chart, as shipped, publish port 7700 beyond the host's loopback
  or the cluster, run as root or mount more than they need.

The confirmation gate matches command text, so getting around it with an obfuscated command is a
[known limit](docs/security.md#limits), not a vulnerability, unless it defeats a rule the docs say
holds.

Problems in the agent CLIs (Claude Code, Codex, OpenCode and others), in the chat platforms and
their libraries, in Node.js, PostgreSQL, Docker or Kubernetes belong to those projects.

## What Vespiary protects

[docs/security.md](docs/security.md) has the threat model: who holds which credential, what an agent
can and cannot reach, how approvals work, and the risk of the unofficial WhatsApp protocol.

## Supported versions

The latest release. Fixes land on `main` first and ship in the next release.
