# Changelog

All notable changes to Vespiary are listed here.

## Unreleased

## 0.2.2 (2026-12-31)

Two fixes on top of 0.2.1: your own reply on your own request reaches the orchestrator, and pre-push hooks run on hosts that refuse a fresh `/proc`.

### Upgrading

Back up first, then update the primary and then the other nodes. There is no database migration, no service unit changed and there is nothing to configure. Coming from 0.1.3, read the upgrade notes of 0.2.1 below too.

### Changes

- Make the account-row Storybook tests use a fresh login-tools fixture for each
  story so the missing-program scenario passes regardless of story order.
- A reply you write on your own request, such as on the Requests page, now reaches the orchestrator as your next message. Before, it was only marked as answered and then came back to your chat as if Vespiary had written it. In the dashboard chat it shows as your own message.
- Let sandboxed pre-push hooks run with an empty private `/proc` on hosts that refuse to mount a fresh one.
- Keep the missing-signer CLI test's socket path short when the temporary directory path is long.

## 0.2.1 (2026-12-30)

This release follows 0.1.3. There is no 0.2.0: an earlier release had that number and was
withdrawn, and it cannot be used again.

0.2.1 is about who may do what: new built-in groups and custom ones, roles per project, and settings for how many approvals a landing needs. It also adds opt-in browser notifications, CPU limits for jobs and separate private conversations in the dashboard chat.

### Upgrading

Back up first (`vespiary backup <file>` for SQLite, `pg_dump` for PostgreSQL) with the key and configuration. If `dashboard.origins` is empty and you use passkeys on a port other than Vespiary's own, such as through a tunnel or a local proxy, add that origin and every other address you use before upgrading. Update the primary first, then every satellite. With shared PostgreSQL, stop all members before starting an upgraded one. Database migrations 085 to 094 run at start. The memory controller unit changed for CPU limits, so on system installs upgraded by hand, run `vespiary install service` with your existing options on each node, then restart.

- Nobody is moved into a new group, but some existing rights narrow, as below. Existing tokens and OAuth grants keep their roles. Old role tokens stop working in 0.3.0.
- Approvers, including `approver` tokens, can no longer approve destructive tool calls, only deny them. An owner or admin confirms them, and confirmations waiting during the upgrade need a global owner or admin.
- Automatic landing turned on before this release, 0.1.3 included, ends with the upgrade. An alert names each queue, and an owner has to turn it on again. Update every satellite before you do.
- **Approvals needed** starts at 1 and **Approvals of people who had a part count** starts off, as before.
- The merge queue now lets other work pass work that waits for a person, and keeps an approval when it rebuilds a commit unchanged in substance.
- In a project with several merge queues, `vespiary merge-queue pause` and `revoke` now need `--base`. Check your scripts.
- Chat approvals are short notices, and 👍 approves even what the message cuts or leaves out. Approvals announced before the upgrade can only be denied in chat.
- Until a satellite is updated, file edits that need approval cannot be approved for its jobs.

Rolling back to 0.1.3 needs no restore, but first remove `mergeQueue.checkReaders`, `mergeQueue.firstFixModel` (also from projects) and `executor.limits.cpuCores` if you set them. 0.1.3 rejects these keys: its merge queue fails on the first two, and it replaces all executor settings with their defaults on the third. It also ignores both approval settings, so work lands on one approval there. It knows no groups: remove anyone who is in no group, or their passkeys, since they could sign in and read node, settings and account pages. New tokens that act as their person are refused until you update again. Let running jobs end first.

**Not tested:** mixed versions of primary and nodes, real browser and phone push services, real chat apps, protected-file Edit and Write with a real Claude Code, and check handling against real GitHub.

### Changes

- Jobs can recover unfinished edits on the same node or start fresh, and agents leave automatic
  checks to Vespiary. Update the primary first. **Start fresh** works on a node once it is updated.
- The server supports opt-in Web Push notifications per browser, with details kept in the dashboard. Update the primary first.
- Projects can choose the first model to fix failed job checks and see costs including fallback in Usage. Update the primary first. Older workers keep using the author.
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
- Automatic landing that an owner turned on in 0.1 ends with the upgrade, because that release kept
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
- 0.1 releases ignore the two settings. So do the original 0.3.0 release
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
- Retrying a job preserves upstream files and unresolved conflicts. A fresh start or a return from
  another node keeps the old working files, index and its staged content under the job folder.
  When replacement stops partway through, the next retry restores the draft or finishes the reset.
  A plain retry keeps ignored files where they are.
- Keep commit-only landing decisions on their tested commit. Ask again if required CI stops naming checks before rebuilt work lands and there are no local checks. Update the primary first.
- Ask again when rebuilt work has no local check or named required CI check, recognise GitHub repository aliases, accept newly numbered 0.3.0 release candidates for landing rules, mask unclosed quoted passwords in browser logs, and reuse the file browser for installation review.
- Removing or moving a passkey now also ends the confirmations it gave in the last ten minutes, in
  sessions that another passkey opened.
- The merge queue reuses accepted answers to unchanged conflicts when rebuilding the same entry. Checks and required reviews run again. Update the primary first.
- Turn on browser notifications under **Profile → Notifications**. They arrive with the dashboard closed and name only the kind of news. Update all nodes before turning them on.
- A node can only report the results of a run; it can no longer change anything else about a job. Update all nodes.
- Git that Vespiary, a job or a review starts now reads history and objects from the objects themselves: the commit-graph of a clone is not used, and neither is its multi-pack-index, except by jobs that write and by the maintenance of a clone, which keep it true to the packs. Walking a long history can take longer. Update every node.
- Requests that come from somebody's private chat are now shown to, counted for and answered by only that person, owners and the orchestrator.
- Repaired work whose landing request is answered without a yes now lets the rest of its branch land. Waiting work reads GitHub only once enough people approve it, at most once a minute. An unticked review stays outside a grant after another review of the same commit.
- Hardening: when Vespiary writes a job's final, repaired or replayed commits, it updates only the branch it read from the checkout before, directly and from the commit it expects, and only if that branch may take the job's work.
- A change is now checked against the access the caller has once the whole request has arrived,
  and a change to people, groups, tokens, invites or link codes once more as it is written.
  Demoting or removing an owner now ends every open chat link code; make new ones where needed.
- Harden passkey sign-in and unknown addresses. With `dashboard.origins` empty, passkeys now work only on Vespiary's own port: if you use another one, such as through a tunnel or a local proxy, add that origin to `dashboard.origins` first. Requests to unknown addresses are answered without reading their body and count against the rate limit.
- Link codes are now taken in private messages only, and one sent to the group or refused as a conflict stops working. The daemon's log now masks credentials in errors and messages.
- Hardening: a wait for a usage limit now lasts at most eight days, and a write back to a file server
  checks each file against its Git blob id before sending anything.
- An account that still waits for a date far in the future, saved by an earlier version, keeps that wait. To end it, replace the account's credential.
- An approval announced in chat before this update can only be denied there; approve it on the dashboard or with `vespiary approvals approve`.
- The chats, sessions and accounts that requests and messages came from are now shown only to owners; a request keeps them for the orchestrator and its sender too.
- Commit titles that Vespiary writes for a job follow the style of the target branch. One untyped
  title on a job's branch no longer makes the later ones untyped too, which failed the commit message
  check of projects with Conventional Commits.
- Known limits of this release:

  - A hostile job can make the review and the **Changes** tab show other text than the pushed commit
    holds. Look at the change on the Git host before you approve work of a job that read text from
    strangers, and use no standing or automatic approval for such projects.
  - Approve write backs only in file projects where you trust every job, not only the one that made the
    change.
  - Pages served on other ports of the same host receive the dashboard's session cookie.
  - A node that was taken over can hold up other jobs' work.

- Approval cards look alike: a review loop now shows "Another round" with its other answers named in a menu, instead of unlabelled icons, and Dismiss is the same button on every card.
- Contributors: CI splits the Node tests, the oldest Git tests and the stories into more shards and collects coverage on Node 24 only. The names of the required checks stay.
- An approval in chat is now a short notice: a title, who asked, one line of at most 200 characters
  (only the first line of a summary) and a link, with 👍 and 👎. A yes approves even what the message cuts or leaves out, such as a file's
  change, a tool call's arguments or a held job's prompt. Follow the link to read all of it first.
  Group posts and digests now name the kind of action. On WhatsApp, a reaction or quote in the group
  counts only on the bot's own message.
  Owners can answer in chat what is for owners. Chat can only deny what needs a passkey, tools with
  the policy `once` and a review loop without a further round. The audit log records the message sent on that channel, or only the line naming the approval where a
  group post or digest carried it.
- Known limit: jobs on one node are not fully kept apart, and a job can influence a review that runs beside it. Do not run work you distrust on a node whose reviews land without a person.
- Contributors: a scaling test that measures over its limit on a busy machine takes more samples before it fails.
- Revoke now sits beside the approval it revokes, at the top of a branch in the merge queue, instead of on a row of its own.
- The top of a branch in the merge queue is less crowded. **Queue reviewed work** is now a button beside pause and settings, the branch's rules are one quiet line under its name, and the approval has its own highlighted box with its actions in one menu. A warning takes one line and links to the entries it is about.
- In a project with several merge queues, `pause` and `revoke` without a target branch are now refused
  and name the queues, instead of stopping one and leaving the others landing.
- Reviews of stacked work show all of it. Update your satellites too: an older node does not know this yet.
- Show each finding's own file and line when confirming bulk Follow-up actions.
- An approval of a file edit shows what the edit changes on the dashboard and in the CLI. Chat names
  the file only and says that the change is not shown. Edits longer than 16,000 characters are
  refused, and a request without its change can only be denied. An edit in which Vespiary masks what
  looks like a secret is refused too; a reference such as `${NAME}` is fine. Update the primary
  first, then every satellite: until then, edits that need approval cannot be approved for jobs there.
- Keep the audit record for each retried or removed merge queue entry small when confirming a bulk action.
- Show compact, counted lists in dashboard bulk confirmations and offer a scope choice only
  when it changes the affected items. Update the primary to see job titles in queue clear and
  history deletion previews.
- Chat names the server and the tool of an MCP server's tool call, and never sends the value of an
  argument. Read the arguments on the dashboard or with `vespiary approvals show`. Update the primary.
- Check for external landings on the branch identified by the original checkout and its work history. Keep reviews open when the target is ambiguous.
- Let approved replacements join a retained merge queue when their checkout and review series match earlier work there. Use that queue's automatic enrollment setting.
- Try compatible swarm fallbacks when a check repair inherits a disabled provider. Validate explicit repair targets as configured.
- Clear a rerun's pending verification message and report the merge queue's enrollment decision on its own review loop.
- Keep a job branch when cleanup cannot identify its target from the checkout or when its work landed only on another branch.
- Keep unsaved project settings intact when pressing Enter in the branch cleanup preview's filter.
- Preserve the address of a qualified implicit merge queue recorded under earlier policy terms for the same repository.
- Keep partial dismissal errors visible after the follow-ups list refreshes. Preview eligible failed merge queue entries and verify the confirmed set before retrying or removing them.
- Verify qualified legacy queue targets against the live branch while keeping their stored
  addresses. Keep existing entries and reconciliation on their original target if the host's
  implicit default changes. Delay landing alerts until a pending target has been verified
  and the work is queued. In a cluster, update the leader first so it can resolve pending
  enrollment notifications.
- Work made from other work keeps its target branch. Sub-jobs, splits, children of waiting or read-only
  jobs and **Run again** on finished work no longer go to the default branch. If the branch of the
  source is not known, Vespiary asks you to name one with `--base-ref`, `base_ref` or **Base branch**.
  Jobs that a running worker asks for then start where its own job started.
  A review finding no longer joins a fix for another branch. The queue, job page, `queue add` and spawn
  answers show the base. Jobs queued by an earlier version keep the base recorded for them.
- The time it takes to mask secrets in a long text now grows with its length, so a long approval
  request or issue text no longer holds up the daemon.
- Validate unmarked CI settings in project seeds and preserve inactive CI values
  under `legacyCi` in administrator exports. Upgrade the daemon and CLI before
  restoring these exports. In older seeds, move a known inactive value from
  `providerOverrides.ci` to the project's `legacyCi` field before restoring.
- Keep the merge queue drag handle and its focus ring fully visible inside each reorderable
  row at desktop and phone widths. Stack rows sooner so that job titles stay visible in
  selection mode.
- Fix the notification defaults story by enabling Jobs before selecting Only critical.
- Check publication conflicts against the immediate checkout branch so stacked work gets a writable refresh when the conflict still applies.
- Read publication conflict evidence before opening the review transaction, then verify that it still applies to the locked work.
- Use GitHub ref update responses for landing reconciliation. Require a proven leased update to record a protected ref transition.
- Resolve an implicit merge queue for an origin-prefixed default using the branches advertised by the Git host.
- Apply job-scoped merge queue commands to the job’s single active lane when no base is given. Ask for the base when multiple lanes match.
- Restore projects with legacy CI overrides from administrator seed exports. Upgrade the
  daemon and CLI before retrying an import that failed on project policy.
- Show that a queued job is waiting for its pinned node to register.
- Reject malformed current CI settings during bootstrap and config import so a
  failed restore cannot silently enable CI observation or drop workflow filters.
- Reject a job pinned to a runner whose known architecture cannot run the selected local provider.
- The confirmation gate, which runs before each command, file read and file edit of a Claude Code
  agent, and the programs that sign its commits start several times faster and use much less memory.
  Being faster changes nothing
  in what they decide, print or sign, and there is nothing to configure.
- Jobs start with much less work: the process that runs a job, and the launcher that starts it as the
  separate agent user, no longer load every command of the CLI first. About 260 to 340 ms of CPU less
  for each job.
- Looking for the next job no longer gets slower with each finished one. With SQLite and 20 waiting
  jobs, the daemon stopped for about 50 ms every time in a project with 30,000 finished jobs.

## 0.1.3 (2026-12-30)

Fewer stalls, a quieter chat and a calmer dashboard. 0.1.3 is the last 0.1 release.

### Upgrading

Back up first (`vespiary backup <file>` for SQLite, `pg_dump` for PostgreSQL) with the key and
configuration. Update the primary first, then every node before it can take over. Database
migrations 081 to 084 run at start. Service units did not change, so `vespiary install service` is
not needed.

- Chat is quiet by default under the `attention` preset: approvals once, questions, direct messages
  and mentions. Turn other categories on in **Settings → Messaging → Notifications**. Saved rules,
  the `quiet`, `normal` and `verbose` presets and saved personal subscriptions keep what they send;
  change them there, or in your profile's delivery settings, to hear less.
- Repeat reminders for pending decisions are off unless you saved a positive interval.
- Findings you accepted with follow-ups on an earlier version need a fresh review before they land.
- Older jobs without a record of their branch may need your approval to land.
- A queued follow-up fix that depends on an earlier one waits until that fix and its review finish.

Rolling back to 0.1.2 needs no restore, with two exceptions. If you set the reminder interval to
`0`, first set it to a positive number or remove it, or 0.1.2 cannot read any messaging setting.
A follow-up fix waiting on an earlier one never starts on 0.1.2: cancel it and queue the follow-up
again.

### Merge queue

- Work waiting for an owner or for a missing GitHub check is set aside, so the others keep landing.
  A check that never arrives raises one alert: wait for it or remove the entry.
- A failed entry whose fix or repair is queued or running shows as repairing, outside the Failed
  list and its bulk actions.
- Commits Vespiary writes no longer carry job labels in their subject, and a candidate that fails
  only commit message checks is rebuilt once without a model.
- Simple Markdown list conflicts skip the lightweight review and the approval of the repair when
  both additions are kept exactly.
- Known conflicts are checked against the live target first, and fixes that only had an incremental
  review get a full one.
- Branch creation retries when the queue lands work at the same time.
- Approved work joins only the queue of its base branch.

### Reviews and follow-ups

- Accepting findings with an owner passkey files the follow-ups and queues the reviewed commit.
- A stuck review loop is reviewed once more after Vespiary or the project setup changes.
- A refused or malformed report is retried with a correction or another model instead of looping,
  and a finished review is no longer lost to report bookkeeping.
- Automatic reviews cover the same diff that the report is checked against after a branch merges a
  newer target.
- The same problem found again stays on one follow-up.

### Chat and orchestrator

- Pending approvals are announced once, not repeated.
- A queued orchestrator message is typed at most once, across restarts too. Long messages that show
  as a paste chip are submitted; one that is not seen submitted raises an alert and is held.

### Dashboard

- The merge queue header groups the standing approval, lane rules and blockers. Confirming a grant
  shows the local checks, the target branch's GitHub status and the reviews it covers.
- Pages reflow beside the chat panel.
- Badges, inputs, busy buttons and notification actions keep their alignment.
- The branch cleanup preview can be filtered.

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
