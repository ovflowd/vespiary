<p align="center">
  <img src="docs/assets/logo.svg" alt="" width="160">
</p>

<h1 align="center">Vespiary</h1>

<p align="center">
  <a href="https://github.com/ovflowd/vespiary/actions/workflows/ci.yml"><img src="https://github.com/ovflowd/vespiary/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/ovflowd/vespiary"><img src="https://api.scorecard.dev/projects/github.com/ovflowd/vespiary/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1-blue.svg" alt="License: BUSL-1.1"></a>
</p>

Vespiary runs a team of coding agents on your own machines. Orchestrator agents
plan the work, worker agents run it from a queue that survives crashes, and you
steer it all from chat, a dashboard or the CLI.

## Why

Coding agents get more done in parallel, but someone has to hand out the work,
keep it going while you're away and ask before anything risky happens. Vespiary
is the daemon that does that. It runs on a VM, in a container or on a few boxes
at home, with your own accounts.

Claude Code, Codex, OpenCode and Grok can each be an orchestrator or a worker.
Perplexity runs research jobs or either role with its Agent API
([providers](docs/providers.md)). Local models run on a node's own GPU through
Ollama, or MLX on a Mac node with Apple silicon, with no account and no cost.

> [!WARNING]
> Vespiary runs coding agents with your accounts and git credentials, and lets
> people in your chat groups steer them. Its confirmation gate and approvals stop
> mistakes and prompt injection, not an attacker who already runs code as the
> agents' user. Read [docs/security.md](docs/security.md) before you give it a
> token. The WhatsApp bridge uses an unofficial protocol, so the number can be
> banned.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/overview-dark.png">
  <img src="docs/assets/screenshots/overview-light.png" alt="The Overview page: counts of running, queued, parked and failed jobs, open requests, pending approvals and tokens today, the running orchestrator with its usage limits, the running jobs, a timeline of the live activity and the nodes">
</picture>

## Features

**Orchestrators and workers**

- One or more **orchestrators**, each with its own provider and account. Open
  requests and finished jobs are shared between them, and one that hits a usage
  limit hands its share to the others
  ([several orchestrators](docs/architecture.md#several-orchestrators)).
- **Workers** run jobs from a priority queue, each in its own git worktree. A
  crash or a reboot never loses a job, and restarting the daemon never stops
  one.
- The orchestrators publish a **board** in Markdown, and the dashboard shows
  each one's live terminal pane.
- **Usage limits**: Vespiary reads each account's 5-hour and weekly windows,
  prefers accounts with more room left, pauses an orchestrator that ran out
  and says when it is back.

**People**

- Follow and steer it from **WhatsApp, Telegram, Discord or Slack**.
- **Trusted users** get aliases, a description the orchestrator reads, and
  permissions of their own (ask, request work, approve, manage the queue),
  limited to some projects, chats or channels. Vespiary enforces them, not the
  agent.
- Risky actions wait for an **approval** in chat, on the dashboard or in the
  CLI.

**Machines**

- **Nodes** join one instance and each pick what they do: run agents, host
  remote runners, share files, or any mix. A node with no agents needs no agent
  CLI or login ([cluster](docs/cluster.md)).
- Satellites keep one outbound **tunnel** to the primary, so a node behind NAT
  needs no open port or VPN. The primary is the **reverse proxy** for its
  nodes: the dashboard, the CLI and the orchestrator only ever talk to it.
- **File sharing**: a node shares the folders its own config names, read-only,
  as an outbox or as an inbox. The orchestrator needs a human's approval for
  everything but outbox fetches ([file sharing](docs/cluster.md#file-sharing)).
- **Remote runners** host claude.ai sessions on your nodes, each in its own
  Unix user, reset between sessions ([runners](docs/runners.md)).
- **GPU containers**: `vespiary install gpu` sets up Docker for NVIDIA or AMD,
  and jobs that ask for the GPU run on a node labelled `gpu`.
- **Local models** through Ollama and MLX, installed with
  `vespiary install runtime`.

**Control**

- A **dashboard** that only takes passkeys, live over server-sent events, in
  light and dark ([dashboard](docs/dashboard.md)).
- A **CLI** that can change everything the dashboard can, locally or against a
  remote daemon ([CLI](docs/cli.md)).
- **Queue history** with filters, and each job's log, result, cost and CPU.
- Provider **sign-in** from the CLI or the dashboard, which shows the login
  link and code for a headless server.

## A look around

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/orchestrator-board-dark.png">
        <img src="docs/assets/screenshots/orchestrator-board-light.png" alt="The orchestrator's Markdown board with what it is doing now, a table of what waits on people, and what is next, above the read-only terminal pane of its tmux session">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queue-dark.png">
        <img src="docs/assets/screenshots/queue-light.png" alt="The Queue page's Active tab: three running jobs, five queued jobs in order with their priority and move, park and cancel buttons, and a parked job with resume and retry">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/integrations-dark.png">
        <img src="docs/assets/screenshots/integrations-light.png" alt="The Integrations page: tabs for all, agents, git, file remotes, CI and chat, then boxes by name for an OpenAI Codex, a Perplexity and a Claude Code account and a GitHub, a GitLab and a Gitea account, each with its kind's icon, its name, what it is, its status (with an icon) and category as tags, what uses it, and Test, Manage and Disconnect; the two subscription accounts also show their usage limits and Sign in, and the Gitea account reads Error with its whole reason, a refused token">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/projects-import-dark.png">
        <img src="docs/assets/screenshots/projects-import-light.png" alt="The Import a project dialog over the projects table: one search over the repositories of every GitHub, GitLab and Gitea account and the file remotes, each result with its host's icon, visibility, default branch and last update, and a notice for the Gitea account whose token was refused">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/nodes-dark.png">
        <img src="docs/assets/screenshots/nodes-light.png" alt="The Nodes page: the leader and satellites with their CPU, memory, disk, tunnel, labels, running jobs, CPU over the last hour, capabilities, and each node's Info, Update, Housekeeping, Files and Drain, plus Remove on satellites">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/runners-dark.png">
        <img src="docs/assets/screenshots/runners-light.png" alt="The Runners page: a claude.ai runner pool with two busy and one idle slot, and a GitHub Actions runner pool with its scope, runner group, labels and git account">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/people-dark.png">
        <img src="docs/assets/screenshots/people-light.png" alt="The People page: a card for each person with their roles, aliases, description, permissions and chat identities, and under Dashboard passkeys each passkey with when it was last used, or an invite link still waiting">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/updates-dark.png">
        <img src="docs/assets/screenshots/updates-light.png" alt="The Updates page: the updates available on each node, with an Update button for agent CLIs and the apt commands for system tools, and the system packages apt can upgrade on this node, with Apply, which asks for an approval, and the last system upgrade on another node">
      </picture>
    </td>
  </tr>
</table>

Every page, in light and dark, is in [docs/dashboard.md](docs/dashboard.md).

## How it works

```mermaid
flowchart LR
  people[Chat, dashboard, CLI] <--> primary
  subgraph primary[Primary node]
    api[Daemon: API, MCP,<br/>queue, reverse proxy]
    orchestrators[Orchestrator agents]
    store[(SQLite or<br/>PostgreSQL)]
    orchestrators -- MCP --> api
    api <--> store
  end
  api -- starts --> workers[Worker agents,<br/>one worktree each]
  workers -- MCP: progress, questions --> api
  nodes[Other nodes: agents,<br/>runners, shared files] -- outbound tunnel --> api
```

One daemon per machine runs the API, the MCP server, the dashboard and the queue.
The orchestrators manage work only through MCP tools: they read requests, queue
jobs, read results and ask people. Jobs run as their own processes. If an
orchestrator goes quiet with work waiting, Vespiary wakes it, then restarts it.

Other nodes join the primary through an outbound tunnel and lease jobs from it.
For failover, several members can share a PostgreSQL database instead, with one
leading at a time. See [docs/architecture.md](docs/architecture.md) and
[docs/cluster.md](docs/cluster.md).

## Quick start

You need Linux (x64 or arm64) with Node.js 24.12 or later, git and tmux, and at
least one agent CLI with an account for it ([providers](docs/providers.md)). A
chat bot is optional.

Vespiary is not on npm. Each [GitHub
release](https://github.com/ovflowd/vespiary/releases) has the package tarball,
its SPDX SBOM, their `SHA256SUMS`, and attestations of the tarball's build
provenance and SBOM ([supply chain](docs/security.md#supply-chain)). The install script
downloads the latest one, checks it against `SHA256SUMS`, installs it with npm
(no `sudo`: it falls back to `~/.local`) and runs `vespiary init`:

```sh
curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
```

Or by hand, with the version you want:

```sh
version=0.1.0
curl -fsSLO "https://github.com/ovflowd/vespiary/releases/download/v$version/vespiary-$version.tgz"
curl -fsSLO "https://github.com/ovflowd/vespiary/releases/download/v$version/SHA256SUMS"
sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify "vespiary-$version.tgz" --repo ovflowd/vespiary   # optional, with the GitHub CLI
npm install --global "./vespiary-$version.tgz"
```

Or from a clone, to run `main`. Install the packed tarball, not the folder:
`npm install --global .` only links to the clone.

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
npm pack --ignore-scripts
npm install --global ./vespiary-*.tgz
```

Then set up the machine, unless the install script already did. `init` asks
for the providers, your first project and the owner, and offers to install the
agent CLIs and a systemd user service. It prints the dashboard URL and, if it
started the service, a one-time setup code:

```sh
vespiary init
loginctl enable-linger "$USER"   # keep the service running after you log out
```

Open the dashboard, enter the code and register a passkey. Without the service,
run `vespiary daemon`, then `vespiary setup-code`.
[docs/getting-started.md](docs/getting-started.md) walks through it, including
the first chat channel.

| Where                                             | Guide                                                          |
| ------------------------------------------------- | -------------------------------------------------------------- |
| Docker, Docker Desktop, Rancher Desktop, OrbStack | [docs/deployment/docker.md](docs/deployment/docker.md)         |
| Kubernetes, with the Helm chart                   | [docs/deployment/kubernetes.md](docs/deployment/kubernetes.md) |
| Coder, as a Docker or Azure VM template           | [docs/deployment/coder.md](docs/deployment/coder.md)           |
| A Linux machine or VM, with systemd               | [docs/deployment/bare-metal.md](docs/deployment/bare-metal.md) |
| Several machines                                  | [docs/cluster.md](docs/cluster.md)                             |

## Usage

```sh
vespiary status                            # the orchestrators, the queue and today's usage
vespiary queue add -p web "Fix the flaky date test in src/calendar"
vespiary queue move <job> top              # reorder, or change priority with queue prio
vespiary jobs logs <job> --follow          # a job's live log
vespiary orchestrators add night codex     # another orchestrator, on its own account
vespiary nodes ls                          # the nodes, their capabilities and tunnels
vespiary usage limits                      # each account's 5-hour and weekly windows
vespiary doctor                            # check everything, with the fix for what's missing
```

`vespiary --help` lists every command. Reads take `--json`, and commands that
talk to the daemon work over the local socket or, with `--url` and a token, from
another machine. [docs/cli.md](docs/cli.md) is the full reference.

## Documentation

[docs/](docs/README.md) has everything else: configuration, providers, chat,
the dashboard, clusters and file sharing, remote runners, security, deployment,
the MCP server and the REST API.

Something not working? `vespiary doctor` checks the node and prints the fix for
what's missing. To report a bug, see [CONTRIBUTING.md](CONTRIBUTING.md); for a
security problem, [SECURITY.md](SECURITY.md).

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

[Business Source License 1.1](LICENSE). The agent CLIs Vespiary runs are installed separately, under
their vendors' terms, with your own accounts. Vespiary is not affiliated with
Anthropic, OpenAI, xAI, Perplexity, the OpenCode project, Ollama, Apple or any
chat platform, and their names are trademarks of their owners.
