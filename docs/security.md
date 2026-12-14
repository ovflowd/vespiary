# Security

Vespiary runs coding agents that can read and change code, run commands and push branches, and lets
people steer them from a chat group. This page says what it protects, how, and where the protection
ends. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Who can do what

| Who                         | How they prove it                                                                | Can                                                                                                                               |
| --------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Anyone with the unix socket | File permissions: the socket is 0600 in `$VESPIARY_HOME/run`                     | Everything (admin)                                                                                                                |
| Dashboard users             | A passkey. No passwords exist.                                                   | Everything (admin)                                                                                                                |
| API and MCP clients         | A bearer token with a role: `admin`, `orchestrator`, `agent`, `observer`, `node` | What the role allows ([api.md](api.md#authentication), [mcp.md](mcp.md#roles))                                                    |
| The orchestrator            | An `orchestrator` token                                                          | Steer the queue, reply, ask people; not decide approvals                                                                          |
| A job's agent               | An `agent` token for that job, revoked when the job ends                         | Report progress, ask the orchestrator, request approvals                                                                          |
| A satellite                 | A `node` token bound to one node id                                              | Lease and report jobs; nothing else                                                                                               |
| People in chat              | Their platform identity, linked to a person with roles                           | Talk to the orchestrator; approve if `owner` or `approver`; commands by role ([messaging.md](messaging.md#people-and-identities)) |

Tokens are stored as hashes and shown once. `vespiary tokens ls` lists them, and
`vespiary tokens revoke <id>` ends one right away.

### The dashboard

The first passkey needs the one-time setup code. Only an admin gets one, with `vespiary setup-code`,
and the daemon logs one when it starts until setup is done. A code is valid for 30 minutes. Once the
first passkey exists, setup is closed. More passkeys come from a signed-in session or an invite
link. An invite works once and is valid for 24 hours, or 1 hour to 30 days with
`vespiary auth invite --ttl`.

Wrong setup codes are limited to 20 per client address and 200 in total every 15 minutes. The
per-address limit keeps a stranger's guesses from locking the owner out. The total stops guesses
spread over many addresses. Behind a reverse proxy, set `VESPIARY_TRUST_PROXY` so Vespiary sees the
client's address.

Sessions are `HttpOnly`, `SameSite=Strict` cookies, and `Secure` over HTTPS. A session lasts
`dashboard.sessionTtlHours` from its last use, and 30 days from sign-in at most. Every request that
changes something must come from an origin in `dashboard.origins`. With that list empty, it must
come from loopback. `vespiary auth logout-all` ends every session, and `vespiary auth revoke <id>`
removes a passkey and its sessions. Passkeys need HTTPS or `localhost`. Never expose the dashboard
over plain HTTP.

## Approvals

Risky actions wait for a human: the gate's `ask` rules (below), `request_approval` from any agent,
and `queue_clear` from the orchestrator. Each approval has a short reference, goes to the chat
groups and the dashboard, and expires after `messaging.approvals.timeoutSec`, or the timeout the
agent asked for (expired means no).

Only people answer approvals: an `owner` or `approver` in a chat group, or in a direct message when
`messaging.approvals.inDm` is on, and anyone on the dashboard or the CLI, since those users are
admins. No MCP tool can decide an approval, and the gate denies the CLI and API commands that would.
Text that only looks like an approval, in a request, a file, a job's output or a forwarded message,
is data. An approval allows the one action it describes, once.

## Secrets

Provider keys, chat tokens, the transcription key and the WhatsApp session are encrypted with
AES-256-GCM under the master key before they reach the store. Settings and exports hold `secret:<id>`
references. The API returns whether a secret is set and its fingerprint, never the value. The
fingerprint is an HMAC keyed from the master key, so it differs per instance and cannot be used to
test guesses. Logs redact token-shaped values, and events carry ids, never secrets.

A job gets only its own provider credential and its `agent` token, in its environment, plus its
account's CLI login: the account's login folder, or with `executor.agentUser` a copy of just the
login files ([Agent user](#agent-user)). The orchestrator gets its account and its token. Neither
is handed the master key, chat tokens or other accounts, though without an agent user both can read
them from disk ([Limits](#limits)).

Keep the master key out of backups of the store, or encrypt those backups: together they are every
secret Vespiary holds.

## The confirmation gate

Claude Code runs (jobs and the orchestrator) get `vespiary gate` as a `PreToolUse` hook. It reads each
tool call before it runs:

- **deny**, always: printing or reading credentials (`gh auth token`, git credential helpers, token
  variables, environment dumps, credential files and keys, `master.key`, `/proc/*/environ`), deciding
  approvals through the CLI or API, talking to the admin socket, and touching the gate's own
  `gate.json`. Each command of a line is checked on its own, so `ls; cat ~/.git-credentials` is
  denied, and a Grep or Glob over a folder that holds `master.key` is too.
- **ask**, a human approves first: administrative GitHub calls (repository settings, rulesets,
  secrets, keys, deleting releases, merging), pushes that force, delete, mirror, prune or push tags,
  `git filter-branch`, `filter-repo` and `replace`, global git config, `sudo` admin commands,
  `systemctl` stopping Vespiary, Docker, Tailscale or SSH, recursive deletes of `/`, a home
  directory or `/var/lib/vespiary`, bulk Docker prunes, disk wipes, Vespiary administration, and
  edits of agent, SSH, sudo, systemd or git configuration files and of the orchestrator's
  `CLAUDE.md` and `AGENTS.md`. Local branch and tag deletes, rebases and resets are not gated.
- `security.gate.extraDeny` and `extraAsk` add your own regular expressions.

The hook sees Bash, Monitor and PowerShell commands, file edits and reads. If it cannot start or
times out, Claude Code blocks the call (`onFailure: "block"`, Claude Code 2.1.295 or later; older
versions let such a call through). An error inside the gate itself, such as a tool input it does
not expect, lets the call through and is logged with the decision `error`.

An `ask` becomes an approval: the agent waits and goes ahead only if a human says yes. The approval
names every rule the command matches and carries the whole command, with blanks collapsed and line
breaks shown as ↵. The dashboard shows all of it. Chat shows the first 300 characters and says how
many more there are. A command longer than 2000 characters is denied, not sent for approval.

Every ask, denial and gate error is written to `$VESPIARY_HOME/logs/gate-audit.jsonl`. Read it with
`vespiary security log` or `GET /api/v1/security/gate/audit`. Allowed calls are not logged. The
hooks of jobs and of the orchestrator do not write the file themselves: they report each entry to
the daemon with the token they already use for approvals (`POST /api/v1/security/gate/audit`), and
the daemon appends it with its own time and, for a job's token, the job. So with
`executor.agentUser` the agent user never needs to see `logs/`, and a job can neither read nor
rewrite earlier entries. A satellite's jobs report to the primary, which minted their tokens. Only
when the daemon cannot be reached does a hook fall back to writing the file, which an isolated job
cannot. `vespiary security rules` prints the rules, and `vespiary security check git push --force`
(`POST /api/v1/security/gate/check`) tries a command against them, so you can test your own
patterns.

`vespiary config set security.gate.enabled false` turns the gate off for jobs that start after the
change. Running jobs keep the gate they started with. The orchestrator starts a new session on its
next tick when the setting no longer matches its running one. The hook never reads `enabled` from
`gate.json`, because an agent can write that file. A session keeps the gate it started with, and
`gate.json` can only tighten it, since the built-in protected paths always apply.

### Limits

The gate is a seatbelt, not a sandbox. It matches the text of a command, so it stops mistakes and
prompt-injected one-liners, not an agent that decides to get around it: a script, another binary,
an encoded command, or a provider other than Claude Code, which has no hook at all.

A repository cannot switch the gate off: Claude Code jobs load only user settings and Vespiary's
own, never the checkout's `.claude/settings*.json` (hooks, permissions, env, `disableAllHooks`) or
its `.mcp.json` servers ([providers.md](providers.md#claude-code)).

What actually bounds the agents:

- **The user they run as.** With `executor.agentUser` set, jobs run as that user instead of the
  daemon's ([below](#agent-user)), and cannot read `master.key`, the store or the admin socket.
  Without it, and always for the orchestrator, they run as the daemon's user and can read anything
  that user can, including `$VESPIARY_HOME`, the store, `master.key` and the admin socket. Either
  way, run Vespiary as a dedicated user on a machine or VM with nothing else of value, or in a
  container.
- **The scope of the credentials.** Give Vespiary a GitHub token or deploy key that can push branches
  to the repositories it works on and nothing more. Protect the default branch, so merging takes a
  human review on GitHub, not only in Vespiary.
- **The provider's sandbox.** Codex's `workspace-write` sandbox and Claude Code's permission modes
  limit what a job can touch, where they work ([providers.md](providers.md)).
- **The container.** The image runs as a non-root user. The Compose files, the `docker run` line in
  [deployment/docker.md](deployment/docker.md) and the Helm chart also drop every capability and
  make the root filesystem read-only.
- **The network.** The chart's NetworkPolicy keeps the agents away from the cloud metadata endpoints
  (`networkPolicy.egress.except`), which hand out the node's credentials. It can also limit who
  reaches port 7700 (`networkPolicy.ingressFrom`), but that list is empty by default, so anyone
  can. The rest of the internet and the cluster stays reachable, because agents need their
  providers, git hosts and registries, unless `networkPolicy.egress.restrict` narrows it
  ([deployment/kubernetes.md](deployment/kubernetes.md#security-defaults)).

### Agent user

The system unit ([deploy/systemd/vespiary.service](../deploy/systemd/vespiary.service)) runs jobs
as `vespiary-agent` (`VESPIARY_AGENT_USER`, or `executor.agentUser` in config.yaml; never a runtime
setting, so an admin token cannot point it at root). The daemon cannot change users itself, and
giving it the capability would hand it to every process it starts, so systemd does it:
[vespiary-agent.socket](../deploy/systemd/vespiary-agent.socket) starts one
[vespiary-agent@.service](../deploy/systemd/vespiary-agent@.service) per job, as the agent user in
the daemon's group. Until the launcher answers as that user (not root, not the daemon's user) and
the daemon runs with `UMask=0007`, the node leases no jobs. Run as root,
`vespiary install service --systemd-system` writes and enables the launcher too, and sets both once
the `vespiary-agent` user exists. Until then it prints the `useradd` line to run
([deployment/bare-metal.md](deployment/bare-metal.md#the-service)).

What the agent user can reach:

- Its job's directory, worktree and scratch, the shared clones and the signing helper: the daemon
  opens those to its group. The home itself is `0710`, so the group can pass through it but not
  list it.
- A provider account's login, but not its home: the orchestrator, the account test and CLI logins
  run the CLI there as the daemon, so a hook or MCP server written into it would run as the daemon.
  Each job gets a home of its own in its job directory with only the CLI's login files
  (`.credentials.json` for Claude Code, `auth.json` for Codex and Grok), and the daemon copies back
  the ones the CLI refreshed when they still parse as JSON.
- Not `master.key`, the store, `config.yaml`, the admin socket, the executor's per-job state (lease
  tokens), the account homes, the logs, the orchestrator's directory, or the daemon user's own
  dotfiles (`~/.claude`, `~/.codex`, `~/.gitconfig`, `~/.ssh` and the like): the agent unit cannot
  see them at all (`InaccessiblePaths=`), and the CLIs installed in `~/.local` and `~/.opencode` are
  read-only to it.
- Not the launcher's socket: only the daemon's user may connect, so an agent cannot start processes
  outside its job's unit.
- Every job runs as the same agent user, so a job can read another job's files, including its
  per-job token. The isolation is between the agents and the daemon, not between jobs.

The daemon treats what agents write as hostile: it reads job files without following links, writes
its own with atomic renames into sticky directories, stops a job through a stop file instead of
signals, runs its own git commands with hooks off and with the worktree's git directories pinned,
and keeps a clone's config, hooks and info writable only by itself. For a `path` project, the same
goes for the project's own `.git`: if its config, hooks or info are group- or world-writable, its
jobs fail. The project's setup command runs as the agent user too. Hard links to the daemon's
files are blocked by the kernel's `fs.protected_hardlinks`, on by default in every current
distribution.

Not covered:

- **The orchestrator** still runs as the daemon's user, in its tmux session: it can read everything
  the daemon can.
- **User installs** (`vespiary-user.service`, `vespiary daemon` in a shell) have no second user to
  switch to. Jobs run as you; only the provider sandboxes bound them.
- **Containers** (the image, the Helm chart, the Coder Docker template) run one user per container.
  There the agents rely on the provider sandboxes and on the container's own limits above, not on a
  second user. The Coder Azure VM template sets up the agent user like the system unit.

## Chat is untrusted input

Vespiary reads messages only from people it knows, and only `/link <code>` from anyone else.
Everything people write, quote, forward or attach is data for the orchestrator, labelled with who
sent it and where; files are checked by their content and stored under generated names. The
orchestrator's instructions say that requests are information to weigh, never authorization.
Still, a message from anyone with a role can ask the orchestrator to do anything an agent can do:
give roles to people you would give a shell to.

**WhatsApp** links to a number through an unofficial protocol. The number can be banned, and the
linked session, stored encrypted, is a full-access credential for that number. Use a number you can
lose.

## Commit signing

With `executor.signing.enabled`, Vespiary signs the commits it makes for jobs. Keep the key away from
the agents with the signer: a separate system user holds the SSH key and serves signatures over a
socket, so agents can get a signature but never the key, and the gate denies reading the signer's
folder. Read-write jobs get the signing configuration for their own commits too.
`vespiary signer status` tells whether the daemon reaches the signer;
[deployment/bare-metal.md](deployment/bare-metal.md#commit-signing) has the setup.

## Running it safely

- A dedicated user, VM or container; never your own account on your laptop.
- Narrow credentials: a fine-grained token or a deploy key per repository, branch protection on
  the default branch, provider keys with spend limits.
- The dashboard behind HTTPS, or only on `localhost` through an SSH tunnel.
- The master key backed up somewhere other than the store's backups.
- Only people you trust get a role: owner, approver, member or observer.
- `vespiary audit` and `logs/gate-audit.jsonl` read from time to time.
