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
  <img src="docs/assets/screenshots/overview-light.png" alt="The Overview page: job, request and approval counts, the running orchestrator with its usage limits, the running jobs and live activity">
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
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/orchestrator-dark.png">
        <img src="docs/assets/screenshots/orchestrator-light.png" alt="The Orchestrators page: two orchestrators sharing the work, the state and usage limits of main, its Markdown board and its terminal pane">
      </picture>
      <p align="center">Orchestrators, the board and the live pane</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/nodes-dark.png">
        <img src="docs/assets/screenshots/nodes-light.png" alt="The Nodes page: three nodes with their CPU, memory, disk, tunnel, running jobs, CPU chart and capabilities">
      </picture>
      <p align="center">Nodes, their capabilities and tunnels</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queue-dark.png">
        <img src="docs/assets/screenshots/queue-light.png" alt="The Queue page: running, queued and parked jobs with their priority and actions">
      </picture>
      <p align="center">The queue</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queue-history-dark.png">
        <img src="docs/assets/screenshots/queue-history-light.png" alt="The Queue page's History tab: succeeded, failed and cancelled jobs with when they finished">
      </picture>
      <p align="center">Queue history</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/usage-dark.png">
        <img src="docs/assets/screenshots/usage-light.png" alt="The Usage page: token and cost totals and each account's 5-hour and weekly usage limits">
      </picture>
      <p align="center">Usage and usage limits</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/runners-dark.png">
        <img src="docs/assets/screenshots/runners-light.png" alt="The Runners page: a pool of four claude.ai runner slots on node-3, two of them busy">
      </picture>
      <p align="center">Remote runners</p>
    </td>
  </tr>
</table>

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
its `SHA256SUMS` and a build provenance attestation. The install script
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
