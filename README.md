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

[Compare Vespiary with other self-hosted agent orchestrators](docs/comparison.md).

## Why

Coding agents get more done in parallel, but someone has to hand out the work,
keep it going while you're away and ask before anything risky happens. Vespiary
is the daemon that does that. It runs on a VM, in a container or on a few boxes
at home, with your own accounts.

Claude Code, Codex, OpenCode and Grok can each be an orchestrator or a worker,
and GitHub Copilot a worker or a headless orchestrator.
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
  <img src="docs/assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator, running jobs, live activity and the nodes">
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
  each one's conversation or full terminal screen.
- **Usage limits**: Vespiary reads each account's 5-hour and weekly windows,
  prefers accounts with more room left, pauses an orchestrator that ran out
  and says when it is back.

**People**

- Use [built-in chat](docs/dashboard.md#chat) on the leader's dashboard or
  connect WhatsApp, Telegram, Discord or Slack.
- **Trusted users** get aliases, a description the orchestrator reads, and
  permissions of their own (ask, request work, approve, manage the queue),
  limited to some projects, chats or channels. Vespiary enforces them, not the
  agent.
- Risky actions wait for an **approval** in chat, on the dashboard or in the
  CLI.
- **Dashboard rights per person**: every passkey belongs to a person and may do
  only what their roles allow
  ([dashboard](docs/dashboard.md#what-each-person-sees)).

**Machines**

- **Nodes** join one instance and each pick what they do: run agents, host
  remote runners, share files, or any mix. A node with no agents needs no agent
  CLI or login ([cluster](docs/cluster.md)).
- Satellites keep one outbound **tunnel** to the primary, so a node behind NAT
  needs no open port or VPN. The primary is the **reverse proxy** for its
  nodes: the dashboard, the CLI and the orchestrator only ever talk to it.
- Run a file satellite at login on [macOS](docs/deployment/macos.md) or
  [Windows](docs/deployment/windows.md) without administrator privileges.
- **File sharing**: a node shares the folders its own config names, read-only,
  as an outbox or as an inbox. The orchestrator needs a human's approval for
  everything but outbox fetches. By default a drop waits for the person at the
  node, and one for a sleeping node is queued until it is back
  ([file sharing](docs/cluster.md#file-sharing)).
- **Remote runners** serve claude.ai sessions and GitHub Actions jobs
  (experimental, on satellites too) from your nodes, each slot in its own Unix
  user ([runners](docs/runners.md)).
- **GPU containers**: `vespiary install gpu` sets up Docker for NVIDIA or AMD,
  and jobs that ask for the GPU run on a node labelled `gpu`.
- Browse **local models** under Integrations → Models, check which sizes
  fit each node and install them there with Ollama or MLX.

**Control**

- A **dashboard** that only takes passkeys, live over server-sent events, in
  light and dark ([dashboard](docs/dashboard.md)).
- Manage a local or remote daemon from the [CLI](docs/cli.md).
- One **Integrations** page for everything Vespiary connects to: agent and git
  accounts, file remotes, runner pools and chat channels
  ([dashboard](docs/dashboard.md#integrations)).
- **Projects** from a Git account or from an SFTP, SCP or Samba file remote.
  Changes go back to a file remote only once approved
  ([projects from file remotes](docs/cli.md#projects-from-file-remotes)).
- An **MCP server** for your own agents and chat apps, with OAuth and roles
  ([MCP](docs/mcp.md)).
- [Updates](docs/updates.md) checks versions and security advisories per
  node. Update Claude Code and Codex directly. An optional helper handles
  approved apt and nodejs.org upgrades.
- Search the **Queue** and its history, or filter [Logs](docs/dashboard.md#logs)
  by project, node and severity.
- Provider **sign-in** from the CLI or the dashboard, which shows the login
  link and code for a headless server.

## A look around

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/orchestrator-board-dark.png">
        <img src="docs/assets/screenshots/orchestrator-board-light.png" alt="The orchestrator's Markdown board above the read-only terminal pane of its tmux session">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queue-dark.png">
        <img src="docs/assets/screenshots/queue-light.png" alt="The Queue page's Active tab: running, queued and parked jobs with their actions">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/integrations-dark.png">
        <img src="docs/assets/screenshots/integrations-light.png" alt="The Integrations page showing installed agent and git accounts">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/projects-import-dark.png">
        <img src="docs/assets/screenshots/projects-import-light.png" alt="The Import project dialog: one search over the repositories of every Git account and the file remotes">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/nodes-dark.png">
        <img src="docs/assets/screenshots/nodes-light.png" alt="The Nodes page: the leader and satellites with their health, capabilities and actions">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/runners-dark.png">
        <img src="docs/assets/screenshots/runners-light.png" alt="Integrations, Runners section: a claude.ai runner pool with busy and idle slots, and a GitHub Actions pool">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/people-dark.png">
        <img src="docs/assets/screenshots/people-light.png" alt="The People page: each person with their roles, permissions, chat identities, passkeys and invites">
      </picture>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/updates-dark.png">
        <img src="docs/assets/screenshots/updates-light.png" alt="The Updates page: the updates available on each node, and the system packages apt can upgrade, with Apply">
      </picture>
    </td>
  </tr>
</table>

See more screenshots and a guide to each page in [docs/dashboard.md](docs/dashboard.md).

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

You need Linux (x64 or arm64) with Node.js 24.12 or later, Git 2.43 or later and
tmux, and at least one agent CLI with an account for it
([providers](docs/providers.md)). Ubuntu 22.04 and Debian 12 come with an [older
Git](docs/deployment/bare-metal.md#git-version). A chat bot is optional.
Read-only reviews of completed Git jobs also need Bubblewrap (`bwrap`), and so
does every job on an install with an [agent user](docs/security.md#agent-user).

Vespiary is not on npm: install it from a [GitHub
release](https://github.com/ovflowd/vespiary/releases). The script below
downloads the latest one, checks it against `SHA256SUMS`, installs it with npm
(without `sudo`, into `~/.local` if it must) and runs `vespiary init`:

```sh
curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
```

Or by hand, with the version you want. Each release also has an SPDX SBOM and
attestations of the tarball's build provenance and SBOM
([supply chain](docs/security.md#supply-chain)).

Before installing Vespiary by hand with npm, run `umask go-w` so its hooks pass permission checks.

To also verify build provenance for the release workflow and tag, change `verify_provenance`
to `yes` in the block below. This option requires an authenticated GitHub CLI.

```sh
version=0.1.0
verify_provenance=no
tarball="vespiary-$version.tgz"
release="https://github.com/ovflowd/vespiary/releases/download/v$version"
work=$(mktemp -d) &&
  cd "$work" &&
  curl -fsSLO "$release/$tarball" &&
  curl -fsSLO "$release/SHA256SUMS" &&
  awk -v file="$tarball" 'substr($0, 67) == file' SHA256SUMS | sha256sum --check --strict &&
  { [ "$verify_provenance" = no ] ||
    gh attestation verify "$tarball" --repo ovflowd/vespiary \
      --signer-workflow ovflowd/vespiary/.github/workflows/release.yml \
      --source-ref "refs/tags/v$version"; } &&
  NODE_DISABLE_COMPILE_CACHE=1 npm install --global "./$tarball"
```

Or from a clone, to run `main`. Install the packed tarball, not the folder:
`npm install --global .` only links to the clone.

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
export NODE_DISABLE_COMPILE_CACHE=1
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

## Licenses and credits

Vespiary is source-available under the [Business Source License 1.1](LICENSE). You may use it,
also in production and within a company or other organisation. You may not sell it, or offer it or a
product or service built on it to third parties as a paid product or a paid hosted or managed
service. Each version becomes available under the Apache License, Version 2.0, four years after it
is published. The license file says what applies; this is only a summary. Vespiary comes as is,
without warranty.

Thanks to Node.js, Fastify, Preact, Simple Icons and the other projects listed in
[third-party notices](THIRD_PARTY_NOTICES) and [credits](docs/legal.md).

## Responsibility and terms of use

Vespiary runs your own accounts and CLIs. You are responsible for service terms, usage
policies, rate limits and the content you process. Review the terms before connecting.
Vespiary has no affiliation with or endorsement from Anthropic, OpenAI, xAI, GitHub, GitLab,
Perplexity, Telegram, Discord or other providers. Names and marks belong to their owners
and identify compatibility only. See [integration safeguards](docs/legal.md).
