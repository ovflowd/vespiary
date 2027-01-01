# Vespiary documentation

Vespiary 0.3.0 is the current release. It runs coding agents on your machines and is
source-available under the [Business Source License 1.1](../LICENSE).
If you already run a 0.3.0 release candidate, [move to 0.1.0](updates.md#move-to-010) by hand.

## Getting started

- [Getting started](getting-started.md) walks you through your first node, project and job.
- [Comparison](comparison.md) shows how other self-hosted tools assign and review work.
- [Dashboard](dashboard.md) covers passkeys and remote access, with a [screenshot gallery](dashboard.md#screenshots).

## Guides

### Connect accounts and tools

- [Providers](providers.md) covers agent CLIs, local models and [accounts](providers.md#accounts).
- [Perplexity](providers-perplexity.md) explains sign-in and API keys.
- [Git hosts](git-hosts.md) covers cloud and self-hosted connections, grants and renewal.
- [Chat](messaging.md) connects people through the dashboard, Telegram, Discord, Slack and WhatsApp.
- [Job MCP servers](mcp-servers.md) explains how to give jobs access to external tools.
- [Skills](skills.md) covers reusable instructions for jobs.

### Work with agents

- [Tasks](tasks.md) covers writing down what you want done and starting one.
- [Issues and chat references](issues.md) links jobs, issues and people, and shows how far the work
  on an issue got.
- [Dashboard Markdown](markdown.md) shows how to format messages, memories and results.
- [Memories](memories.md) explains what jobs remember and who can see it.
- [Job relations](job-relations.md) covers sub-jobs, follow-ups and dependencies.
- [Human decisions](decisions.md) explains owner approvals, options and review extensions.

### Review and land changes

- [Git policy](git.md) covers delivery, cleanup and hooks.
- [Review autopilot](review-autopilot.md) schedules reviews and fixes.
- [Review loops](review-convergence.md) explains which findings block a release and how to follow up.
- [Strict review prompt](review-prompt.md) shows how to report findings and a verdict.
- [Merge queue](merge-queue.md) covers checks, repairs and protected branches.
- [Observe GitHub CI](ci-observe.md) tracks branch results and starts reviewed fixes.

### Operate nodes

- [Cluster](cluster.md) covers [members](cluster.md#members) for failover and
  [satellites](cluster.md#satellites) for extra capacity.
- [Job capacity](capacity.md) explains when a node accepts work and how it handles memory pressure.
- [Remote runners](runners.md) explains how to host Claude Code, Codex and GitHub Actions sessions.
- [Orchestrator doctor](orchestrator-doctor.md) covers stale status and automatic recovery.
- [Updates](updates.md) explains how to check and update Vespiary, agent CLIs and system tools.

## Reference

- [CLI](cli.md) lists commands for a local or [remote daemon](cli.md#local-and-remote).
- [Configuration](configuration.md) separates [bootstrap config](configuration.md#bootstrap-config) from
  live [settings](configuration.md#settings).
- [REST API](api.md) covers [authentication](api.md#authentication), [routes](api.md#routes) and
  the [generated reference](api.md#the-reference).
- [MCP](mcp.md) covers [client setup](mcp.md#connecting-a-client), [roles](mcp.md#roles),
  [OAuth](mcp.md#oauth) and [tools](mcp.md#tools).

## Deployment

- [Bare metal and VMs](deployment/bare-metal.md) explains how to run jobs under a separate Linux user.
- [Docker](deployment/docker.md) covers Compose and standalone containers.
- [Kubernetes](deployment/kubernetes.md) uses the Helm chart for one or more members.
- [Coder](deployment/coder.md) offers Docker and Azure VM templates.
- [macOS](deployment/macos.md) runs a file satellite at login with launchd.
- [Windows](deployment/windows.md) runs a file satellite with Task Scheduler.
- [Cloud machines](deployment/cloud.md) makes a new virtual machine a node on its first boot, with
  a script or Terraform templates for Azure, AWS and Google Cloud.

## Security

- [Security](security.md) explains [how to run safely](security.md#running-it-safely) before adding credentials.
- [Access](access.md) covers feature grants and who gets notifications.
- [Reporting a vulnerability](../SECURITY.md) explains how to reach the maintainers privately.

## Contributing

- [Contributing](../CONTRIBUTING.md) covers setup, style, tests and releases.
- [Licenses and credits](legal.md) lists service terms, attributions and release checks.
- [Writing the docs](contributing/documentation.md) explains page layout, generated references and checks.
- [Architecture](architecture.md) follows [jobs](architecture.md#jobs) through the daemon, store and
  [queue](architecture.md#the-queue).
- [Dashboard form drafts](web-forms.md) explains how forms keep unsaved edits.

### Explore design decisions

- [Job tools and skills](design/mcp-skills.md) explains how jobs get approved tools.
- [Memory design](design/memories.md) covers local retrieval.
- [Several orchestrators](design/multi-orchestrator.md) explains how leases [divide the work](architecture.md#several-orchestrators).
- [Unified nodes](design/unified-nodes.md) describes the tunnel and [node capabilities](cluster.md#capabilities).
- [Runner isolation](design/remote-runners.md) explains the separate users and approvals for [remote runners](runners.md).
- [Git accounts and profiles](design/git-profiles.md) covers per-project [identities and signing](cli.md#git).
- [Cheap conflict resolution](design/cheap-merges.md) compares replay rules, rerere and git-imerge on real conflicts.
- [GitHub Actions runners](design/github-actions-runners.md) describes experimental single-job CI runners.
- [Project sources and integrations](design/project-sources.md) covers repository imports, file snapshots, approved write-back and
  the [Integrations page](cli.md#integrations).
