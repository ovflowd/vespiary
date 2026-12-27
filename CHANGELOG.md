# Changelog

All notable changes to Vespiary are listed here.

## Unreleased

### Changed

- Fixes and reviews that need an unpublished commit wait for the node that saved it, also
  after a lost connection. Recovery alerts name that node. **Push again** and
  `vespiary jobs push <id>` can recover a Git commit through the primary while the satellite
  is connected. Update the primary first, then the satellites. Older satellites keep their
  work locally until upgraded. Recovery also works with a separate agent user. Reviews
  wait for a member already publishing the commit, and fixes after reruns and manual
  continuations use the current job branch. An unchanged Git base already on the host
  no longer ties follow-up jobs to the original node.
- Git jobs in a cluster and other jobs that push automatically now reject custom output branches at enqueue. Omit
  `--branch` for a generated name. Retrying publication of earlier work on a custom branch
  uses the job's own generated branch and leaves the custom branch alone.

- `vespiary doctor` now warns about programs and settings of the daemon's user that belong to another
  user, as the log does at each start, and names their paths.
- One passkey confirmation now covers every sensitive action for ten minutes in that browser
  session, landing and bulk approval included, where each took a sign-in of its own before. Letting
  the merge queue land for some hours asks first instead.
- Two new settings decide who approves a landing, for all projects and per project: **Approvals
  needed** (1 to 5) and **Approvals of people who had a part count**. An upgraded installation
  starts with 1 and off, which is what it did before; a new one starts with it on. Only owners
  change them. Loosening one asks for a passkey, and so does giving a project a value of its own
  other than 5 approvals or No, removing one that equals the default, deleting a project with such
  a value or a stricter one, and putting a project with a looser rule on its repository.
- Approving, then losing the right or the passkey, takes the approval back, also a standing one.
  A standing approval also ends when one of these settings changes.
- A request to land that somebody answers with anything but yes now holds the job against every
  approval, until that person approves it or an owner selects **Withdraw rejection**. Before, it
  only stopped standing approvals. An owner who had a part in the work can withdraw another
  person's only where they could approve it.
- Releases up to 0.1.0 ignore the two settings. So do the 0.3.0 release candidates, which are older
  than 0.1.0 because the version numbers started again. Set **Approvals needed** back to 1 before
  you go back to one of these, and update all cluster members before you raise it. A member on one
  that joins later raises an alert.
- Work that waits for a person no longer holds up its branch. It steps aside, the rest lands, and
  only work that depends on it waits. It is not rebuilt or checked again until it is approved.
  Work that an agent repaired still holds up its branch.
- An approval now counts for the reviewed commit, not for one tested candidate. When the target
  moves, the queue builds the work again, runs the checks again and lands it without asking again,
  unless an agent or a command had to change something to make it fit, a merge driver such as
  `union` was needed to avoid a conflict, or the target was rewritten. A project with no checks
  that does not wait for required CI is asked again.
- In a batch, approved work no longer waits for members that are not approved. It leaves the batch
  and is tested without them.
- A return to 0.1.0 counts only approvals given for exactly the commit an entry has, so work that
  was rebuilt after its approval is asked about again there.

### Fixed

- Removing or moving a passkey now also ends the confirmations it gave in the last ten minutes, in
  sessions that another passkey opened.
- On Linux and macOS, a command of the daemon that runs into its time limit no longer leaves behind
  what it had started itself.
- Fixed GitHub job and integration pushes refused by an all-branches ruleset requiring signed
  commits. GitHub now verifies the signatures at push time. Vespiary names blocking rules and
  preserves host rejection details during landing. See [push protections](docs/security.md) for
  existing branch ownership requirements. Later review fixes can publish to a new job branch
  when a previous push invalidated the creation record. Refreshing an unchanged original branch
  keeps the review active. Job IDs containing `key` no longer hide the login or network error
  during a branch protection check. Update the primary first so it recognizes the new messages
  and the tip reported by updated executors. Retry saved pushes on the primary with
  `vespiary jobs push <id>` or rerun affected satellite jobs.
- Give automatic reviews a private pnpm store and private XDG directories during setup
  so installs can run without writing to shared caches. Update the nodes that run reviews.

## 0.1.0 (2026-12-26)

The first release of Vespiary under the [Business Source License 1.1](LICENSE). Vespiary is a
self-hosted daemon that runs a team of coding agents on your own machines: orchestrator agents plan
the work, worker agents run it from a queue, and you steer it from chat, a dashboard or the CLI.

### Orchestrators and workers

- One or more orchestrators, each with its own provider and account. They share open requests and
  finished jobs, and one that hits a usage limit hands its share to the others.
- Jobs run from a priority queue, each in its own Git worktree. A crash, a reboot or a restart of
  the daemon does not lose a job.
- Claude Code, Codex, OpenCode and Grok as orchestrator or worker, GitHub Copilot as a worker or a
  headless orchestrator, Perplexity for research jobs or either role, and local models on a node's
  own GPU through Ollama, or MLX on Apple silicon.
- Several accounts for each provider, with weights, usage windows, failover and sign-in from the
  dashboard or the CLI.
- Job follow-ups, related jobs and shared, project and personal memories.

### Review and landing

- Read-only reviews of finished jobs, review loops with structured findings, and an autopilot that
  queues reviews and fixes.
- A merge queue that runs a project's checks, repairs failed ones, resolves conflicts and lands
  work that a person, or a standing approval, has authorized.
- Git policy for delivery, hooks and cleanup, commit identities and signing.

### People and chat

- Built-in chat on the dashboard, and channels for WhatsApp, Telegram, Discord and Slack.
- People with aliases, roles and permissions of their own, limited to some projects, chats or
  channels.
- Approvals for risky actions and decisions for the owner, in chat, on the dashboard or in the CLI.

### Machines

- Nodes that join one instance and run agents, host remote runners or share files. Satellites keep
  one outbound tunnel to the primary, and shared-store members on PostgreSQL give failover.
- File satellites on Linux, macOS and Windows, and file sharing that asks a person first.
- Remote runners for claude.ai, Codex and GitHub Actions sessions, each in its own Unix user
  (experimental).
- GPU containers for jobs that need one.

### Dashboard, CLI and integrations

- Show why review loops are waiting when autopilot is paused and let administrators dismiss them one at a time or in bulk.
- Open Alerts from the sidebar, select all matching alerts, see bulk dismissals update promptly, and scroll to load older history.
- Filtered dashboard lists share one empty state with a Reset filters button.
- A passkey-only dashboard, live, in light and dark, with the queue, job logs, nodes, usage and
  updates.
- A CLI for a local or remote daemon, a REST API with an OpenAPI reference, and an MCP server with
  OAuth and roles.
- Git accounts and Git host connections, projects from repositories or from SFTP, SCP and Samba
  file remotes, linked issues and CI results.
- Job tools: MCP servers and skills with approval.

### Operations

- SQLite or PostgreSQL storage, encrypted secrets, backups and an audit log.
- Installs from a release tarball, a container image, a Helm chart or Coder templates.
- Version and security advisory checks for each node, agent CLI and tool updates, and cluster
  updates.
- `vespiary doctor`, job capacity limits, alerts and isolation of jobs from the daemon and from each
  other.
- A local project whose folder overlaps Vespiary's data or config folder is refused, and adding one
  that overlaps another project warns that both reach the same files.
