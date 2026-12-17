# Vespiary documentation

New to Vespiary? Start with [Getting started](getting-started.md).

## Using it

- [Getting started](getting-started.md): install and run one node with an orchestrator, a swarm, a
  project, the dashboard and a chat group
- [CLI](cli.md): every command, run locally or against a [remote daemon](cli.md#local-and-remote)
- [Dashboard](dashboard.md): the pages, the first sign-in with a passkey, and reaching it remotely
- [Configuration](configuration.md): the [bootstrap config](configuration.md#bootstrap-config) a
  node starts from, and the [settings](configuration.md#settings) you change while it runs
- [Providers](providers.md): the agent CLIs that can be the orchestrator or the swarm, and their
  [accounts](providers.md#accounts)
- [Chat](messaging.md): [Telegram](messaging.md#telegram), [Discord](messaging.md#discord),
  [Slack](messaging.md#slack) and [WhatsApp](messaging.md#whatsapp) channels, people, and what
  Vespiary sends and accepts

## Deploying it

- [Bare metal and VMs](deployment/bare-metal.md): a Linux machine with systemd, the agents under
  their own user
- [Docker](deployment/docker.md): Compose or `docker run`, also on Docker Desktop, Rancher Desktop
  or OrbStack
- [Kubernetes](deployment/kubernetes.md): the Helm chart, from one pod to several members
- [Coder](deployment/coder.md): workspace templates for a Docker host or an Azure VM
- [Updates](updates.md): agent CLI, system and Vespiary versions per node, what Vespiary updates
  itself and the commands for the rest
- [Cluster](cluster.md): several machines, as [members](cluster.md#members) with failover or
  [satellites](cluster.md#satellites) that only run jobs
- [Remote runners](runners.md): claude.ai sessions on your nodes, one isolated user per session

## How it works

- [Architecture](architecture.md): the daemon, the store, [the queue](architecture.md#the-queue),
  [jobs](architecture.md#jobs) and [failover](architecture.md#leadership-and-failover)
- [Security](security.md): what Vespiary protects and where that stops. Read
  [Running it safely](security.md#running-it-safely) before you give it credentials.

## Integrating with it

- [MCP](mcp.md): the server the agents use, its [roles](mcp.md#roles) and [tools](mcp.md#tools)
- [REST API](api.md): [authentication](api.md#authentication) and every [route](api.md#routes)

## Designs

Proposals written before the code, and the decisions behind what was built.

- [Several orchestrators](design/multi-orchestrator.md): how orchestrators share requests and
  finished jobs through leases in the store ([built](architecture.md#several-orchestrators))
- [Unified nodes](design/unified-nodes.md): one kind of node with optional agents, runners and file
  sharing, joined through an outbound tunnel ([built](cluster.md#capabilities), apart from the
  steps its status lists)
- [Remote runners](design/remote-runners.md): why runners run in the vendor's orchestrator mode,
  one user per session, and why their work needs approval ([built](runners.md))
- [Git accounts and profiles](design/git-profiles.md): per-project accounts, commit identities and
  signing keys, short-lived tokens for jobs and satellites ([built](cli.md#git))
- [GitHub Actions runners](design/github-actions-runners.md): one-job self-hosted CI runners as a
  second runner kind, not built yet
- [Project sources and integrations](design/project-sources.md): importing repositories from
  connected Git hosts, SFTP, SCP and Samba projects synced through git snapshots with approved
  write-back, and one Integrations page over accounts, Git, file remotes, CI and chat, not built yet

## Contributing

[CONTRIBUTING.md](../CONTRIBUTING.md) covers the development setup, tests and releases.
[SECURITY.md](../SECURITY.md) says how to report a vulnerability.
