# Changelog

All notable changes to Vespiary are listed here.

## Unreleased

### Changed

- Jobs can recover unfinished edits on the same node or start fresh, and agents leave automatic
  checks to Vespiary. Update the primary first. **Start fresh** works on a node once it is updated.
- The server supports opt-in Web Push notifications per browser, with details kept in the dashboard. Update the primary first.
- Preview project check rules, missing proof and misses on Projects and in the CLI. All configured checks still run. Update the primary before workers.
  Projects ignore incompatible legacy `checkSelection` values and preserve them in administrator seed exports and imports until replaced.
  Check previews resolve verified local base branches, render subset paths from the project directory, and use the full list for unsupported local imports. Adapter rules start a new draft with the corrected adapter version.
- Jobs survive short outages with five-minute leases. Repeated lost replies can no longer
  keep an unstarted job leased indefinitely. Update the primary first, then the nodes.
- Test comparisons now fit large suites, including 30,000 tests with hundreds of failures. Update the primary first, then workers.
- Reviews assign finding IDs, refresh known conflicts, switch providers after declines and verify test fixes automatically. Update the primary before workers.
- Owners can create, copy from built-ins, edit and delete custom groups on People or with `vespiary groups`. Update nodes in any order.
- People, Profile, Security, Memory, standing approvals, capacity and waiting files now follow changes made elsewhere. Update the primary first.
- Job output and reports highlight shell commands and unified diffs, with additions in green and removals in red.
- Set CPU cores and affinity per job or project and see measured limits. Jobs without a limit start and run as before. Update the primary first, then workers and their system units.
  Projects ignore legacy `cpu` values that do not match the new settings. A job that times out during preparation releases its CPU reservation.
- Job pushes and landings no longer use the name of a person who connected a Git account, unless it is their job or the project's profile. Satellites still push unchecked. Squashes keep the reviewed author. Update the primary first, then workers.
- Dashboard chat now keeps separate private conversations you can name, switch, clear or delete. Update the primary first.
- Jobs and the merge queue can compare Node and JUnit results, flag flakes and show check timings. Update the primary and then all workers before setting `mergeQueue.checkReaders`.
- Personal MCP clients follow the same permissions and projects as the API. Existing OAuth grants keep their roles.

- New built-in groups: **Admin**, **Developer**, **Write** and **SRE**, and **Owner** can now be
  held for some projects only. Nobody is moved into them, and nobody's rights change. Their
  `approve` never answers what belongs to no job, such as a system upgrade
  ([docs/messaging.md](docs/messaging.md#groups)). Tokens can name `steer`, `operate`, `manage`
  and `own`.
- The dashboard shows each person the controls of their roles, in the projects they have them for.
  A project's **Members** and the People page choose roles per project, as do
  `vespiary people groups`, `people roles` and `projects members`. The API reference says who else
  than an admin may call each operation.
- Administration and operations open to the new groups; machines, secrets, accounts, backups and
  updates stay with owners, as does every setting or project field that runs a command or weakens a
  protection. **SRE** and **Admin** drain machines, run runner pools, start, stop and nudge the
  orchestrator and run the janitor, when they have the group for every project. Only an owner sends
  it a message with a nudge, and the audit log keeps its text. **Admin** for every project also adds
  and removes people, adds projects from other Git hosts, changes the open settings and reads the
  audit log; invite links stay with owners. **Admin** for one project changes its open settings and
  gives and takes its groups, up to **Developer**; only an **Owner** of the project chooses its
  admins or deletes it ([docs/api.md](docs/api.md)).
- An invite link for somebody else stops working once whoever made it is no owner any more.
- A custom group named `developer` or `sre`, made before those were built in, is again the one that
  name means.
- Alerts about security, terms and chat senders are for owners, and an API token reads only the
  alerts its own list allows. Nobody dismisses an alert they may not read.
- **The built-in groups now work inside their projects.** `queue` or `operate` changes jobs,
  `steer` runs review loops, stacks, pushes, follow-ups and CI, `operate` runs the merge queue,
  `manage` deletes finished jobs and decides stuck reviews, and Developers, project admins,
  project owners and global admins approve landings there with their own passkey. What belongs to
  no project takes the permission in every project.
- **Who confirms a destructive tool call changed.** An owner or admin of the project it acts on
  confirms it, and a global owner or admin one of no project. Whoever only has `approve`, the
  older Approver role included, can no longer approve one; they can still deny it. A call that
  changes what is for owners takes an owner. An API token needs `manage` besides `approve` for
  it. Confirmations waiting during the upgrade name no
  project, so a global owner or admin decides them. Update all cluster members: one on an older
  release still lets whoever may approve confirm them.
- Every answer to a landing decision, **Keep parked** included, takes the right to approve that
  landing, and so does dismissing its request. Who loses that right in a project counts as an
  approver there for another day.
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
- Automatic landing that an owner turned on in 0.1.2 ends with the upgrade, because that release kept
  no record of the passkey. An alert names each queue. An owner has to turn it on again in the merge
  queue. Changing the approval settings above also ends it, even if they are changed back.
- Removing an entry from the merge queue on a program's request is refused once that program or its
  person lost access. The audit log names both.
- Approving, then losing the right or the passkey, takes the approval back, also a standing one.
  A standing approval also ends when one of these settings changes.
- A request to land that somebody answers with anything but yes now holds the job against every
  approval, until that person approves it or an owner selects **Withdraw rejection**. Before, it
  only stopped standing approvals. An owner who had a part in the work can withdraw another
  person's only where they could approve it.
- Releases up to 0.1.0 ignore the two settings. So do the original 0.3.0 release
  candidates through 0.3.0-rc.12, published before version numbering restarted. Set **Approvals needed** back to 1 before
  you go back to one of these, and update all cluster members before you raise it. A member on one
  that joins later raises an alert.
- Work that waits for a person no longer holds up its branch. It steps aside, the rest lands, and
  only work that depends on it waits. It is not rebuilt or checked again until it is approved.
  Work that an agent repaired still holds up its branch.
- An approval now counts for the reviewed commit, not for one tested candidate. When the target
  moves, the queue builds the work again, runs the checks again and lands it without asking again,
  unless an agent or a command had to change something to make it fit, a merge driver such as
  `union` was needed to avoid a conflict, or the target was rewritten. If there are no local
  checks and required CI names no checks or is off, the queue asks again.
- In a batch, approved work no longer waits for members that are not approved. It leaves the batch
  and is tested without them.
- A return to 0.1.0 counts only approvals given for exactly the commit an entry has, so work that
  was rebuilt after its approval is asked about again there.

### Fixed

- Retrying a job preserves upstream files and unresolved conflicts. A fresh start or a return from
  another node keeps the old working files, index and its staged content under the job folder.
  When replacement stops partway through, the next retry restores the draft or finishes the reset.
  A plain retry keeps ignored files where they are.

- Keep commit-only landing decisions on their tested commit. Ask again if required CI stops naming checks before rebuilt work lands and there are no local checks. Update the primary first.

- Ask again when rebuilt work has no local check or named required CI check, recognise GitHub repository aliases, accept newly numbered 0.3.0 release candidates for landing rules, mask unclosed quoted passwords in browser logs, and reuse the file browser for installation review.

- Removing or moving a passkey now also ends the confirmations it gave in the last ten minutes, in
  sessions that another passkey opened.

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
