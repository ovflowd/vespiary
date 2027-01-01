# Vespiary documentation

Vespiary 0.3.0 is the current release. It runs coding agents on your machines and is
source-available under the [Business Source License 1.1](../LICENSE).
If you run a release candidate from before 0.1.0, see
[how to upgrade it](updates.md#move-to-010).

## Getting started

- [Getting started](getting-started.md) takes you from nothing to a first job.
- [Comparison](comparison.md) sets Vespiary next to other self-hosted agent tools.
- [Dashboard](dashboard.md) covers every page, passkeys, remote access and
  [screenshots](dashboard.md#screenshots).

## Guides

### Connect accounts and tools

- [Providers](providers.md): agent CLIs, local models and [accounts](providers.md#accounts).
- [Perplexity](providers-perplexity.md): sign-in and API keys.
- [Git hosts](git-hosts.md): cloud and self-hosted connections, grants and renewal.
- [Chat](messaging.md): the dashboard, Telegram, Discord, Slack and WhatsApp.
- [Job MCP servers](mcp-servers.md): external tools for jobs.
- [Skills](skills.md): reusable instructions for jobs.

### Work with agents

- [Tasks](tasks.md): write down what you want done and start it.
- [Issues and chat references](issues.md): link jobs, issues and people, and follow an issue's work.
- [Dashboard Markdown](markdown.md): format messages, memories and results.
- [Memories](memories.md): what jobs remember and who sees it.
- [Job relations](job-relations.md): sub-jobs, follow-ups and dependencies.
- [Human decisions](decisions.md): owner approvals, options and review extensions.

### Review and land changes

- [Git policy](git.md): delivery, cleanup and hooks.
- [Review autopilot](review-autopilot.md): scheduled reviews and fixes.
- [Review loops](review-convergence.md): which findings block and how to follow up.
- [Strict review prompt](review-prompt.md): the format of findings and verdicts.
- [Merge queue](merge-queue.md): checks, repairs and protected branches.
- [Observe GitHub CI](ci-observe.md): branch results and reviewed fixes.

### Operate nodes

- [Cluster](cluster.md): [members](cluster.md#members) for failover and
  [satellites](cluster.md#satellites) for capacity.
- [Job capacity](capacity.md): when a node accepts work, and memory pressure.
- [Remote runners](runners.md): host Claude Code, Codex and GitHub Actions sessions.
- [Orchestrator doctor](orchestrator-doctor.md): stale status and automatic recovery.
- [Updates](updates.md): update Vespiary, agent CLIs and system tools.

## Reference

- [CLI](cli.md): every command, for a local or [remote daemon](cli.md#local-and-remote).
- [Configuration](configuration.md): [bootstrap config](configuration.md#bootstrap-config) and live
  [settings](configuration.md#settings).
- [REST API](api.md): [authentication](api.md#authentication), [routes](api.md#routes) and the
  [generated reference](api.md#the-reference).
- [MCP](mcp.md): [client setup](mcp.md#connecting-a-client), [roles](mcp.md#roles),
  [OAuth](mcp.md#oauth) and [tools](mcp.md#tools).

## Deployment

- [Bare metal and VMs](deployment/bare-metal.md): a system service, with jobs under their own user.
- [Docker](deployment/docker.md): Compose and standalone containers.
- [Kubernetes](deployment/kubernetes.md): the Helm chart, for one or more members.
- [Coder](deployment/coder.md): Docker and Azure VM templates.
- [macOS](deployment/macos.md): a satellite that starts at login with launchd.
- [Windows](deployment/windows.md): a file satellite with Task Scheduler.
- [Cloud machines](deployment/cloud.md): a new VM joins as a node on first boot, by script or
  Terraform (Azure, AWS, Google Cloud).

## Security

- [Security](security.md): [run it safely](security.md#running-it-safely) before you add credentials.
- [Access](access.md): feature grants and who gets notifications.
- [Reporting a vulnerability](../SECURITY.md): reach the maintainers privately.

## Contributing

- [Contributing](../CONTRIBUTING.md): setup, style, tests and releases.
- [Licenses and credits](legal.md): service terms, attributions and release checks.
- [Writing the docs](contributing/documentation.md): page layout, generated references and checks.
- [Architecture](architecture.md): how [jobs](architecture.md#jobs) move through the daemon, store
  and [queue](architecture.md#the-queue).
- [Dashboard form drafts](web-forms.md): how forms keep unsaved edits.

### Explore design decisions

- [Job tools and skills](design/mcp-skills.md): how jobs get approved tools.
- [Memory design](design/memories.md): local retrieval.
- [Several orchestrators](design/multi-orchestrator.md): how leases
  [divide the work](architecture.md#several-orchestrators).
- [Unified nodes](design/unified-nodes.md): the tunnel and
  [node capabilities](cluster.md#capabilities).
- [Runner isolation](design/remote-runners.md): the separate users and approvals of
  [remote runners](runners.md).
- [Git accounts and profiles](design/git-profiles.md): per-project
  [identities and signing](cli.md#git).
- [Cheap conflict resolution](design/cheap-merges.md): replay rules, rerere and git-imerge on real
  conflicts.
- [GitHub Actions runners](design/github-actions-runners.md): experimental single-job CI runners.
- [Project sources and integrations](design/project-sources.md): repository imports, file snapshots,
  approved write-back and the [Integrations page](cli.md#integrations).
