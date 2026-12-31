<p align="center">
  <img src="docs/assets/logo.svg" alt="" width="160">
</p>

<h1 align="center">Vespiary</h1>

<p align="center">
  Your own team of coding agents, self-hosted: Claude Code, Codex and more plan,
  build, review and merge your code while you watch from anywhere.
</p>

<p align="center">
  <a href="https://github.com/ovflowd/vespiary/releases"><img src="https://img.shields.io/github/v/release/ovflowd/vespiary?include_prereleases" alt="Latest release"></a>
  <a href="https://github.com/ovflowd/vespiary/actions/workflows/ci.yml"><img src="https://github.com/ovflowd/vespiary/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/ovflowd/vespiary"><img src="https://api.scorecard.dev/projects/github.com/ovflowd/vespiary/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1-blue.svg" alt="License: BUSL-1.1"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/overview-dark.png">
  <img src="docs/assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator, running jobs, a review loop, node capacity and live activity">
</picture>

## What is Vespiary?

Vespiary is a self-hosted daemon that puts coding agents to work with your own
accounts. Ask for something in chat or on the dashboard. An orchestrator agent
splits it into jobs, and worker agents do them side by side, each in its own git
worktree.

- **Your agents, together.** Use [Claude Code, Codex, OpenCode, Grok, GitHub
  Copilot and Perplexity](docs/providers.md), or local models through Ollama and
  MLX. Mix them freely, so one vendor's model can review another's work.
- **Work that keeps going.** Jobs wait in a [priority
  queue](docs/architecture.md#the-queue) that survives crashes and restarts.
  Vespiary watches each account's [usage
  limits](docs/architecture.md#usage-limits) and prefers the ones with room left.
- **Reviewed before it lands.** Another agent [reviews each finished
  branch](docs/review-autopilot.md), and Vespiary queues the fixes and reviews
  them again. The optional [merge queue](docs/merge-queue.md) then tests the work
  on the latest target branch and asks an owner before landing it.
- **You decide.** Risky actions wait for your
  [approval](docs/dashboard.md#approvals) in chat, on the dashboard or in the
  CLI. Everyone you invite gets [their own
  permissions](docs/dashboard.md#what-each-person-sees).
- **One machine or many.** Add [nodes](docs/cluster.md) to run more agents, use
  their GPUs, share files or host experimental [remote
  runners](docs/runners.md). They connect through an outbound tunnel, so they
  need no open port or VPN.
- **Connected to your tools.** Talk to it on WhatsApp, Telegram, Discord or
  [Slack](docs/messaging.md), link [issues](docs/issues.md), and give jobs shared
  [memories](docs/memories.md), [skills](docs/skills.md) and [MCP
  servers](docs/mcp-servers.md).

See how it [compares with other agent orchestrators](docs/comparison.md).

## Quick start

> [!WARNING]
> The agents run with your accounts and git credentials. Approvals stop mistakes
> and prompt injection, not an attacker who already runs code as the agents'
> user. Read [Running it safely](docs/security.md#running-it-safely) first.

You need Linux (x64 or arm64) with Node.js 26.13 or later, Git 2.43 or later and
tmux, and at least one [agent CLI](docs/providers.md) with an account for it.
Reviews also need [Bubblewrap](docs/getting-started.md#what-you-need).

```sh
curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
```

This downloads the latest [release](https://github.com/ovflowd/vespiary/releases),
checks it against its checksums, installs it and runs `vespiary init`, which sets
up your providers, your first project and the service. Open the dashboard address
it prints, enter the setup code and register a passkey.

The [Getting started guide](docs/getting-started.md) covers each step, including
your first chat channel.

<details>
<summary>Install a specific version by hand</summary>

Run `umask go-w` first, so Vespiary's hooks pass their permission checks. Set
`verify_provenance` to `yes` to also verify where the release was built, which
needs a signed-in GitHub CLI ([supply chain](docs/security.md#supply-chain)).

```sh
version=0.2.2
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
  NODE_DISABLE_COMPILE_CACHE=1 npm install --global --engine-strict "./$tarball"
```

Then run `vespiary init`.

</details>

<details>
<summary>Install from a clone, to run <code>main</code></summary>

Install the packed tarball, not the folder: `npm install --global .` only links to
the clone.

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
export NODE_DISABLE_COMPILE_CACHE=1
npm pack --ignore-scripts
npm install --global --engine-strict ./vespiary-*.tgz
```

Then run `vespiary init`.

</details>

Vespiary also runs on [Docker](docs/deployment/docker.md),
[Kubernetes](docs/deployment/kubernetes.md), [Coder](docs/deployment/coder.md) and
[a VM or server with systemd](docs/deployment/bare-metal.md).
[macOS](docs/deployment/macos.md) and [Windows](docs/deployment/windows.md)
machines can join to share files.

## A look around

<!-- All five: whole page with the sidebar, the same width and height, the current version number in the sidebar, demo data only. -->

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/job-dark.png">
        <img src="docs/assets/screenshots/job-light.png" alt="A running job: its CPU and memory use and the agent's live transcript, with one command expanded">
      </picture>
      <p align="center">Follow a job live</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/merge-queue-dark.png">
        <img src="docs/assets/screenshots/merge-queue-light.png" alt="The Merge queue tab: one entry running its checks, one waiting for approval and one waiting its turn">
      </picture>
      <p align="center">Land reviewed work</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/approvals-dark.png">
        <img src="docs/assets/screenshots/approvals-light.png" alt="The Approvals page: a deployment and a migration waiting for a decision, each with Approve and Deny">
      </picture>
      <p align="center">Approve what's risky</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/nodes-dark.png">
        <img src="docs/assets/screenshots/nodes-light.png" alt="The Nodes page: the leader, a GPU node and another satellite with their health, running jobs and capabilities">
      </picture>
      <p align="center">Watch every machine</p>
    </td>
  </tr>
</table>

The [dashboard guide](docs/dashboard.md) shows every page.

You can do it from the terminal too, on the same machine or a remote one:

```sh
vespiary queue add -p web "Fix the flaky date test in src/calendar"
vespiary jobs logs <job> --follow   # follow it live
vespiary status                     # orchestrators, queue and today's usage
vespiary doctor                     # find what's wrong, with the fix
```

## How it works

```mermaid
flowchart LR
  people[Chat, dashboard, CLI] <--> daemon
  subgraph primary[Primary node]
    daemon[Daemon and queue]
    orchestrators[Orchestrator agents]
    orchestrators <-- MCP --> daemon
  end
  daemon -- starts --> workers[Worker agents,<br/>one worktree each]
  workers -- progress, questions --> daemon
  nodes[Other nodes] -- outbound tunnel --> daemon
```

The daemon runs the queue, the dashboard and the API. Orchestrators work only
through its MCP tools: they read requests, queue jobs, read results and ask you
questions. Outside containers, jobs keep running while the daemon restarts.

A new primary keeps its state in PostgreSQL where Vespiary can set it up, shared by the members of a
cluster for failover. Other nodes, and a primary that chose it, use SQLite.
Read more in [Architecture](docs/architecture.md).

## Documentation

| Guide                                      | What it covers                              |
| ------------------------------------------ | ------------------------------------------- |
| [Getting started](docs/getting-started.md) | From nothing to a working node              |
| [Dashboard](docs/dashboard.md)             | Every page, passkeys and remote access      |
| [CLI](docs/cli.md)                         | Every command, local or remote              |
| [Configuration](docs/configuration.md)     | Every setting                               |
| [Security](docs/security.md)               | What Vespiary protects and where that stops |
| [MCP](docs/mcp.md) and [API](docs/api.md)  | Connecting your own agents and scripts      |

The [documentation index](docs/README.md) lists the rest.

## Contributing

Report bugs and suggest features in the [issue
tracker](https://github.com/ovflowd/vespiary/issues), and read
[CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. Report security
problems privately, as [SECURITY.md](SECURITY.md) describes.

```sh
npm ci
node --run test
node --run lint
node --run format:check
node --run typecheck
```

The tests use a fake agent and an in-memory chat, so they need no account.

## License

Vespiary is source-available under the [Business Source License 1.1](LICENSE).
You may use it, also in production and within a company or other organisation.
You may not sell it, or offer it or a product or service built on it to third
parties as a paid product or a paid hosted or managed service. Each version
becomes available under the Apache License, Version 2.0, four years after it is
published. The license file says what applies; this is only a summary. Vespiary
comes as is, without warranty.

Thanks to Node.js, Fastify, Preact, Simple Icons and the other projects in the
[third-party notices](THIRD_PARTY_NOTICES).

Vespiary isn't affiliated with or endorsed by the providers it connects to, and
their names and marks belong to them. You're responsible for following each
service's terms, usage policies and rate limits. The WhatsApp bridge uses an
unofficial protocol, so that number can be banned. See [terms and
credits](docs/legal.md).
