# Dashboard

The daemon serves the dashboard at `/`, on the API's port. The only way to sign in is a passkey. It
updates live, works on a phone and follows the system's light or dark theme unless you pick one. The
terminal button in a page, card or dialog header opens **CLI commands** to copy
([cli.md](cli.md#the-dashboard-in-commands)). Hover over or tap a status badge with a dotted
underline to read more. The keyboard reaches those that report a problem.

People, Profile, System, Memory, standing approvals, capacity settings and waiting files refresh
when someone changes them in another tab or from the CLI. An open form keeps what you type, and
capacity settings ask which value to keep if the same one changed elsewhere. While visible, these
views also check once a minute, for changes such as an expired token. The status is checked every 30
seconds.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
  <img src="assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator, running jobs, review loops, node capacity and live activity">
</picture>

## Notifications

Open the bell next to chat or press **Alt+N**. **Needs attention** shows pending decisions and
urgent notices. The bell counts the unread ones and shows a dot for unread **Activity**. Opening an
item's link marks it read and takes you to the page where you act. A pending approval or request
notice clears when someone handles it. A failed job's notice clears when its work goes on: its
review loop continues or is approved, or a rerun, retry or fix of the job runs or succeeds. A
message you sent never counts as something for you to do.

**Activity** holds the news: finished jobs, progress reports and updates, grouped under **Today**,
**Yesterday** and **Earlier**. Search it or filter by kind and severity. Use **Mark all read**, or
an item's menu to mark it read or dismiss it. Items count as read after 24 hours. People see notices
within their current [permissions](messaging.md#permissions).

Notifications and chat share a panel beside the sidebar, which fills the screen on a phone. Escape
closes it.

For private digests, open the gear in the panel header, or select your name in the sidebar and
choose **Notifications** (`#/profile/notifications`). They start off. Choose a connected channel and
check it with **Send test**. **Only critical** limits a category to critical alerts.

The leader checks every minute. Quiet hours are off by default. Start and end are local times and
may cross midnight. They are stored in UTC, so daylight saving time can shift them. You can let
critical alerts through.

### Browser notifications

Under **This browser**, choose **Turn on notifications**, allow them and confirm with a passkey if
asked. Vespiary sends a test. Repeat this on each browser. On iOS or iPadOS 16.4 or later, first
choose **Add to Home Screen**, open the app from there and sign in again. If permission is blocked,
allow notifications in the browser's site settings and reload.

They arrive with the dashboard closed and follow your access, categories and quiet hours. Until you
change **Categories**, only approvals and requests arrive. Anyone who can see your lock screen can
read the kind of news. A tap opens the dashboard or, for an approval, the Approvals page, where you
choose **Allow** or **Deny**.

**Send test** checks a device and **Remove** stops delivery to it. Signing out stops notifications
there. An expired sign-in leaves them on, so on a shared device use **Stop notifications on this
browser** on the sign-in page. If the page says that delivery failed or stopped, turn it on again.

## Pages

| Page         | What it is for                                                                                                                    |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Overview     | Job, request and approval counts, a live timeline, and what is left to set up                                                     |
| Memory       | Notes that jobs receive, and suggestions to accept or discard ([memories.md](memories.md))                                        |
| Follow-ups   | Defects that reviews and agents left open, and what to do with them ([guide](review-convergence.md#follow-ups))                   |
| Queue        | Active jobs and a paged history, with every queue action ([below](#queue-and-jobs))                                               |
| Job          | One job's log, result, timeline, cost and resources ([below](#queue-and-jobs))                                                    |
| Tasks        | Tasks you wrote down, and the issues that jobs work on ([below](#tasks))                                                          |
| Orchestrator | A tab per orchestrator (`#/orchestrator/<id>`): state, limits, controls, board and pane                                           |
| Requests     | Requests from people and agents, who needs to reply, and conversation history ([below](#requests))                                |
| Approvals    | Pending approvals and the history of decisions ([below](#approvals))                                                              |
| Logs         | Every event and alert, and an owner's daemon errors and audit log, filtered and live ([below](#logs))                             |
| Usage        | Tokens and cost by day, provider, account, model, job, node or role, and usage limits                                             |
| Nodes        | Every node's health, capacity and capabilities, its own pages, and Add node ([below](#nodes))                                     |
| Tunnel       | Local listener, satellites, traffic and recent connections ([below](#tunnel))                                                     |
| Updates      | The updates available on every node, by node ([updates.md](updates.md))                                                           |
| Projects     | Import and manage projects, file remotes and write-backs ([below](#projects))                                                     |
| Integrations | Every connection to something outside ([below](#integrations))                                                                    |
| People       | People, roles, permissions, identities, passkeys and invites ([below](#people-and-passkeys))                                      |
| Settings     | Every settings section as a form, with tabs per group, reset and a search. The terminal button lists the command for each setting |
| System       | Sessions, API tokens, the command gate, the audit log and [backups](#backups)                                                     |
| Setup wizard | Owners during [initial setup](#first-sign-in) only                                                                                |

### Chat

The chat button, at the foot of the sidebar or in a phone's top bar, opens a panel where you talk to
the orchestrator. Ctrl+Shift+. (⌘⇧. on a Mac) opens and closes it, and Escape closes it. Its badge
counts unread answers.

**New chat** starts a conversation, named after its first message, and the list beside it switches
between them. You can keep 100. The menu has **Rename** and **Delete**. **Clear** removes the
messages and keeps the name. Clear and Delete ask first. Requests with their text and files, jobs
and notifications stay, and the orchestrator still knows what you asked. An answer to a cleared
message no longer shows in chat. The owner's `/clear` command is something else: it acts on the
queue.

Answers are formatted text, and a leading `/` lists the commands you may run. Owners, approvers and
people whose group may approve can attach files with **Attach**, drag and drop or paste, screenshots
included. Pasting more than 1,000 UTF-16 code units (an emoji such as 😀 counts as two) or 20 lines
makes a removable `.txt` attachment. **Edit in message** in its preview inserts the text at the
cursor instead. Drag the panel's edge, or focus it and use the arrow keys, to resize it. The page
reflows beside chat while it keeps at least 400 px, then chat opens over it, and full screen on a
phone. On a touch screen, Enter starts a new line. Closing the panel keeps what you typed and
attached.

It is a chat channel like the others, **Dashboard chat** under Integrations → Chat
([messaging.md](messaging.md#the-dashboards-own-chat)). It shows for people who may `ask` or
`request`, while the chat is on, and only on the cluster leader's dashboard.

### Arguments and environment variables

In provider settings and local MCP server declarations, each argument has its own row, and **Enter**
adds the next. Spaces stay in the argument and quotes become part of it. For checks and hooks,
**Edit arguments** opens the same rows.

For an environment variable, type its name, press **Enter**, type the value and press **Enter**
again. **Shift+Enter** adds a newline to a value. Paste lines such as `MODE=dev` into the empty name
field to add several, and correct highlighted names before you save. Keep provider credentials in
accounts. MCP servers use uppercase variable names and `secret:<id>` references.

## What each person sees

Your [roles](messaging.md#groups) decide what you can do, as in chat
([security.md](security.md#the-dashboard)), each in the projects you have it for. A global owner
sees and does everything. Everyone else sees Overview, Memory, Follow-ups, Queue and its jobs,
Tasks, Orchestrators (state and board), Requests, Approvals, Logs (without daemon errors), Usage,
Nodes and Projects, with the controls of their permissions:

| Permission | Adds to the dashboard                                                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask`      | Questions in [chat](#chat), if direct messages on `web` are allowed                                                                                   |
| `request`  | Requests to the orchestrator                                                                                                                          |
| `approve`  | Approving and denying approvals                                                                                                                       |
| `queue`    | Queuing a job, and cancel, park, resume, retry, rerun, move and reprioritize. Only an owner picks the account, node or GPU                            |
| `steer`    | Review loops, stacks, pushes, follow-ups, CI, dismissing alerts and pulling a project                                                                 |
| `operate`  | Running the merge queue. For every project: drain nodes, the janitor, runner pools and the orchestrator's controls                                    |
| `manage`   | A project's **Members**, open settings and **Landing approvals**, deleting finished jobs. For every project: People, Settings, adding projects, audit |
| `land`     | Approving landings, with your passkey                                                                                                                 |
| `own`      | Removing a project and choosing its admins                                                                                                            |

A control you may not use is disabled with a tooltip that says why, or is hidden, and an owner's
setting shows greyed. The sidebar leaves out pages you can't open: Tunnel, Updates, System's
sessions and backups and the setup wizard are an owner's, runner pools under Integrations need
`operate` for every project, and People and Settings need `manage` for every project. Anyone but an
owner sees only a pool's Overview and Logs: its settings, test, Codex sign-in and pairing, and
adding or removing pools are an owner's. `GET /api/v1/auth/state` returns your rights as
`user.rights`.

Someone limited to some projects sees only those: in the Queue and its history, job pages, Tasks,
Approvals, Logs, Usage, Projects and the Overview. Jobs and approvals of other projects open as not
found, and the Queue job dialog offers only projects they may queue in. Requests shows only their
own, since the orchestrator's answers may mention any project. The Orchestrator page covers every
project, so they have no access to it and can't connect an MCP client. Someone whose permissions
name no project reads every project's jobs, approvals and requests. Members see their own passkeys,
sessions and API tokens in Profile. Owners manage passkeys and sessions and send new-device invites
([security](security.md#the-dashboard)).

## Status label typography

Use sentence case for badges, chips, status labels, and status table cells. Keep acronyms
such as API and CI uppercase. The dashboard reserves uppercase styling for its small section
eyebrows, using the `.eyebrow` and `.setup-eyebrow` styles.

## Confirmations

Marking a task done from its menu or board takes effect immediately. **Undo** reopens it if you
have permission. Removing a job from a stack, draining one or more nodes, switching off agents,
disabling CI write access, skipping setup and reopening setup also take effect immediately.
You can reverse each from the same page or, for setup, from Settings.

A short question opens beside the button. **Cancel** has focus. Press Escape or click outside the
question to cancel it and keep editing. A longer review shows the affected items, a warning or
fields to complete. A passkey check still applies where required.

| Area                  | Short question                                                                                                                      | Full review                                                                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks                 | Delete a board or goal                                                                                                              | Start a task, start or resume a goal                                                                                                                                                                       |
| Jobs                  | Cancel a job with or without queued sub-jobs, delete a job                                                                          | Run again with a different account or without waiting for runner approval, cancel or requeue sub-jobs, change priority in bulk, cancel selected jobs, clear the queue, delete history                      |
| Merge queue           | Remove one entry, land a change without extra details                                                                               | Land with a warning, batch or change details, queue for a different branch, reconcile, remove selected entries, retry or remove failed entries, approve waiting landings, grant or renew automatic landing |
| Approvals and reviews | Stop future rounds, cancel a loop, allow three more rounds, authorize a class sweep                                                 | Approve, deny or dismiss a request, confirm a choice or note, accept findings and queue a commit, dismiss a review loop, decide selected requests                                                          |
| Alerts and follow-ups | None                                                                                                                                | Dismiss alerts for everyone, dismiss follow-ups, export an issue or request an agent fix                                                                                                                   |
| Chat and memory       | Clear or delete a chat, delete a memory                                                                                             | Accept, discard or merge suggestions, delete selected memories                                                                                                                                             |
| Orchestrators         | Stop, restart or remove an orchestrator                                                                                             | Restart after switching provider or account                                                                                                                                                                |
| Nodes and runners     | None                                                                                                                                | Remove a node, clean up files, accept a drop or fetch, update software or system packages, shrink or remove a pool, stop, drain or restart a pool or slot when live work would end                         |
| Integrations          | Install a model, remove a hub, server or skill, unlink WhatsApp or remove its channel                                               | Remove a model or use it for the swarm, disconnect or forcibly detach an integration, remove a provider account or another channel, accept terms                                                           |
| Projects and Git      | Delete a Git account or signing profile, enable CI write access, replace lists with unfinished entries                              | Remove a project, remote, Git token or GitHub Projects token, reset mappings, review branch cleanup                                                                                                        |
| People and profile    | Delete a group, unlink your Git identity                                                                                            | Remove a person, passkey, personal Git credential or another person's Git account or link                                                                                                                  |
| Settings and system   | Discard edits, reset a section or memory estimates, revoke a standing approval or token, sign out everywhere, change the backup key | Save despite a warning, allow a token origin, restore a backup, confirm with a passkey                                                                                                                     |

## Lists

Records you compare or return to, such as Queue history, tasks, the merge queue, requests, people
and accounts, have numbered pages of 10, 25, 50 or 100 rows. The address remembers page and size, so
links and Back work. Alerts, notifications, review loops and live activity use the same table layout
as the queue.

### Select items

Choose **Select** above a list to show checkboxes. Shift-click extends a range on the page. The
header checkbox or **Select page** takes the page, and **Select all matching** the filtered result
across pages. On a narrow screen the commands are under **Actions**. The count on a command says how
many items it acts on.

The main button runs the first available command and **Actions** has them all. Escape closes the
menu, and again, or the ×, leaves selection mode. A completed command clears the selection.
Confirmations list the items and their count, and ask for a scope when the selection and the filter
results differ. A large job history deletion or queue clear lists up to 100 of the confirmed jobs.
When a list sends requests one by one, a failure stops the batch: check the error and how many
completed before you retry. Completed changes stay.

| List                                    | Selection actions                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| Active jobs and history                 | Park, change priority, cancel, re-run, export and delete where eligible           |
| Merge queue                             | Raise or lower priority, retry, queue a fix and remove                            |
| Memory records                          | Pin, unpin, archive, restore, export and delete                                   |
| Follow-ups                              | Fix with an agent, export as an issue and dismiss                                 |
| Alerts                                  | Dismiss for everyone or export                                                    |
| Review loops                            | Dismiss                                                                           |
| Notifications                           | Mark read or unread, snooze or dismiss                                            |
| Pending approvals                       | Approve, reject, dismiss, choose an option, decide review loops or export         |
| Accounts                                | Test, enable or disable                                                           |
| Git accounts, profiles and mappings     | Test connections, verify grants or return mappings to defaults                    |
| File remotes, projects and integrations | Test connections or pull file projects                                            |
| Nodes, runner pools and slots           | Drain or resume nodes, start, drain, restart or stop pools, drain or enable slots |

Commands depend on your permissions and each item's state. Selection keeps the passkey prompts,
deletion checks and confirmations for live work, and returning mappings to defaults asks first.
Memory suggestions are reviewed, terms accepted, credentials changed and configuration edited one by
one.

**Mark all read** applies to the whole inbox. To limit it to the current filters, use **Select**.
Queue-wide commands also keep their own scope.

Activity, logs, audit records, transcripts and decision history have no selection. People, tokens,
sessions and passkeys are changed and revoked one at a time. Pushes, merge approvals and
reconciliation still take a check of each job or revision, and a live slot's work is ended on that
slot.

### Loading and navigation

Streams such as logs, audit, job events, transcripts, approval history and request replies load
ahead as you scroll, and Tab reaches the loading control. Scroll up for earlier chat messages and
job output. Short lists such as active jobs, nodes and projects show everything. Overview shows as
many recent events as fit, and **View all activity** opens Logs.

On a phone the filters fold behind **Filters**, whose number says how many apply, a row's actions
move into its menu, and the CLI command buttons are left out. A bulk change that can be undone
offers **Undo** for 20 seconds, longer while you point at it. Alt+Z moves the focus there.

## Alerts

Open **Alerts** under **Observe** in the main navigation.

An alert closes by itself once it is no longer true. A node that comes back closes the alert that it
stopped responding, a push the one about an unsaved branch, an answer the one about a blocked job.
The same goes for reviews that move on or whose work landed, reviewed work the merge queue took,
merges that work after a retry, limits that reset and anything whose job, node, project or runner
pool is gone. The alert that the orchestrator does not start closes once a session lasts a minute,
or someone starts or stops it. **History** says why each one is over.

For a stuck review loop, saving the failed push closes its publication alert. A later manual review
with a valid verdict for the same work and commit closes the reviewer infrastructure alert. The
original loop stays in the job history.

Repeats of an alert share one row with a count. Expand the title to see each time, review rounds or
branches ready to land. **Wake** opens the orchestrator nudge dialog.

Overview and **Needs action** show and count only what waits for you: open alerts that are not old
and that you may act on. Usage limits, which reset by themselves, and steps the review loop retries
are not among them. **All** adds the other open alerts and recent news, and **Info** shows only news
and what ends by itself.

An alert is **Stale** when nothing new came in for a day, or for 30 minutes for a single event in a
job. Stale alerts move to the end of **All** and expire after a week.

Owners can use **Select** above the alerts table and choose **Actions → Dismiss for everyone**,
which also closes their earlier repeats. The next repeat is a new alert. Search looks in title,
subject, detail and the reason in History. Logs keeps the individual events.

## Queue and jobs

The Active tab lists running, queued and parked jobs, History the finished ones. Both search titles,
prompts, job ids and branches, and the address keeps filters and search. Clear the search before you
clear the queue, since that affects all waiting jobs in scope.

For a parked job, the queue and job page show when Vespiary can first
[consider a retry](architecture.md#the-queue), whether the orchestrator has been offered
the job, or why it will stay parked. The start time depends on runner and provider availability.

The sidebar's Queue link counts the active jobs and, for owners, the waiting merges. The merge badge
is amber when a merge needs a decision or its queue is paused, and red when one failed. On a phone
the menu button carries a dot in the same colors.

Hover over, focus or tap a **Running** badge for the start time and duration, and a model name for
its reasoning effort. In the merge queue, the copy icon copies the full commit hash, and **Approve
Land** shows on a row that waits for you.

When waiting jobs cannot start, Overview and Queue say why. For a job that waits for one node they
name both and the step that helps: **Run on another node** (`vespiary queue node <id> any`), or the
commands that sign the agent in there. A job whose work is saved only on its node cannot leave it.

You can queue a job, move it up, down, to the top or bottom (passing a job of another priority takes
its priority), set its **Priority** (above or below 0 shows **High** or **Low**), cancel, park,
resume, retry or rerun it, clear the queue and delete history.

A job's page has its live log, stderr, setup log, result, timeline, tokens, cost, CPU and memory,
the job it reviews or reruns, the approvals it waits for, **Rerun** and **Delete**. A job that
succeeded without a push has a **Not pushed** badge, and its page names the node with the work, the
reason and the next step. Where the project keeps branches local, it links to that setting. If the
target [moved while the job ran](review-convergence.md#completion-checks-and-moving-bases), it names
the commit the work was checked on, the newer target and any files in conflict. An owner can choose
**Push branch** to publish the commit, also for an earlier job, while the node still has it.

**Changes** on that page lists the commits of a finished job and the files it changed, with each
diff in the viewer that [Projects](#projects) describes. A note says when changes from earlier
rounds or another branch are listed too. Stored secrets and known token formats are masked. The tab
shows when the node that serves the dashboard ran the job. **Changes** is read from the project's
clone on that node, which jobs can write. The Git host shows what was pushed.

**Details** shows the last commit of every successful job with commits, except the merge queue's
own, and links to the Git host once it is pushed.

When you import a repository, **Automatic** enables pushing only after a fresh write check, since a
repository listing cannot verify the token's write access. The Projects row shows when automatic
pushing is off.

For Claude Code and Codex jobs, **Output** is a live transcript. Expand a command for its output, or
**Reasoning** for the agent's notes. Diffs show additions in green and removals in red. **Raw**
shows the original log, which may contain credentials that the transcript masks.

## Tasks

On cards, in tables and in the task panel, select the GitHub, GitLab or Gitea mark and number to
open the issue in a new tab. The same link appears on **Issues**, even while the title loads. If
the project no longer connects to the same repository, only the number appears.

The page opens on **All tasks**, a [table grouped by status](tasks.md#table-and-board).
**Add task** writes one task. Its menu offers **From issues** for [open issues](tasks.md#tasks-from-issues),
**Add many** for a list of titles and **New goal** for a group of tasks. Choose a title to read or
change a task, the **Start** play icon to [queue its job](tasks.md#starting-a-task), and **All
jobs** for [its jobs](tasks.md#jobs-of-a-task). The task menu links a job, marks the task done, moves
it or leaves it out. Marking a task done takes effect immediately. If you can steer the task, choose
**Undo** in the message or **Open again** in the task menu. [Drag a row or card, use the arrow keys or tap its
handle](tasks.md#moving-cards). Moving a row to **Done** asks for confirmation. On a phone the other filters fold behind **Filters**. You see only
what you [may do](tasks.md#who-may-do-what).

**New board** makes [a board of your own](tasks.md#boards-of-your-own). Choose **Board** or
**Table** for its layout. Use **Board options** on the selected tab to change the layout,
visible fields or sort order. Use **Board filters** to preview and save which tasks appear. A count on a tab shows how much work needs you.
If you only have read access, **New board** is hidden and **Add task** explains why it is disabled.

**Goals** and **Issues** follow the boards when there are goals or job-linked issues to show.
Each [goal](tasks.md#goals) has a card with its progress, an icon for **Start**, **Pause** or **Resume**,
and its tasks in order when unfolded.

**Issues** groups [issues given to jobs](issues.md#tasks) by status. Use **Add as task** for an
open issue or **Open task** for one that already has a task. A row has the issue's number
and whether it is open, a job and where it stands, the project and the last activity. The job is the
newest one, unless another still goes on or waits for somebody, and a number such as **+2** lists
the others. A row says why the merge queue holds the work up, such as **Merge queue is paused**.
With a merge queue, finished work shows **Landed** or **Not landed**, and **Finished** only for a
read-only job or when [the job that landed was deleted](issues.md#tasks).

On **Issues** the search looks in the issue number, the address and the job titles. The address
keeps the tab, filters and page. Old links with `state=in-progress`, `state=needs-attention`,
`state=finished` or `state=all` open **Issues**. The page ignores `view`, `show` and `column`.
States update by themselves. Titles, and whether an issue is
open, are read from the Git host as you browse, and a slow host fills them in a few at a time.
**Details unavailable** means that the host gave no answer ([reasons](issues.md#tasks)). An issue
the project's Git account cannot read is left out but counted, and a line under the table says how
many there are. **Queue job** opens the Queue form, where **Linked issues** gives the issue to the
job.

## Orchestrator

Each orchestrator's tab shows its state and its part of the board. Admins also get the controls, a
message box and a read-only live console. The console is not served while a private chat of somebody
else is open, or was written in since its conversation began
([security.md](security.md#private-chats)).

### Orchestrator console

The console starts collapsed, and its header shows the orchestrator, model and state. Your choice is
remembered for each account and orchestrator in this browser. The terminal icon opens it full
screen, and Escape returns.

**LIVE** pauses and **PAUSED** resumes. Hiding the tab or closing the console also suspends updates.
Scroll up for older output and choose **Jump to live** to follow the end. The copy icon copies the
selection or the whole capture with scrollback. The console keeps up to 2,000 lines and masks
credentials like the job transcript. While the connection is lost, the badge says **Reconnecting…**
and the last screen stays. If streaming is unavailable, use **Refresh** for a snapshot or **Retry
live**.

**A−** and **A+** change the font and **Fit** measures the viewport again. The latest live viewer
sets the size of the detached tmux window, between 80×24 and 240×80 cells, and an attached tmux
client takes precedence. After the last viewer leaves, it returns to 160×50 by default. Turn off
**Resize to fit the viewer** under Settings → Orchestrator → Console to keep the configured size. To
type from the server, run `vespiary orchestrators attach main` with the orchestrator's name.

For a headless orchestrator the console shows the text of the running turn, or of the last one, and
wraps long lines to the viewport ([headless turns](architecture.md#headless-turns)).

The [snapshot API](api.md) has the complete pane (`view=raw`) and a conversation view (`view=chat`)
without the input box and status hints.

## Requests

**Waiting** lists every open request and **Needs you** those that need a human. **Answered** and
**Closed** hold the rest. A pending request shows its assignee and how long it has waited. The
Requests badge and notifications count only requests that need a human. Approval requests use the
approval card. Owners can choose **Close obsolete requests** in the menu beside **Message the
orchestrator**. What another person wrote to Vespiary in a private chat is not listed, for owners
either ([security.md](security.md#private-chats)).

The orchestrator has one wake to answer, close or hand off each request. When requests stay pending,
**Orchestrator is behind** shows the backlog and owners can use **Nudge**. After 10 minutes without
an answer, Vespiary moves an agent's request to **Needs you** and says why. A person's message stays
with the orchestrator, so it is still delivered once it recovers, and the other owners are notified.
`vespiary doctor` warns until the request is handled.

A reply to a request you wrote yourself is your next message, not an answer to it. It stays under
**Replies** as yours and goes to the orchestrator as a chat message would. For a request from your
dashboard chat, it shows there too. If you close the request with it, it is only saved.

Vespiary labels automatic replies **Answered by Vespiary**. Owners can add
[Standing answers](configuration.md#requests) for recurring job questions in Settings.

## Approvals

Pending approvals come soonest to expire first, with what is asked, who asks and the deadline.
**Details** adds who wrote the request, what approving does, the project, job, node and exact times.
A write back shows how many files it adds, changes, deletes and leaves out, and **View changes**
opens their diffs (see [Projects](#projects)). **Approve** asks first, **Deny** refuses and
[**Dismiss**](security.md#dismiss-a-request) closes without an answer. A request with a kind but no
title from its requester quotes the first line of its summary, marked as the requester's words.

Some pending approvals carry a risk, **Security risk** or **Can break things**, with one sentence
why in its tooltip and in the open request. The sentence is one of Vespiary's own, never text
from a model or the requester. It is chosen by the kind of the request and, for a question of
[the gate](security.md#the-confirmation-gate), by the reasons the question names. A gate question
with a reason Vespiary has no rule for is a security risk. So is one whose reasons differ from what
Vespiary's built-in rules give when the server reads the command itself. An approval without a badge is not known
to be safe: Vespiary shows none for a kind a requester chose. A decision about a landing is a
security risk when the change touches a file that decides how work is checked, which it names, or
when that could not be checked.

Short decision choices are buttons, and **Options** has long or numerous ones. History loads 50
decisions at a time. Its decision filter and search cover the whole history, kind names included,
and stay in the address. Vespiary's own kinds read as words. A kind the requester chose shows
exactly as typed, so that it cannot pass for one of Vespiary's. `#/approvals?ref=<ref>` opens one
approval.

### Standing approvals and bulk approval

In **Settings → Standing approvals**, an owner can authorize review retries after two reviewer
failures or two invalid structured reviews, or one more round at the ordinary round limit, which is
reached only with [automatic extensions](review-autopilot.md#automatic-extensions) off. A rule names
its projects, a maximum number of review attempts per series (failed ones count) and an expiry in
your local time. There is none until an owner creates one. Owners can edit or revoke rules, which
affects future requests only. A series at its ceiling waits for an owner. Approvals history marks
decisions made by a rule, and the audit log records owner, rule and request.

On **Approvals → Pending**, select requests, or **Select all** for the other pages too, choose
**Approve selected** and confirm with your passkey, unless a confirmation [still
counts](security.md#sensitive-actions). Each takes its default option. Decisions without a default
need your own choice. After a bulk decision or **Approve all waiting landings**, follow a request
reference to see its details. Skipped items come first with their reasons. When more than three
items succeed, expand **Successful items** to see them. Bulk review loop dismissals also link
back to the affected jobs, even when the last active loops were dismissed.

## Usage

On a large database, Vespiary answers a long period from
[memory](architecture.md#reports-kept-in-memory). The numbers can then be up to 30 seconds old, or 5
minutes when you first come back, and the page says **As of** with their time.

## Logs

Logs lists what happened across the cluster, newest first: jobs, requests, approvals, orchestrators,
nodes and tunnels, runners, sources, chat, alerts, janitor passes, daemon errors and, for owners,
the audit log. A row has the event, its category, a description, who did it, its severity, the node
and the time. Click it to open what it is about. **Details** shows the event's code, ids and fields.

Filter by category, lowest severity (`info` by default, which leaves out job progress and other
`debug` entries), text, project, node and time. The filters stay in the address, so
`#/logs?category=alerts` opens alert events. New entries come in live, and while you read further
down, a button says how many. `vespiary logs` reads the same list ([cli.md](cli.md#logs)).

Someone limited to some projects sees only events about those projects' jobs and approvals and their
own requests. Only owners see daemon errors and the audit log. What the log keeps, and for how long,
is in [security.md](security.md#the-log).

**System → Audit log** searches actor, action, target or token id across all entries, and filters by
action and inclusive UTC dates. Actions read as in Logs, their details show the code, and search
takes either. **Live** pauses and resumes.

## Nodes

The Nodes page shows every node with its health, capabilities, capacity, jobs, CPU, memory and disk,
and which one leads. Each node has:

- **Info:** who it is and every component's version.
- **Update:** its available updates, as on the Updates page.
- **Housekeeping:** its disk and janitor passes, with a dry run and Clean up.
- **Files:** its shared folders ([cluster.md](cluster.md#file-sharing)): browse, download and drop,
  the approvals they wait on, drops queued while it sleeps and the orchestrator's access. On the
  node's own dashboard, the drops and fetches that wait for you to accept them.
- **Tunnel**, for a satellite: its tunnel's state, round trips, last pong, reconnects, recent
  disconnects with why each happened, traffic, and the calls both ways by op or path
  ([cluster.md](cluster.md#tunnel-status)). Its card shows the state and the last round trip as a
  badge. For full details on the satellite itself, run `vespiary nodes tunnel`.
- **Rules**, for a satellite: whether its jobs follow
  [the primary's rules](cluster.md#rules-from-the-primary).
- **Agent user**, only for a satellite without one: it runs no Git hooks.
- **Drain** and, for every node but the one you are on, **Remove**. A drained node takes no new
  jobs: its card says **Draining** while it still runs some, then **Drained**, until you choose
  **Resume**. Removing a satellite also ends its token ([cluster.md](cluster.md#capacity)). A
  satellite's pages go through its tunnel.

**Response delay** is how long requests waited for the daemon in the last ten seconds, for the
slowest 1%. When it stays high for five minutes, or the daemon stops for half a second or more every
minute, the card and an alert say why: the service has a low CPU priority (a positive `Nice=`, a
`CPUWeight=` below 100, or `CPUSchedulingPolicy=` `idle` or `batch`), the host is short of CPU, or
the daemon's own work takes long. A second alert says when it is over, and a node that keeps getting
slow alerts at most every six hours. `vespiary metrics`, `/metrics` and `GET /api/v1/status` show
the delay too.

**Add node** shows, once, the command that joins one machine. It [stops after 24
hours](cluster.md#satellites) if unused.

## Tunnel

Owners find **Tunnel** below **Nodes** in the sidebar, and in the Nodes header once satellites
joined or errors occurred. The sidebar counts connected satellites and shows a warning when the
tunnel needs attention. The header icon opens **Tunnel** and shows its state by shape and colour.
Its tooltip names the state and gives the connected satellite count when available. If a refresh
fails, the sidebar, tooltip and Tunnel page hide the count until a refresh succeeds.

On the primary, copy the endpoint, choose **Add node** or open **Tunnel settings**. The tiles
summarize the listener and the last hour, above traffic over the last hour and day and recent
connections. **Calls by operation or path** explores the last hour, day or week, as counts over time
or totals by operation, with **View chart data as a table**. Search the table or choose **Show only
errors**. **Export CSV** includes all matching rows in order, with exact bytes and UTC timestamps.
[Tunnel status](cluster.md#tunnel-status) explains the counters.

## Projects

**Import project** searches the repositories of every Git account and the file remotes, or one
account with its chip. Pick a result, its branch or folder and the settings, or type a git URL or a
local folder. Vespiary follows symlinks and refuses folders that overlap its data or config folder.
It warns when folders overlap another project, because someone limited to one project could reach
the other's files. Use your own folder only for jobs you trust: jobs can leave things in its `.git`
that [Git you run there later](security.md#your-own-commands-where-jobs-write) acts on. A git URL,
where jobs work in a clone, is safer.

Projects can be edited, pulled and removed, and a file project's form has its sync options and last
snapshot. An owner can also store [a token for one project](cli.md#a-token-for-one-project) there,
under **Project tokens and GitHub Projects**. The **File remotes** tab adds SFTP, SCP and Samba servers, pins their host keys and tests
them. The **Write-backs** tab shows each write back, what it adds, changes, deletes and leaves out,
and how it ended. **View changes** opens a file tree, each file marked A (added), M (changed), D
(deleted) or R (moved), and the diff of the file you pick. A binary file shows no diff and a long
one is cut short. Files the write leaves out are listed with why.

**Rules** under a project's name states in sentences what lands by itself and what asks a person,
how review rounds go on, what happens to red checks after landing, where job branches are pushed and
whether they get a pull request and, for who operates the project, what waits in its merge queue.
**Change them** opens the project's settings.

## Integrations

**Integrations** (`#/integrations`) opens your last tab, **Installed** at first. Tab counts show how
many items need attention.

**Installed** groups connections, agent CLIs, local models, runner pools, MCP servers and skills.
Search by name, or filter by kind, status, updates or node. Agent programs and models have one card
each, with the nodes that have them. A card shows the kind, the credential or host, the status, what
uses it and an agent account's usage windows. **Add integration** opens **Marketplace**, which keeps
your search. Kinds under **Not connected yet** have **Connect**.

The status is **Connected**, **Error**, **Needs pairing**, **Needs setup**, **Not tested** or
**Disabled** (`ok`, `failing`, `needs_pairing`, `needs_setup`, `untested` and `disabled` in the API
and `integrations ls`). Needs pairing and needs setup are steps left to do, not errors: **Pair**
shows a WhatsApp QR code, and **Set up** opens the integration's page.

A card's icons test it, open its page, sign in again or disconnect it. On an agent card or in the
**Agents** table, the gear opens that account's settings, the wrench the **Provider settings** for
all accounts of the provider, and **Models** sets or clears their shared default model and effort.
Ollama and MLX have no account settings and no page. Turning a runtime off keeps its model and
server settings.

A test runs the group's own check (the provider's account test, the git host, a listing of the
remote's root, the GitHub pool's credential and permissions, a test message to the chat group), and
the card keeps the outcome until what it checked changes. Disconnect is refused while something uses
the integration, and the dialog offers to detach what it can: projects and profiles from a git
account, orchestrators pinned to an account. Remove projects that import from a file remote and
pools that use a git account first. Only owners see runner pools in this list.

For an agent account, choose **Sign in** or **Sign in again** and review the current terms if asked.
A **Connected** account may have passed its check on another machine. CLI sign-in runs on the node
that answers the dashboard. The lead node also signs a CLI login in on a
[satellite](providers.md#signing-in-on-a-satellite), under **Agent CLIs on other nodes** or **Other
nodes**. Otherwise run `vespiary accounts ls` on that node and sign in with its provider and label,
such as `vespiary accounts login codex/default`. [Satellites](cluster.md#satellites) have their own
accounts.

**Marketplace** shows source and publisher on each detail page. Review licenses, permissions and
versions before you install. **Add hub** adds a custom index, and **Manage hubs** has their web
links and [signature settings](skills.md). A skill's **Files** tab shows its files and source. While
a skill waits for approval, the **Install** card has the same browser: read each file before you
approve. **Overview** formats the README, which hides notes such as `[//]: # (note)` that an agent
reads. In both places, and for an MCP server's declaration, a character that does not show, such as
one that reverses the text after it, appears as `�`, as in a [command to
approve](security.md#approvals), and **Copy code** copies it so. Many emoji contain one, so a single
`�` in or after an emoji is usually harmless. The default model list is the bundled [Ollama
Library](https://ollama.com/library) snapshot with each node's [Ollama
API](https://docs.ollama.com/api/tags) inventory. Disabling a default hides its offers and keeps
installations.

Owners can open **Activity** for installations, removals, failures, version changes and returns to
earlier pins, with who did each. It survives audit cleanup and keeps older hub receipts. **Download
requested** starts a model download, whose progress is under Models.

The management pages cover these groups.

- **Agents:** provider accounts, Ollama and MLX, disabled ones included. Add, test, enable and
  remove accounts, see the usage limits left and **Sign in**, which shows the provider's link and
  code. An account's **Weight** sets its [share of automatic runs](providers.md#account-weights).
- **Models:** each node's local models and pulls, and a catalogue of Ollama and MLX models with the
  nodes each size fits. Owners get **Install**, **Remove** and **Use for swarm**
  ([providers.md](providers.md#local-models-ollama-and-mlx)).
- **Git:** accounts, commit profiles, whether the node reaches the commit signer, each repository's
  account and profile, and the checks. **Add account** for GitHub or GitLab offers **Sign in with
  device code** through gh or glab on the node, or **Device code with your own app (client ID)**
  ([CLI](cli.md#git)).
- **File remotes:** SFTP, SCP and Samba servers.
- **Runners:** this node's runner checks and the [runner pools](runners.md) on your nodes. **Add
  pool** (Claude Code, Codex, GitHub Actions) and **Configure** set size, label, MCP access, options
  and the secret or GitHub credential. Start, drain and restart pools, configure, stop and remove
  them, see each slot's live work, and sign in and pair Codex.
- **Chat:** channels with guided setup, the WhatsApp QR code, groups and test messages.

Each account, file remote, runner pool and chat channel has a page, such as
`#/integrations/chat/<id>`, with its card, its own settings and a link to those it shares with its
kind. Settings that apply to every account of a provider, every chat channel or every runner pool
are in Settings, under **Integrations**. The page of each holds:

- **Agent account:** label and weight. Its card has **Disable**, **Enable**, **Replace key**,
  **Models** and **Default model**. For an enabled Claude Code, Codex, Grok or Copilot account with
  a CLI login, once terms are accepted, **Other nodes** lists the nodes that run its provider, each
  with **Sign in** for [a login of its own](providers.md#signing-in-on-a-satellite) or why not, and
  the state of the login where the node reports it.
- **Git account:** label and whether it is the host's default. One added with a token or a GitHub
  App key also takes a new one and, except on a generic host, an API URL. Where Vespiary manages its
  permissions, **Edit permissions** replaces the token.
- **File remote:** host, port, user, root folder and credential, and for Samba the share, domain and
  protection. **Pin** on its card pins the host key.
- **Runner pool:** size and options, under the tabs **Overview** (state, actions, slots), **Logs**
  and **Settings**. **Test** checks a GitHub Actions pool's credential and permissions and says why
  it failed. Other pools have no test. While slots are not installed, the page shows the command.
  **Logs** lists a GitHub pool's last 50 jobs, and names the command for other pools. With `operate`
  for every project you see Overview and Logs. The rest is an owner's.
- **Chat channel:** label, token, issue link base and what it does. **Disable** and **Enable** are
  on its card.

A stored token, key or password only goes to the address it was entered for. Enter it again with a
new API URL, host or port. An SFTP or SCP remote on a new server also needs its host key pinned
again. **Disconnect** removes an agent account, Git account or file remote, and **Remove** a chat
channel or a stopped pool. **Disconnect** on a chat channel only ends its connection.

Old links keep working: `#/accounts` opens Integrations → Agents, `#/git` Integrations → Git
(keeping `?tab=`), `#/runners` and `#/integrations/ci` Integrations → Runners, and `#/messaging`
People (`#/people`), whose old Channels tab opens Integrations → Chat. Security is now System
(`#/system`), and `#/security` links still open it. Its old Passkeys and Invites tabs open People,
and `#/security?tab=signer` opens `#/integrations/git?tab=signing`.

The icons are brand marks from [Simple Icons](https://simpleicons.org), whose data names no license
for them but the project's own CC0. The marks remain trademarks of their owners. A kind without such
a mark gets one of the dashboard's own icons.

## Backups

Owners find the database backups under **System → Backups** (`#/system?tab=backups`), newest first,
with time, origin, size and version. Nothing makes one on a schedule, and nothing deletes old ones.

- **Back up now** makes one and keeps it on the server.
- **Key** shows the backup key, to save away from the backups, or makes a new one. Until somebody
  read it, the page asks you to save it.
- **Download** saves a backup on your device, still encrypted.
- **Upload** takes such a file, checks all of it, keeps it and offers its restore. A backup made
  with another key needs that key.
- **Restore** puts a listed backup in place of the database. Vespiary restarts and you sign in
  again. It is refused while a job runs or another node uses the database, so drain first ([what a
  restore does](deployment/bare-metal.md#from-the-api)). The page then says how it ended and, under
  **What to check**, what needs you.
- On an empty installation, restoring a backup that you uploaded in this sign-in asks whether to
  keep its passwords and tokens. It lists each with every address it can be sent to, and names the
  backup's other people. Nothing is kept unless you tick **Keep these credentials**, and what is
  kept stays off ([keeping the
  credentials](deployment/bare-metal.md#keeping-the-credentials-on-an-empty-installation)).

Downloading, the key, uploading and restoring ask for your passkey.
[Backups](deployment/bare-metal.md#backups) says what a backup holds and what to keep beside it.

## Formatted text

The board, requests and replies, approval summaries and job results show their Markdown formatted:
paragraphs, headings, bold, italic, strikethrough, code, lists, links, quotes, rules and tables.
Agents write this text after reading untrusted input, so it never becomes HTML. Raw HTML shows as
text, links work only for `http`, `https`, `mailto` and the dashboard's own `#/` pages and open in a
new tab, hovering a link shows where it goes, and images become links, so nothing loads by itself.
Logs, the pane and job prompts stay plain text.

The same session opens the [API reference](api.md#the-reference) at `/api/docs`: every route of
the REST API with its parameters, body and the roles that may call it.

## Screenshots

The pictures use fictional demo data and follow your light or dark theme.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
        <img src="assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator, running jobs, review loops, node capacity and live activity">
      </picture>
      <p align="center">Overview</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/orchestrator-dark.png">
        <img src="assets/screenshots/orchestrator-light.png" alt="The Orchestrators page: a tab for each orchestrator, with main's state, usage limits and provider settings">
      </picture>
      <p align="center">Orchestrators</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/orchestrator-board-dark.png">
        <img src="assets/screenshots/orchestrator-board-light.png" alt="The main orchestrator's part of the Markdown board above its read-only console">
      </picture>
      <p align="center">Board and console</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/queue-dark.png">
        <img src="assets/screenshots/queue-light.png" alt="The Queue page's Active tab: running jobs, queued jobs in order with their priority and actions, and a parked job">
      </picture>
      <p align="center">Queue</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/queue-history-dark.png">
        <img src="assets/screenshots/queue-history-light.png" alt="The Queue page's History tab: finished jobs with Retry, Rerun and Delete">
      </picture>
      <p align="center">Queue history</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/job-dark.png">
        <img src="assets/screenshots/job-light.png" alt="A running job: its CPU and memory use and the agent's live transcript, with one command expanded">
      </picture>
      <p align="center">Job</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/requests-dark.png">
        <img src="assets/screenshots/requests-light.png" alt="The Requests page: open requests from people in chat, and one conversation with the orchestrator's reply">
      </picture>
      <p align="center">Requests</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/approvals-dark.png">
        <img src="assets/screenshots/approvals-light.png" alt="The Approvals page: a deployment and a migration waiting for a decision, each with Approve and Deny">
      </picture>
      <p align="center">Approvals</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/usage-dark.png">
        <img src="assets/screenshots/usage-light.png" alt="The Usage page: token and cost totals for the last seven days and each account's usage limits">
      </picture>
      <p align="center">Usage</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/nodes-dark.png">
        <img src="assets/screenshots/nodes-light.png" alt="The Nodes page: the leader, a GPU node and another satellite with their health, running jobs and capabilities">
      </picture>
      <p align="center">Nodes</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/runners-dark.png">
        <img src="assets/screenshots/runners-light.png" alt="Integrations, Runners section: a claude.ai runner pool with busy and idle slots, and a GitHub Actions pool">
      </picture>
      <p align="center">Runners</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/updates-dark.png">
        <img src="assets/screenshots/updates-light.png" alt="The Updates page: the updates available on each node, and the system packages apt can upgrade, with Apply">
      </picture>
      <p align="center">Updates</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/projects-import-dark.png">
        <img src="assets/screenshots/projects-import-light.png" alt="The Import project dialog: one search over the repositories of every Git account and the file remotes">
      </picture>
      <p align="center">Import project</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-dark.png">
        <img src="assets/screenshots/integrations-light.png" alt="The Integrations page showing installed agent and git accounts">
      </picture>
      <p align="center">Integrations</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-add-dark.png">
        <img src="assets/screenshots/integrations-add-light.png" alt="The Marketplace tab of Integrations: agents, Git hosts, file remotes, runners and chat platforms to connect">
      </picture>
      <p align="center">Add an integration</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-chat-dark.png">
        <img src="assets/screenshots/integrations-chat-light.png" alt="Integrations, Chat tab: Telegram, Slack and WhatsApp channels, and a disabled Discord server">
      </picture>
      <p align="center">Chat channels</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/people-dark.png">
        <img src="assets/screenshots/people-light.png" alt="The People page: each person with their roles, permissions, chat identities, passkeys and invites">
      </picture>
      <p align="center">People</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/merge-queue-dark.png">
        <img src="assets/screenshots/merge-queue-light.png" alt="The Merge queue tab showing the status of work waiting to land">
      </picture>
      <p align="center">Merge queue</p>
    </td>
  </tr>
</table>

## First sign-in

Once the daemon runs, `vespiary setup-code` prints a setup code, valid 30 minutes. The daemon also
logs one when it starts, and `vespiary init` prints one when it starts the daemon. Open the
dashboard and enter it. The first passkey is the owner's, so the wizard asks who you are: the owner
`vespiary init` added, or your name, which adds you as owner. Name the passkey and confirm with your
device. Link your chat account afterwards, with a link code from your profile.

The wizard then walks through agents, accounts, the first project, a chat channel and people, and
ends with what is still open. Every step after the passkey can be skipped. A step counts as done
only once what it makes exists. Owners can resume at `#/setup` on any device.

**Finish setup**, or **Skip setup**, closes the wizard for all owners. Upgraded
installations start with it closed. **Run setup again** under **Settings → Instance → Advanced**
reopens it and keeps settings and passkeys.

Later, change agent defaults under **Settings**, manage nodes on **Nodes**, connect accounts and
chat under **Integrations**, add repositories on **Projects** and invite people on **People**.

## People and passkeys

People shows nine cards per page. Search by name or alias across all pages.
Open **⋯** for the full description, roles and available account actions.
Select a name to open the full profile. **All people** returns to the same search and page.

Owners can open **Manage groups** for [permission groups](messaging.md#groups). **New group** starts
with read access or copies a built-in group, after you review the permissions that carry over.
Changes apply to all members at once. Remove everyone from a group before you delete it.

Every passkey belongs to a person, and the People page shows each person's passkeys, when each was
last used, and their open invites. The person's roles decide what a passkey may do
([what each person sees](#what-each-person-sees)): only an owner's can do everything.

Whoever has `manage` for every project opens this page too, to add and remove people and give
[roles](messaging.md#choosing-roles). Passkeys, invites, chat identities and names are an owner's.

**Chat accounts** cannot be typed in: [each person links their own](messaging.md#people-and-identities).
**Link** or **Link code** in your profile makes a code to send to the bot from that account. An
owner also sees it in the profile of somebody who has no passkey, and can remove any linked account.

- **More devices of yours:** Add a passkey here, in your profile, registers one on this device.
- **Someone else, or your other device:** Invite a person picks someone listed, or adds someone new
  with a name and roles, and makes a link that adds one passkey for them, once, within 1 hour to 7
  days. It is shown once. `vespiary people invite <name>` does the same, `--role` adds them first.
- **Edit** renames a passkey or moves it to another person, whose roles then decide what it may do;
  the trash button removes it, ends its sessions and withdraws the invite links its person made for
  themselves. Removing a person removes their passkeys, open invites and the
  [Git accounts they connected](security.md#peoples-own-git-accounts) too, and ends their
  [API tokens](security.md#tokens).
- **A passkey you give somebody else,** by a link or by moving one, removes the
  [Git accounts they connected](security.md#peoples-own-git-accounts). Their page lists those accounts,
  with a button to remove one.

**Git accounts** are linked by their person too: **Profile** lists the hosts under _Your accounts on
Git hosts_, and a sign-in there shows that the account is theirs
([linked Git accounts](security.md#linked-git-accounts)). What that account writes in an issue then
counts as theirs ([issue text](security.md#issue-text-from-outside-vespiary)). An owner sees them on
each person's profile and can remove one.

Each chat identity shows with its platform's mark.

There is always an owner: nothing removes the last one or takes the role away. The dashboard also
never removes the last passkey, or the person who holds every passkey left, and never leaves no
owner with a passkey, since nobody could sign in or manage the dashboard. `vespiary auth revoke`,
`vespiary auth move` and `vespiary people` on the server can, as can an owner in chat or an admin
MCP client. `vespiary people invite` lets you back in.

### Tokens for your programs

**Profile → API tokens** makes a token that lets a program act as you: a phone, a home automation, the
CLI on another machine. Turn on only what the program needs: the [switches](security.md#switches) are
a Read and a Write for each kind of thing, and a new token starts with the reads anybody holds. It
ends after 90 days unless you choose otherwise, and a notification tells you a week before. The token
is shown once. The pencil beside one of your tokens changes its switches later; it keeps its value,
and adding anything asks for your passkey. [What a token can and can't do](security.md#tokens) lists
the rest. Owners see everybody's under **System → API tokens** and can revoke any.

### When it asks for your passkey

Some actions ask for your passkey although you are signed in, such as adding a person, making a
token or changing a command that runs on the server. The dialog says what is about to happen.
Nothing changes until you confirm.

One confirmation covers every such action for ten minutes, in this browser only, also for requests
that arrive later. An owner can set 1 to 60 minutes under **Settings → Dashboard → Ask for the
passkey again after (min)**, which takes a passkey used in the last ten minutes. Signing in counts
as one, and using the dashboard does not extend it. Taking away rights, tokens, sessions or
connections never asks. Landing work and approving a selection are covered too
([merge queue](merge-queue.md#authorize-landing)). The full list is in
[Sensitive actions](security.md#sensitive-actions).

## Reaching it

Passkeys work only on HTTPS origins and on `localhost`, and the browser binds each passkey to a
domain (`dashboard.rpId`). An IP address does not work. Pick one way and stay with it, because a
passkey made on one domain does not work on another.

**On the same machine:** `http://localhost:7700`. If jobs on that machine read untrusted text, read
[the API port](security.md#the-api-port) first.

**From another machine, without exposing anything:** an SSH tunnel, then `http://localhost:7700`.

```sh
ssh -N -L 7700:127.0.0.1:7700 you@server
```

Keep the local port the same as Vespiary's own. While `dashboard.origins` is empty, passkeys work on
that port only. For another one, such as `-L 8000:127.0.0.1:7700`, first list it on the server. Once
the list has an entry, only the listed addresses work, so name every address you use:
`vespiary config add dashboard.origins http://localhost:7700 http://localhost:8000`.

`kubectl port-forward` and `coder port-forward` work the same way. Docker's port mapping does not
count as loopback for Vespiary, so the Compose files set `dashboard.origins` for you
([deployment/docker.md](deployment/docker.md)).

**A permanent address:** a reverse proxy with TLS in front of `127.0.0.1:7700`. Tell Vespiary its
address and that it is behind a proxy:

```sh
vespiary config set instance.publicUrl https://vespiary.example.com
vespiary config add dashboard.origins https://vespiary.example.com
```

Then set `listen.trustProxy` in `config.yaml` (or `VESPIARY_TRUST_PROXY`) to the proxy's address,
`127.0.0.1` here, and restart the daemon. The proxy has to send `X-Forwarded-Proto: https`, which
also gives the session cookie its `__Host-` name. Caddy and `tailscale serve` do so by themselves;
nginx needs `proxy_set_header X-Forwarded-Proto $scheme;`. It has to pass the `x-vespiary-key`
header both ways, which proxies do unless told otherwise.

With [Caddy](https://caddyserver.com):

```caddyfile
vespiary.example.com {
	reverse_proxy 127.0.0.1:7700
}
```

Each open tab gets its live updates over one WebSocket at `/api/v1/live`, so the proxy has to pass
WebSocket upgrades. Caddy, Traefik and `tailscale serve` do that as they are. With nginx, add
`proxy_http_version 1.1` and the `Upgrade` and `Connection` headers to the location. If a page
cannot open its first socket within five seconds, it uses server-sent events until you load it
again, and the proxy must not buffer those: Vespiary sends `X-Accel-Buffering: no`, which nginx
honours, and Caddy streams them as is. Everything still updates then, but each tab holds a
connection for its events and one for each open log or console. A browser opens only six to a host
over HTTP/1.1, so with about six tabs open the dashboard stops loading. A page that already had a
socket keeps trying to open another: if the proxy stops passing upgrades, load the open pages again.

Pick a proxy that speaks HTTP/2, as Caddy and `tailscale serve` do. The dashboard is some 470 small
files, which the browser fetches at once over HTTP/2 but six at a time over HTTP/1.1. It keeps them
until the next update, so only the first visit after one loads them.

On a private network, `tailscale serve --bg 7700` gives an HTTPS name with no open port. It is a
reverse proxy too: set `instance.publicUrl`, `dashboard.origins` and `listen.trustProxy` for that
name as above.

`dashboard.rpId` defaults to the host of the request. Set it to a parent domain
(`example.com`) only if you want passkeys to work across its subdomains.

`vespiary doctor` checks the public URL, the origins, the RP ID and whether `listen.trustProxy`
names a proxy for an HTTPS address, and says what is wrong. It does not check the proxy's headers.
