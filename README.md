# Vespiary

[![CI](https://github.com/ovflowd/vespiary/actions/workflows/ci.yml/badge.svg)](https://github.com/ovflowd/vespiary/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/ovflowd/vespiary/badge)](https://scorecard.dev/viewer/?uri=github.com/ovflowd/vespiary)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

One orchestrator agent, a swarm of coding agents, and a queue that survives crashes. Self-hosted, on
one machine or a few.

A vespiary is a wasp's nest: one queen coordinating a swarm of workers. Vespiary turns a VM, a
container, a box under your desk or a small cluster of them into that nest:

- an **orchestrator** agent (Claude Code, Codex, OpenCode, Grok or Perplexity) runs long-lived and
  coordinates the work through Vespiary's MCP server;
- a **swarm** of worker agents, of the same or another provider, runs jobs from a crash-safe
  priority queue, each in its own git worktree of one of your projects;
- people talk to it over **WhatsApp, Telegram, Discord and Slack** (groups, direct messages, files,
  voice notes) and a **passkey-only web dashboard**, and approve risky actions from their phone;
- **everything the dashboard can change, the CLI can change too**, so it scripts, works over SSH and
  fits GitOps.

> [!WARNING]
> Vespiary runs coding agents with your provider accounts and git credentials, and lets people in
> your chat groups steer them. The confirmation gate and approvals stop mistakes and prompt
> injection, not a determined attacker who already runs code as the agents' user. As a system
> service, jobs run as a second user that cannot read Vespiary's keys or its admin socket; the
> orchestrator, user installs and containers share the daemon's user. Read
> [docs/security.md](docs/security.md) before you give it a token. The WhatsApp bridge uses an
> unofficial protocol, and the number can be banned. Vespiary is not affiliated with Anthropic,
> OpenAI, xAI, Perplexity, the OpenCode project or any chat platform.

## Why

It started as a private VM that ran a Claude Code orchestrator, a queue of Codex jobs and a WhatsApp
bridge, glued together with bash and Python. It worked, and it taught a lot: orchestrators go quiet
and need waking, jobs die with reboots, reviews loop forever without a cap, approvals need a human
who is not an agent, and a git config written by one job breaks the next one. Vespiary keeps those
lessons and drops the glue. It is one Node.js daemon with a real queue, any provider, any chat
platform, and a cluster mode. [Migrating from codex-vm](docs/migrating-from-codex-vm.md) maps the
old pieces to the new ones.

## Features

| Area         | What you get                                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue        | Priorities and manual ordering, retries with backoff, parking, fenced leases. A crash, a reboot or a lost node never loses a job, and a node that loses a lease stops its job first.                  |
| Jobs         | One git worktree and branch per job, read-only jobs, per-job agent token, live log tail, result report, tokens and cost, CPU and memory per job. Jobs outlive daemon restarts and upgrades.           |
| Orchestrator | Runs in tmux (or headless, one turn per wake). A guard nudges it when it idles with work waiting and restarts it when nudges don't help. Adversarial reviews with a round cap.                        |
| Providers    | Claude Code, Codex, OpenCode (any model it supports), Grok, Perplexity. Several accounts per provider, picked by weight, with cooldown after rate limits.                                             |
| Chat         | WhatsApp, Telegram, Discord and Slack. Progress in groups, questions in DMs, slash commands, approvals by reply, quote or 👍 / 👎, files checked by content, voice notes transcribed.                 |
| Dashboard    | Passkey-only. Queue with reordering and priorities, live job logs, orchestrator pane, approvals, usage charts, nodes, accounts, chat setup with a live WhatsApp QR, settings, audit log.              |
| CLI          | Every dashboard action, `--json` on every read, works over the local socket or remotely with a token.                                                                                                 |
| MCP          | Status, queue, jobs, requests, approvals and notifications for any MCP client, filtered by the token's role.                                                                                          |
| Security     | A Claude Code hook that denies credential access and asks a human for admin or destructive actions, encrypted secrets, roles, audit log. Optional commit signing that keeps the key away from agents. |
| Cluster      | Standalone, members sharing PostgreSQL with orchestrator failover, or satellites that lease jobs from a primary over HTTPS.                                                                           |
| Deploy       | npm package, container image, Compose, Helm chart, Coder templates, systemd units.                                                                                                                    |

## Quick start

You need Node.js 24.12 or later, git and tmux, and at least one agent CLI with an account.

```sh
curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
```

The script installs the `vespiary` package (under `~/.local` when npm's global folder is not
yours; it never runs `sudo`) and starts `vespiary init` on your terminal, which asks for the
orchestrator and swarm providers, your first project and an owner, then prints the dashboard URL
and a one-time setup code.
`vespiary init --help` lists the flags for an unattended setup. Then:

```sh
vespiary daemon                      # or: vespiary install service --systemd-user
vespiary queue add -p web "Fix the flaky date test in src/calendar"
vespiary status
```

Open `http://localhost:7700`, enter the setup code and register a passkey.
[docs/getting-started.md](docs/getting-started.md) walks through it, including the first chat
channel.

Other ways to run it:

| Target                                            | Start here                                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Docker, Docker Desktop, Rancher Desktop, OrbStack | [docs/deployment/docker.md](docs/deployment/docker.md): `docker compose up -d`                           |
| Kubernetes                                        | [docs/deployment/kubernetes.md](docs/deployment/kubernetes.md): the Helm chart in `deploy/helm/vespiary` |
| Coder                                             | [docs/deployment/coder.md](docs/deployment/coder.md): a Docker template and an Azure VM template         |
| A Linux box or VM                                 | [docs/deployment/bare-metal.md](docs/deployment/bare-metal.md): systemd, users, signing                  |
| Several machines                                  | [docs/cluster.md](docs/cluster.md): which mode to pick                                                   |

## How it works

```mermaid
flowchart LR
  subgraph people[People]
    chat[WhatsApp, Telegram,<br/>Discord, Slack]
    web[Dashboard<br/>passkeys]
    cli[CLI]
  end
  subgraph node[Vespiary daemon]
    api[REST API, SSE,<br/>MCP server]
    msg[Messaging]
    orch[Orchestrator guard]
    exec[Executor]
    store[(SQLite or<br/>PostgreSQL)]
  end
  orchagent[Orchestrator agent<br/>in tmux]
  jobs[Worker agents<br/>one worktree each]

  chat <--> msg
  web <--> api
  cli <-- unix socket or token --> api
  msg --> store
  api --> store
  orch -- wakes, restarts --> orchagent
  orchagent -- MCP --> api
  exec -- leases jobs --> store
  exec -- starts --> jobs
  jobs -- MCP: progress, requests --> api
```

One daemon per machine hosts the API, the MCP server, the dashboard and the modules. The
orchestrator agent never runs shell scripts to manage work: it reads requests, queues jobs, reads
results and asks people through MCP tools. Jobs run as separate processes with their own agent
token, so a daemon restart or upgrade never kills them. Every state change is an event in the store,
which is how the dashboard, chat progress and other nodes stay in sync.

[docs/architecture.md](docs/architecture.md) has the modules, the queue's state machine, crash
recovery and failover.

## Documentation

- [Getting started](docs/getting-started.md), [configuration](docs/configuration.md),
  [CLI](docs/cli.md), [dashboard](docs/dashboard.md)
- [Providers](docs/providers.md) and [chat platforms](docs/messaging.md), with the bot setup for
  each
- [REST API](docs/api.md) and [MCP](docs/mcp.md)
- [Cluster](docs/cluster.md) and deployment on [Docker](docs/deployment/docker.md),
  [Kubernetes](docs/deployment/kubernetes.md), [Coder](docs/deployment/coder.md) and
  [bare metal](docs/deployment/bare-metal.md)
- [Security](docs/security.md), [architecture](docs/architecture.md) and
  [migrating from codex-vm](docs/migrating-from-codex-vm.md)

## Status

Early. The pieces are tested on their own and together with fake agents and a fake chat platform,
and the container, chart and Compose files are linted and rendered in CI, but there is no release
yet and nothing has run for weeks under real load. Expect rough edges, and pin a version for anything
you rely on; each version's changes are in its notes on the
[releases page](https://github.com/ovflowd/vespiary/releases). Supported: Linux (x64, arm64) with
Node 24 and 26. macOS should work for a single node without systemd; Windows is untested.

## Development

```sh
npm ci
node --run test
node --run lint
node --run format:check
node --run typecheck
```

The tests use a fake agent CLI and an in-memory chat platform, so they need no account, no network
and no real agent. See [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) to report
a vulnerability.

## License

The code in this repository is under the [MIT license](LICENSE). The agent CLIs Vespiary runs are
installed separately and are under their vendors' terms; you need your own accounts. Claude, Codex,
Grok, Perplexity, WhatsApp, Telegram, Discord and Slack are trademarks of their owners.
