# Changelog

All notable changes to Vespiary are listed here.

## Unreleased

- Verify the live target before refreshing known conflicts and request a full review of
  fixes that only received an incremental review. Check repair answers before replay.
  Apply the conflict parking policy to unsupported conflicts and unreviewed parents.
  Update the leader first, then workers for target refreshes on rebase queues.
- Retry branch verification when the merge queue lands work during branch creation.
  Alerts for other protected ref changes show both IDs. Update the primary first so
  workers can verify its landings. Inspect earlier alerts before retrying blocked work.

- Keep dashboard action buttons in place when they show a spinner, including
  **Include waiting work** in the merge queue.
- Keep notification action labels inside their buttons in the dashboard. Actions move below
  the notification text when they need more room.
- Keep **Review terms** beside the notification title in the desktop dock while
  reserving space for its spinner.
- Use the same diff for automatic review instructions and report validation after a branch
  merges a newer target. Update the primary and review workers in either order. If a loop
  stopped after rejecting the report, rerun the review after upgrading.
- Attention-mode chat batches non-urgent warnings and counts repeats in the digest. Decision
  reminders start at four hours by default and back off after each delivery. Package rollback
  preserves the last delivery time. Terms reviews are immediate by default and honor saved warning
  rules. Daily digests still arrive at 11:00 when the daily overview is off. Update the primary
  first for the new chat schedule, then the satellites so it also applies after failover.
- Long orchestrator nudges keep their line breaks and retry Enter without duplicating a
  paste. Check held deliveries with `vespiary orchestrator messages` and remove one with
  `vespiary orchestrator drop <message-id>`. Update the primary first, then any node that
  can take over leadership. Older leaders skip held deliveries. Listing and dropping them
  requires an upgraded leader.
  Claude can return a refused nudge to the queue when an earlier identical prompt scrolls
  away and the reset time changes on a wrapped row. A usage notice after a fenced reply
  holds the delivery for verification. Claude can also confirm or requeue a long paste
  after its prompt marker scrolls out, and keeps tracking replies that stream a quoted
  usage notice inside a code fence. The first retained row may start mid-line with a
  prompt-like marker, including in a long single-line paste or a wrapped final line.
  Spaces omitted at Claude's display wraps no longer leave a verified paste on hold.
  Claude's wrapped completion footer counts even when it is the entire reply. It also bounds
  replies with an unclosed fence so receipt tracking can continue on the next turn and while
  a permission prompt waits for a human. OpenCode can confirm a
  delivered nudge from its wrapped ending and reply, even when the start of a single-line
  paste scrolls away or the reply starts with the same line as the last turn.
- Filter kept and archived branches in the cleanup preview. Compact rows show abbreviated
  commits with copy controls, and the footer offers **Close** when nothing would be deleted.
- Record the sources of the branch cleanup screenshots and synchronize the process-group
  shutdown test with child readiness on Node 26.
- Keep single-line inputs the same height in dashboard forms, including empty and
  monospace fields in project settings.
- Restore the wrapper test's original umask after a shared job and skip the headless
  zombie test when the sandbox's `/proc` cannot see its PIDs.
- Approved work joins only the queue for its base branch. Fixes and follow-ups inherit the
  branch. If a job branch becomes the project default, new work on that default
  stays on it even if the default changes again. This includes defaults written as
  `refs/heads/develop` or `refs/remotes/origin/develop`. When a job requests `origin/next`,
  enrollment uses the branch selected at checkout, including retries on retained worktrees.
  When a checkout branch cannot be established, the job runs the full check list. Older jobs without evidence of which
  branch satisfied that shorthand need personal approval. Existing queues stored under a
  qualified default keep their entries and original address, including queues stored under
  a former policy key. Older jobs based on another job branch
  lack a record of the original default and need personal approval. Missing or conflicting
  base records leave the branch unknown. Automatic clean-up
  leaves those follow-ups open and continues with work on known branches. Work for an
  unknown or unserved branch stays reviewed without a landing alert. Generated branch names
  require checkout evidence before the queue follows them to another branch. Owners can
  accept findings and file follow-ups even when the branch has no queue. Qualified queue
  addresses show enrollment refusals and are selected for same-branch adds on the job page.
  Adding it elsewhere requires confirmation. Existing entries stay in place, show a warning
  and need individual landing approval when their branch differs or is unknown. A pending
  request with an older branch warning is replaced once. Update the
  primary first, then the remaining nodes before they can take over the queue.

## 0.1.2 (2026-12-28)

Fewer stuck merge queues, fewer approvals and fewer chat messages.

### Upgrading

Update the primary first, then every satellite, and use the new merge queue and notification
settings only once all nodes run this version. Existing notification presets keep their
coverage: run `vespiary messaging progress attention` to get only what needs you.

### Changes

- The merge queue no longer asks again when selected GitHub checks delay an individually
  approved landing. If an earlier version asked again, **Keep parked** stops the landing.

- Replacing a merge queue grant reconsiders selected landings under the new grant. Covered
  candidates can land without a manual retry.
- When a landing grant is off or expired, project settings and the merge queue now explain
  which branch needs an owner’s passkey and how long the grant will last.
- Project merge queues can require a passkey per landing, once per window or once until
  revoked. Restoring inherited landing rules or an owner's role no longer revives an
  automatic grant. Owners can add GitHub checks, include waiting reviews and approve pending
  landings together. Existing settings keep their behavior. Upgrade satellites and then
  the primary before saving `automatic` or `requiredChecks`. Older nodes reject these settings.
- The merge queue tries harder to land conflicting work. A rebase with several conflicting
  commits no longer runs out of repair attempts, repair models see why the target changed and
  why the last answer was refused, a moving target allows five times as many rebuilds, and a
  conflict that repair gives up on gets one fix job with its own review. Set
  `parkStoppedConflicts` to keep such entries for an owner. Under a standing grant, such a fix
  lands only with checks, `autoLandAfterRepair` on and a reviewer that usage shows to be another
  model. A fix that ran again needs a decision. Repair skips models that could never pass
  the lightweight review. The queue's fix and check repair
  agents no longer wait behind other jobs. Update all nodes, as an older node sends repair
  models less context.
- The merge queue selects a separate model for conflict review. Include at least two models
  in an explicit repair list. Review requires single-model usage from each worker. The model
  must come from that usage: one that Vespiary fills in for cost records does not count.
  Aliases and local tags cannot prove independence. A review waiting for a slot stops after
  15 minutes. Update the primary first, then workers, and retry repairs missing usage
  evidence.
- Every approval can be dismissed: chat takes `dismiss <ref>`, and the job review row and node
  file list have **Dismiss** too. Questions of jobs that ended are withdrawn by themselves.
  Cards say what each choice does.
- `notify_humans` questions and blockers are messages again, not approvals. Use
  `decision_request` for a choice.
- A request posted by an admin over the CLI, API or MCP waits on the orchestrator, which can
  also close a request it escalated. A nudge to a busy orchestrator is queued, not refused.
  Nodes can update in either order.
- Standing approvals now require an independent review and a clear review history. Approve
  other candidates individually in the merge queue. Earlier requests for changes count even
  on legacy reports or after deleting a review. A new grant warns when no local checks
  are selected. Update the primary first.

- Review checks can open exports from repositories with many refs. Exported symbolic refs
  retain their targets, including the remote's default branch. Nodes can update in either order.

- Dashboard icon buttons share a 44 px target on phone layouts, including beside other controls.
  Compact controls embedded in fields and inline text keep their own sizing.
- The dashboard port alert and `vespiary doctor` lead with SSH tunnel and HTTPS reverse proxy
  guidance. Refreshing the service's port rule requires systemd support, which Ubuntu 24.04's
  systemd lacks. Nodes can update in either order.
- Forwarded-message tests identify requests by the event that posted them.

- Close stuck review alerts after the saved work is pushed or a later manual review returns a
  valid verdict for the same commit, respectively. Review history shows why an attempt failed.
  Drain a node before planned maintenance to suppress new heartbeat alerts while it is offline.
  Update the primary first for the alert checks and dashboard.

- Checks in writable review exports can read Git history at the reviewed commit after
  setup. The checkout and Git metadata stay read-only. Nodes can update in either order.
- Review autopilot requires concrete blocker answers. Converge reviews block wrong results and
  violations of recorded decisions on the first pass, and leave missing tests for existing base
  defects in the report. Update the primary first so it recognizes the new finding classes.
- Approved reruns and fixes share one live merge queue entry, including fixes of reruns
  queued before the upgrade. Queued reviews of superseded
  commits are cancelled. **Run again** can supply a fresh review after a loop stops.
  Approving a new MCP removal applies it immediately. Repeated pending requests share one
  confirmation. Update the primary first, then the satellites. Confirmations filed by older
  nodes still need a second call with the reference.

- With per-entry approval, independent changes can land while another request waits.
  A landing withdraws other requests for the old base. With `waitForRequiredCI` enabled,
  the queue reads all pages of GitHub results before asking and pushing. It retries
  incomplete responses. Both the queue and CI monitoring treat duplicate GitHub results
  as incomplete. The orchestrator ignores mentions of owner waits in status summaries.
  Nodes can update in either order.

- The dashboard model picker groups aliases under versioned names and shows context windows
  where known. Saved aliases still work. Nodes can update in either order.
- The dashboard memory legend wraps without a scrollbar and shows extra jobs behind **+N more**.
- Alerts explains empty results for each filter. Select mode uses a dedicated checkbox column
  on desktop and phone layouts.
- The merge queue now checks GitHub rulesets even when classic checks are disabled and explains
  how to configure a base branch with no required checks. Update the primary first.
- Review loop rounds scroll inside the job card and show up to four findings per round,
  with **Show more** opening the rest in a dialog. Closing the dialog preserves follow-up drafts.
- The dashboard shows reasoning effort on a separate line in the model tooltip.
- With `keep`, the merge queue can land a fix with its approved history after an earlier
  entry was removed. The fix follows replacements of that entry’s prerequisites and takes its place
  for waiting jobs. Earlier refusals and approvals still count when jobs enter the queue out of
  creation order. Fresh autopilot reviews cover the whole change even for fixes queued before
  the upgrade. Update the primary first.
  Request a fresh review for a fix reviewed only against the previous round.
- **Settings → Messaging → Notifications** controls chat delivery by category, channel and
  destination. Choose immediate delivery, timed digests, daily delivery or silence. Quiet hours
  follow the instance time zone. New configurations send only notices needing attention.
  Existing presets keep their previous coverage. Run `vespiary messaging progress attention`
  to switch. Update the primary and all potential leaders before saving new schedules so an
  older leader cannot send delayed notices early. Long digests split across messages and resume
  where they stopped even after a switch to immediate delivery. Delayed DMs can use another
  eligible channel. Daily items stay due across quiet hours.
  Progress digests keep their own hourly limit, including after delivery resumes.
  Held approvals recheck owner and decision permissions before delivery.
  Human decision notices and reminders stay private even with group approval summaries enabled.
  Update the messaging leader and any node that can take over to apply this to queued notices.
  Early decision reminders wait for their destination's delivery gap. Persistent store and
  terms notices keep their first-seen time across inbox sweeps. Queued warnings retain the
  previous version's preset behavior after rollback.
  A spent hourly limit no longer holds back an approval or alert waiting in the same digest.
- Chat messages share one layout: a header per category, the same state words, a `To do:` line
  when you have to act and times in the instance time zone. The orchestrator's notes and mentions
  have their own `messages` category, and they and personal inbox subscriptions follow your
  notification rules, intervals and quiet hours.

## 0.1.1 (2026-12-27)

Fixes for security, data safety and reliability, and a round of dashboard work.

### Upgrading

Update the primary and every satellite together: they do not mix with 0.1.0 for saved work,
removed nodes and refused connections. A removed satellite that still runs an older version and
restarts its daemon leaves its agents running. Git hooks set globally on a satellite are not seen
by the primary, so only a project's hook override keeps jobs away from that node.

### Changes

- A pending decision request now lists every choice with its consequence and its default marked,
  beside the request's details on a wide screen and below them on a narrow one. **Choose** opens
  the list and **Continue** asks to confirm. **Answer in note** can no longer be sent without a
  note, from the dashboard, the CLI or the API. Decision cards and bulk decisions have no note
  box: open **Continue with a note** to write one in the Markdown editor.
- **Sign in** is a labelled button only when a sign-in is needed. Signing in again is an icon,
  as are **Create follow-up job** and **Split into sub-jobs**. A card's selection checkbox sits in
  its corner, stack titles are smaller, and a job report written in JSON shows as code.
- **Dismiss** an approval or decision that is outdated or no longer matters, on its card, for a
  selection, or with `vespiary approvals dismiss <ref>`. Nothing is chosen, approved or run, and
  the same request is not filed again while it would have stayed open. It replaces the dashboard's
  **Withdraw**. See [dismiss a request](docs/security.md#dismiss-a-request). Update the primary.
- Temporary gh, glab and Git host failures now retry with backoff. Vespiary keeps using the
  last verified token while it is valid. Jobs waiting for credentials keep their attempts,
  and jobs with no changes finish immediately. If a credential is still unavailable after
  four retries, Vespiary keeps the commit on the node, alerts the owner and frees the job slot.
  Update the primary first, then the workers.
  For CLI logins that depend on a desktop session, see [Git accounts](docs/cli.md).
- Fixed tests that failed in reviews with long scratch paths or a read-only system temp folder.
- Open **Test memory retrieval** from the magnifying glass in the Memory header.
  Preview a multi-line task and see [match scores](docs/memories.md#test-memory-retrieval)
  from 0 to 100, matching words and tags, and why notes were included or left out.
  Job selection is unchanged. Update the primary for the new dashboard and preview details.

- Update writable jobs before launch and publication when their target moves. The executor
  combines independent Markdown list additions and resumes the same agent session for conflicts
  when available. Shared list continuations need manual resolution. Automatic list merges
  preserve owner review for test-only fixes. Rebase queues keep committed work linear
  and review continuations from the commit they share with the target.
  Queued and running jobs no longer show an earlier stale-base error. Update the primary
  and each executor in either order. Both need the update for rebase queues.
- Owners can allow [custom job branch names](docs/git.md#job-branch-names) per project.
  Existing projects keep their current behavior. Update the primary first, then all satellites
  before enabling patterns. Older nodes refuse custom pushes.
- Choose **Select** to reveal dashboard checkboxes, select ranges with Shift-click and use
  **Actions** for bulk changes. Escape clears the selection. Alerts, notifications, review
  loops and live activity now use the queue table layout. See [list actions](docs/dashboard.md#select-items).
- Tidy merge queue commit and review badges, align row actions, and highlight the landing approval
  button. Long status reasons open in selectable tooltips, with next steps on the row.
- Frame review-round charts and show elapsed time and the start time on Running badges.
  The running dot pulses when reduced motion is off.
- The merge queue now shows the resolution status, highlights lines from each side of a
  conflict and displays the resulting changes with the job page’s diff viewer.
- Edit arguments and environment variables in compact rows in the dashboard. Paste several
  `KEY=value` lines at once and fix invalid or duplicate names before saving. Long names
  no longer push the remove button off screen. No configuration changes are needed.
- Agent cards now show separate icons for account settings, provider settings, models and
  account actions. The gear edits the account label and weight. **Models** sets or clears
  the default for all accounts of that provider. Removal stays separate.
- Open **Memory by job** in a scrollable dialog on the Overview. The Capacity card keeps its
  height as the job list grows, and the memory legend scrolls within the card.
- Owners can send approval references, progress, alerts and daily brief summaries to a channel’s
  group from Integrations, the CLI or `groupMessages` in config. Everyone in the group sees them.
  Delivery stays private by default and approval permissions are unchanged. If the group refuses
  a post, such as after the bot was removed, the notice goes out privately. In a cluster, update
  the leader first and all other nodes before saving the new field.
- Only owners can now answer the confirmation gate's questions about Vespiary administration, and
  the orchestrator's questions about security or system configuration files. Before, an approver
  could approve them in chat or on the dashboard. Such a question has the kind `gate.owner`, also
  when a satellite not yet updated asks it. People who only approve are also no longer notified of
  other requests only an owner can decide.
- A file remote is now read together with its credential, so a change made in between can no longer
  send the new password or key to the old server.
- Failed checks now leave out a first line that lost its start, so the rest of a secret on a very
  long line no longer shows.
- Telegram bot tokens are now masked on their own, not only inside a Bot API address.
- Telegram channels no longer follow a redirect, which would take the bot token and messages to
  another server, or log the address of a failed request. An `apiRoot` must start with `http://` or
  `https://`.
- Transcript masking no longer slows to a crawl or overflows on very long lines, and ends a quoted
  header at its own quote.
- The review of a write-back no longer hides changed text: a moved file whose old name became a
  folder shows its own changes first, and a line of text can no longer make a file look binary.
- A skill's files and an MCP server's declaration now show � for each character that would not
  show, such as one that reverses the text after it.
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
- Fixes and reviews that need an unpublished commit wait for the node that saved it, also after a
  lost connection. Recovery alerts name that node. **Push again** and `vespiary jobs push <id>` can
  recover a Git commit through the primary while the satellite is connected. Update the primary
  first, then the satellites. Older satellites keep their work locally until upgraded.
- Git jobs in a cluster and other jobs that push automatically now reject custom output branches at
  enqueue, unless the project's job branch patterns allow the name. Omit `--branch` for a
  generated name. Retrying publication of earlier work on a custom
  branch, or on the branch of unrelated work, uses the job's own generated branch and leaves that
  branch alone.
- Jobs that replay or merge branches can now read intermediate file versions in private Git
  projects. Set [`providerOverrides.clone`](docs/configuration.md#full-git-clones) to `full` to
  have the daemon fill in existing clones and keep them full. This also restores project history
  after a shallow fetch and preserves shallow history from other repositories. The default stays
  blobless.
  Update all nodes in any order before enabling this option. Older executors ignore it.
- Owners can sign in to agent accounts directly on both **Agents** and **Installed**, even
  after a previous successful check or a network error. The dashboard identifies the node
  handling sign-in and explains how to sign in elsewhere. Update the dashboard node first.
- Removing a satellite (`vespiary nodes rm`, or the dashboard) now revokes its node tokens. To bring
  it back, join it with a new token. Update the primary for this. Satellites removed before the
  update keep their tokens: revoke those under Security. An older satellite that restarts after it
  was removed leaves agents it had running: stop them, or update it before you remove it.
- A satellite whose node token the primary refuses stops its jobs, leases nothing and says why in
  `vespiary doctor`. A primary it cannot reach is still retried as before. Update the satellites.
- A node can no longer lease a job while it is being removed, and a join under way can't bring a
  removed node back.
- A refused tunnel connection is now closed even when the client keeps its side open. Update the
  primary.
- Fixed commands and agents that outlived what started them. A daemon command that reaches its
  time limit now takes its child processes with it, and a headless orchestrator turn ends its whole
  process group, so processes it leaves behind no longer keep running or hang a shutdown.
- Stopping the daemon or losing leadership now stops every orchestrator at once, even if one of
  them fails to stop. An account check no longer leaves a running headless turn looking idle.
- Fixed Grok replies split into one line per streamed chunk.
- `vespiary orchestrator attach` now says that a headless orchestrator has no terminal, and what to
  use instead.
- A job cancelled while its checks run now ends as cancelled, not as failed checks. A check that
  times out is named.
- Writing jobs with Git hooks no longer start on a node without an agent user and fail there. They
  wait for one, and a merge queue entry that no registered node can run fails and says why. For a
  satellite this counts hooks set in the project's overrides. Update the primary and satellites.
- A seeded account that was renamed or removed no longer stops the daemon from starting. It logs a
  warning.
- `vespiary doctor` warns about programs and settings of the daemon's user that belong to another
  user.
- Fixed settings exports that an import refused because a person's projects were listed by id.
- A usage reading is saved together with its alert, so a failed alert is raised again, and an
  unchanged reading is not written again.
- A chat channel whose connection hangs no longer holds up other channels, later changes or a
  shutdown. A channel you disconnected stays disconnected when its settings change.
- Telegram and Discord channels stopped while they connect no longer connect again.
- A channel with an empty `issueBase` option links issues to `instance.issueBase`.
- Saving a channel in the dashboard sends only the fields you changed, so an old form no longer
  undoes changes made elsewhere in the meantime.
- The merge queue says why it did not take approved work: under **Approved, but not queued** on
  the queue page and on the job page. **Queue reviewed work** now shows what happens to work the
  autopilot approves, and only on a project's first branch, which is where approved work goes.
  Update every node that can run the merge queue or serve the dashboard.
- Fixed the dashboard missing events and showing stale data: pages reload after the live stream
  reopens, busy pages reload within two seconds, an older answer no longer replaces a newer status,
  and a change made while a page loads is read again. The log view adds missed entries in order,
  and a long event replay no longer ends the connection.
- Fixed dashboard forms and dialogs that changed under you: a model download or removal keeps the
  chosen node, a new job and a memory search keep their project, the first account form stays open,
  and closing a sign-in cancels one that starts late.
- Smaller dashboard and accessibility fixes: the changed files list scrolls, buttons fit on phones,
  **Wrap lines** shows that it is on, `.mjs` and `.cjs` code is highlighted, a cancelled passkey
  prompt says so, and a satellite that never connected is not called offline.
- On **Memory**, select suggestions to accept, discard or merge them across
  pages with one confirmation. **Discard** is the only delete action on a
  suggestion. A bulk merge saves one earlier version per note whose text
  changes. Update the daemon serving the dashboard before using bulk review.
- The CLI and API can approve or reject several memory suggestions together. Send `targets`
  with each note’s id and revision. Update the daemon serving the request before using
  batches. Single decisions still work.
- Listing and importing memories after a large import could stall the daemon
  long enough to lose leadership. Each node now reuses checks on unchanged
  text and rebuilds its in-memory index in small groups. Markdown preview
  and import let SQLite renew the leader lease between groups. No migration or
  cluster update order is required.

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
