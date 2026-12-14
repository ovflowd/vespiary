<p align="center">
  <img src="docs/assets/logo.svg" alt="" width="160">
</p>

# Vespiary

[![CI](https://github.com/ovflowd/vespiary/actions/workflows/ci.yml/badge.svg)](https://github.com/ovflowd/vespiary/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/ovflowd/vespiary/badge)](https://scorecard.dev/viewer/?uri=github.com/ovflowd/vespiary)
[![License: BUSL-1.1](https://img.shields.io/badge/license-BUSL--1.1-blue.svg)](LICENSE)

Run a team of coding agents on your own machines: one orchestrator, a swarm of
workers, and a queue that survives crashes.

Coding agents get more done in parallel, each on its own branch, but someone has
to hand out the work, keep it going while you're away and ask before anything
risky happens. Vespiary does that. It's a daemon you run on a VM, in a container
or on a few boxes at home.

- An **orchestrator** agent stays running, plans the work and talks to Vespiary
  through its MCP server.
- **Worker** agents run jobs from a priority queue, each in its own git worktree
  of one of your projects. A crash or a reboot never loses a job.
- You follow and steer it from **WhatsApp, Telegram, Discord or Slack**, from a
  **dashboard** that only takes passkeys, or from the **CLI**, which can change
  everything the dashboard can.

Claude Code, Codex, OpenCode and Grok can each take either role, and the two
roles can use different ones. Perplexity runs read-only research jobs, or either
role with a Perplexity Agent API model ([docs/providers.md](docs/providers.md)).

> [!WARNING]
> Vespiary runs coding agents with your provider accounts and git credentials,
> and lets the people in your chat groups steer them. Its confirmation gate and
> approvals stop mistakes and prompt injection, not a determined attacker who
> already runs code as the agents' user. Read [docs/security.md](docs/security.md)
> before you give it a token. The WhatsApp bridge uses an unofficial protocol, so
> the number can be banned. Vespiary is not affiliated with Anthropic, OpenAI,
> xAI, Perplexity, the OpenCode project or any chat platform.

## What you need

- Linux (x64 or arm64) with Node.js 24.12 or later, git and tmux
- At least one agent CLI and an account for it:
  [docs/providers.md](docs/providers.md) lists what each provider needs
- Optional: a bot on WhatsApp, Telegram, Discord or Slack

## Install

There is no release yet, so install from a clone:

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
npm ci --omit=dev
npm install --global .
```

Then set up this machine. `init` asks for the orchestrator and swarm providers,
your first project and who owns the instance, and offers to install the agent
CLIs and a systemd user service. It prints the dashboard URL and, when it started
the service, a one-time setup code:

```sh
vespiary init
loginctl enable-linger "$USER"   # keep the service running after you log out
```

If you skipped the service, run `vespiary daemon`, then `vespiary setup-code`.
Open the dashboard, enter the setup code and register a passkey.
[docs/getting-started.md](docs/getting-started.md) walks through it, including
the first chat channel. `vespiary init --help` lists the flags for an unattended
setup.

| Where                                             | Guide                                                          |
| ------------------------------------------------- | -------------------------------------------------------------- |
| Docker, Docker Desktop, Rancher Desktop, OrbStack | [docs/deployment/docker.md](docs/deployment/docker.md)         |
| Kubernetes, with the Helm chart                   | [docs/deployment/kubernetes.md](docs/deployment/kubernetes.md) |
| Coder, as a Docker or Azure VM template           | [docs/deployment/coder.md](docs/deployment/coder.md)           |
| A Linux machine or VM, with systemd               | [docs/deployment/bare-metal.md](docs/deployment/bare-metal.md) |
| Several machines                                  | [docs/cluster.md](docs/cluster.md)                             |

## Usage

```sh
vespiary status                            # the orchestrator, the queue and today's usage
vespiary queue add -p web "Fix the flaky date test in src/calendar"
vespiary queue move <job> top              # reorder, or change priority with queue prio
vespiary jobs logs <job> --follow          # a job's live log
vespiary orchestrator use claude           # the orchestrator's provider, from its next restart
vespiary swarm use codex                   # and the workers'
vespiary doctor                            # check everything, with the fix for what's missing
```

| Commands                                                                 | What they cover                                                        |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `init`, `daemon`, `status`, `doctor`, `install`, `setup-code`, `version` | Setting up and running a node                                          |
| `queue`, `jobs`, `requests`, `approvals`, `board`, `events`              | The work: what's queued, running, parked or waiting                    |
| `orchestrator`, `swarm`, `providers`, `accounts`                         | Which agents run, with which credentials                               |
| `projects`, `people`, `messaging`                                        | Repositories, humans and their roles, chat channels                    |
| `config`, `secrets`, `tokens`, `auth`, `security`, `signer`              | Every setting, credentials, API tokens, passkeys, gate, commit signing |
| `nodes`, `executor`, `metrics`, `usage`, `audit`, `janitor`              | Cluster nodes, load, tokens and cost, the audit log, disk cleanup      |
| `mcp`                                                                    | The tools Vespiary's MCP server offers each token role                 |

Every read takes `--json`, and every command that talks to the daemon works over
the local socket or, with `--url` and a token, from another machine. [docs/cli.md](docs/cli.md) has the
full reference and [docs/dashboard.md](docs/dashboard.md) the dashboard.

## How it works

```mermaid
flowchart LR
  people[Chat, dashboard, CLI] <--> api[Vespiary daemon:<br/>API, MCP, queue]
  api <--> store[(SQLite or<br/>PostgreSQL)]
  orchestrator[Orchestrator agent<br/>in tmux] -- MCP --> api
  api -- starts --> workers[Worker agents,<br/>one worktree each]
  workers -- MCP: progress, questions --> api
```

One daemon per machine runs the API, the MCP server, the dashboard and the queue.
The orchestrator never runs shell scripts to manage work: it reads requests,
queues jobs, reads results and asks people through MCP tools. Jobs run as their
own processes, so restarting or upgrading the daemon never stops them. When the
orchestrator goes quiet with work waiting, Vespiary wakes it up, and restarts it
if that doesn't help.

On several machines, the nodes share a PostgreSQL database and one of them runs
the orchestrator; if it goes down, another takes over. Or a main machine runs
everything and the others only take jobs.
[docs/architecture.md](docs/architecture.md) and [docs/cluster.md](docs/cluster.md)
have the details, and [docs/mcp.md](docs/mcp.md) and [docs/api.md](docs/api.md)
the interfaces.

## Something not working?

`vespiary doctor` checks the node and prints the fix for what's missing, and
`vespiary status` shows what the orchestrator and the queue are doing. To report
a bug, see [CONTRIBUTING.md](CONTRIBUTING.md), and for a security problem,
[SECURITY.md](SECURITY.md).

## Development

```sh
npm ci
node --run test
node --run lint
node --run format:check
node --run typecheck
```

The tests use a fake agent CLI and an in-memory chat platform, so they need no
account, network or real agent. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code in this repository is under the [Business Source License 1.1](LICENSE). The agent CLIs
Vespiary runs are installed separately, under their vendors' terms, and you need
your own accounts with them. Claude, Codex, Grok, Perplexity, WhatsApp,
Telegram, Discord and Slack are trademarks of their owners.
