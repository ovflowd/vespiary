# Vespiary documentation

How to install, run, operate and extend Vespiary, a self-hosted orchestrator for coding agents. New
to it? Start with [Getting started](getting-started.md); the guides then cover one part each, and
the reference lists every command, setting and route.

## Getting started

- [Getting started](getting-started.md): install and run one node with an orchestrator, a swarm, a
  project, the dashboard and built-in chat
- [Comparison](comparison.md) with other self-hosted agent orchestrators

## Guides

- [Git host connections](git-hosts.md) for cloud and self-hosted sign-ins, grants, and renewal
- [Git policy](git.md) for delivery, cleanup and hooks
- [Orchestrator doctor](orchestrator-doctor.md) for stale status and automatic recovery
- [Observe GitHub CI](ci-observe.md) for branch results and reviewed fix jobs
- [Job capacity](capacity.md) for memory admission, pressure handling and settings
- [Review autopilot](review-autopilot.md) for automatic reviews, fixes and owner decisions
- [Review loops](review-convergence.md) for the release policy, structured findings and follow-ups
- [Default review prompt](review-prompt.md) for read-only review jobs
- [Job relations](job-relations.md) for sub-jobs, follow-ups and dependencies
- [Merge queue](merge-queue.md) status and protected branch safeguards
- [Dashboard](dashboard.md): the pages, the first sign-in with a passkey, and reaching it remotely
- [Memories](memories.md) for shared, project and personal job context
- [Providers](providers.md): the agent CLIs that can be the orchestrator or the swarm, and their
  [accounts](providers.md#accounts)
- [Perplexity](providers-perplexity.md): API key setup and supported sign-in methods
- [Issues and chat references](issues.md): link jobs, see how far the work on an issue got, look up
  issues and mention people.
- [Dashboard Markdown](markdown.md): formatting messages, memories, and job results.
- [Chat](messaging.md): [dashboard chat](dashboard.md#chat), [Telegram](messaging.md#telegram),
  [Discord](messaging.md#discord), [Slack](messaging.md#slack) and [WhatsApp](messaging.md#whatsapp) channels, people, and what
  Vespiary sends and accepts
- [Cluster](cluster.md): several machines, as [members](cluster.md#members) with failover or
  [satellites](cluster.md#satellites) that connect over a tunnel
- [Remote runners](runners.md): work that starts outside Vespiary, such as Claude Code and Codex
  sessions or GitHub Actions jobs, run on your nodes with one isolated user per session
- [Updates](updates.md): agent CLI, system and Vespiary versions per node, what Vespiary updates
  itself and the commands for the rest
- [Human decisions](decisions.md): owner approvals, options and review extensions
- [Architecture](architecture.md): how it works: the daemon, the store,
  [the queue](architecture.md#the-queue), [jobs](architecture.md#jobs) and
  [failover](architecture.md#leadership-and-failover)

## Reference

- [CLI](cli.md): every command, run locally or against a [remote daemon](cli.md#local-and-remote)
- [Configuration](configuration.md): the [bootstrap config](configuration.md#bootstrap-config) a
  node starts from, and the [settings](configuration.md#settings) you change while it runs
- [REST API](api.md): [authentication](api.md#authentication), conventions, every
  [route](api.md#routes), and the [API reference](api.md#the-reference) generated from the code
- [Job MCP servers](mcp-servers.md)
- [Skills](skills.md)
- [MCP](mcp.md): the server the agents and your own MCP clients use:
  [connecting a client](mcp.md#connecting-a-client), [roles](mcp.md#roles), [OAuth](mcp.md#oauth)
  and [tools](mcp.md#tools)

## Deployment

- [macOS](deployment/macos.md) file satellites
- [Windows](deployment/windows.md) file satellites
- [Bare metal and VMs](deployment/bare-metal.md): a Linux machine with systemd, the agents under
  their own user
- [Docker](deployment/docker.md): Compose or `docker run`, also on Docker Desktop, Rancher Desktop
  or OrbStack
- [Kubernetes](deployment/kubernetes.md): the Helm chart, from one pod to several members
- [Coder](deployment/coder.md): workspace templates for a Docker host or an Azure VM
- [Cloud machines](deployment/cloud.md): a script that makes a new virtual machine a node of your
  Vespiary on its first boot, and Terraform templates for Azure, AWS and Google Cloud

## Security

- [Access](access.md) for feature grants and notification recipients
- [Security](security.md): what Vespiary protects and where that stops. Read
  [Running it safely](security.md#running-it-safely) before you give it credentials.
- [Reporting a vulnerability](../SECURITY.md): how to report one privately, and what happens next

## Contributing

- [Licenses and credits](legal.md): service terms, attributions and release checks

- [Contributing](../CONTRIBUTING.md): the development setup, code style, tests and releases
- [Writing the docs](contributing/documentation.md): how these pages are organized, the page
  template, what is generated from the code, and the checks
- [Dashboard form drafts](web-forms.md)
- [Job tools and skills](design/mcp-skills.md)
- [Memory design](design/memories.md) and local retrieval
- [Several orchestrators](design/multi-orchestrator.md): design of how orchestrators share requests
  and finished jobs through leases in the store ([built](architecture.md#several-orchestrators))
- [Unified nodes](design/unified-nodes.md): design of one kind of node with optional agents,
  runners and file sharing, joined through an outbound tunnel ([built](cluster.md#capabilities),
  apart from the steps its status lists)
- [Remote runners](design/remote-runners.md): design of why runners run in the vendor's
  orchestrator mode, one user per session, and why their work needs approval
  ([built](runners.md))
- [Git accounts and profiles](design/git-profiles.md): design of per-project accounts, commit
  identities and signing keys, short-lived tokens for jobs and satellites ([built](cli.md#git))
- [GitHub Actions runners](design/github-actions-runners.md): design of one-job self-hosted CI
  runners as a second runner kind ([built](runners.md) as an experimental kind)
- [Project sources and integrations](design/project-sources.md): design of importing repositories
  from connected Git hosts, SFTP, SCP and Samba projects synced through git snapshots with approved
  write-back, and one Integrations page over accounts, Git, file remotes, CI and chat
  ([built](cli.md#integrations))
