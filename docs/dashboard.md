# Dashboard

The dashboard is served by the daemon at `/`, on the same port as the API. Sign-in is by passkey
only. It updates live, works on a phone, and follows the system's light or dark theme unless you
pick one. Use the terminal button in a page, card or dialog header to open
**CLI commands** and copy a command ([cli.md](cli.md#the-dashboard-in-commands)). A status badge with a dotted underline has more to
say: hover over it or tap it. The keyboard reaches those that report a problem.

People, Profile, Security, Memory, standing approvals, capacity settings and waiting files
refresh when someone makes a change in another tab or from the CLI. You can keep typing in
an open form, and capacity settings ask which value to keep if the same one changed elsewhere.
These views also check once a minute while visible for changes such as an expired token. Recent
gate decisions come from a file and refresh on that minute check.
The dashboard checks overall status every 30 seconds.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
  <img src="assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator, running jobs, a review loop, node capacity and live activity">
</picture>

## Notifications

Open the bell next to chat or press **Alt+N**. **Needs attention** shows pending decisions
and urgent notices first. The bell counts unread notices in that section and displays a dot
for unread **Activity**. Opening an item's link marks it read and takes you to the page
where you can act. Pending approval and request notices clear when someone handles them,
and a failed job's when its work goes on: its review loop continues or is approved, or a
rerun, retry or fix of the job runs or succeeds.
A message you sent never appears here or in the Requests badge as something for you to do.

Activity holds the news: finished jobs, progress reports, available updates. Each is a line
whose title is the link, grouped under **Today**, **Yesterday** and **Earlier**.
Expand a group to see its updates. Search the feed or filter by kind and severity.
Use **Mark all read**, or use an item's menu to mark it read or dismiss it.
Activity is marked read after 24 hours. People see notices within their current
[permissions](messaging.md#permissions).

Notifications and chat share a panel beside the sidebar. Opening either closes the other.
Escape closes the panel. On phones the panel fills the screen.

Open the gear in the panel header or select your name in the sidebar and choose
**Notifications** (`#/profile/notifications`). Extra private digests start off. Choose
a connected channel and use **Send test** to check it. **Only critical** limits one
category to critical alerts.

The leader checks every minute. Quiet hours are off by default. Choose local start and end
times, including across midnight. The schedule is stored in UTC, so the displayed times can
change with daylight saving time. You can let critical alerts through during quiet hours.

### Browser notifications

Under **This browser**, choose **Turn on notifications**, allow notifications and confirm
with a passkey if asked. Vespiary sends a test. Repeat on each browser you want to use.
On iPhone or iPad with version 16.4 or later, first choose **Add to Home Screen**, open
the app from there and sign in again. If permission is blocked, allow notifications in
the browser’s site settings and reload.

These notifications work with the dashboard closed. They follow your current access,
categories and quiet hours. Until you change **Categories**, only approvals and requests
arrive. Anyone who can see your lock screen can read the kind of news. Tap to open the
dashboard or, for an approval, the Approvals page. Sign in if asked. The bell has the
details. Use **Allow** or **Deny** on the Approvals page.

Use **Send test** to check a device or **Remove** to stop delivery to it. Signing out
stops notifications here. An expired sign-in leaves them on. On a shared device you can
use **Stop notifications on this browser** on the sign-in page without signing in.
If the page says that delivery failed or stopped, turn it on again.

## Pages

| Page         | What it is for                                                                                                                    |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Overview     | Job, request and approval counts, a live timeline, and what is left to set up                                                     |
| Memory       | Notes that jobs receive, and suggestions to accept or discard ([memories.md](memories.md))                                        |
| Follow-ups   | Defects that reviews and agents left open, and what to do with them ([guide](review-convergence.md#follow-ups))                   |
| Queue        | Active jobs and a paged history, with every queue action ([below](#queue-and-jobs))                                               |
| Job          | One job's log, result, timeline, cost and resources ([below](#queue-and-jobs))                                                    |
| Tasks        | The issues that jobs work on, by how far the work got ([below](#tasks))                                                           |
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

The chat button, at the foot of the sidebar or in the top bar on a phone, opens a panel beside the
page where you talk to the orchestrator: Ctrl+Shift+. (⌘⇧. on a Mac) opens and closes it, and Escape
closes it. Its badge counts unread answers across your conversations.

**New chat** starts a conversation, named after its first message, and the list beside it switches
between them. You can keep 100. **Clear** removes the messages and keeps the name. **Rename** and
**Delete** are in the menu. Clear and Delete ask you to confirm. Requests, their text and files,
jobs and inbox notifications stay in place, and the orchestrator still knows what you asked. An
answer to a message you cleared no longer shows in chat. The owner's `/clear` command is something
else: it acts on the queue.

Answers are formatted text and a leading `/` lists the commands you may run. Owners, approvers and
people whose group may approve can attach files with Attach, drag and drop, or paste, including
screenshots.
Pasting more than 1,000 UTF-16 code units (an emoji such as 😀 counts as two) or 20 lines creates a
removable `.txt` attachment. Preview it and choose **Edit in message** to insert the text at the cursor.
Drag the panel's edge, or focus it and use the arrow keys, to resize it. The page reflows
beside chat when the sidebar and chat leave at least 400 px for the page. Job Overview stacks
its details and relations when the page gets narrow. When space runs out, chat opens over the
page, and on phones it opens full screen. On a touch screen, Enter starts a new line and the
send button sends. Closing the panel keeps what you typed and attached.

It is one more chat channel, **Dashboard chat** under Integrations → Chat
([messaging.md](messaging.md#the-dashboards-own-chat)). It shows for people who may `ask` or
`request`, while the chat is on, and only on the cluster leader's dashboard.

### Arguments and environment variables

In provider settings and local MCP server declarations, enter one argument per row and press
**Enter** to add it. For example, put `--profile` in one row and `Demo project` in the next.
Spaces stay in the same argument. Quotes in a row become part of the argument. For checks and
hooks, **Edit arguments** opens the same rows below the command line.

Enter a variable name, press **Enter** to move to its value, then press **Enter** again to add
the variable. **Shift+Enter** inserts a newline in a value. To add several variables, paste
lines such as `MODE=dev` and `LANG=en_US.UTF-8` into the empty name field. Correct any highlighted
names before saving. Keep provider credentials in accounts. MCP servers use uppercase variable
names and `secret:<id>` references.

## What each person sees

What the dashboard lets you do follows your [roles](messaging.md#groups), as in chat
([security.md](security.md#the-dashboard)), in the projects you have each for. A global owner sees
and does everything. Everyone else sees Overview, Memory, Follow-ups, Queue and its jobs, Tasks,
Orchestrators (state and board), Requests, Approvals, Logs (without daemon errors), Usage, Nodes
and Projects, and gets the controls of their permissions:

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

A control you may not use is disabled with a tooltip that says why, or is not shown, and a setting
only an owner changes shows greyed. The sidebar leaves out the pages you can't open: Tunnel,
Updates, System's sessions and backups and the setup wizard are an owner's, Integrations shows runner pools to
who has `operate` for every project, and People and Settings need `manage` for every project. A
pool's page shows them its Overview and Logs. Its Settings, its test, its Codex sign-in and pairing,
and adding or removing a pool are an owner's.
`GET /api/v1/auth/state` returns what the signed-in person may do as `user.rights`.

When their permissions limit them to some projects, the dashboard shows them those only, as chat
does: the Queue and its history, job pages, Tasks, Approvals, Logs, Usage, Projects and the Overview's
counters and live activity leave every other project out, and its jobs and approvals open as not found.
Requests shows their own requests only, since the orchestrator's answers may mention any project.
The Orchestrator page, with its board, covers every project, so the sidebar leaves it out for them
and a link to it shows that they have no access, and they can't connect an MCP client. Someone
whose permissions name no project reads every project's jobs, approvals and requests. The Queue job
dialog offers only the projects they may queue in. Members can view their own passkeys, sessions and
API tokens in Profile. Owners manage passkeys and sessions and send new-device invites
([security](security.md#the-dashboard)).

## Status label typography

Use sentence case for badges, chips, status labels, and status table cells. Keep acronyms
such as API and CI uppercase. The dashboard reserves uppercase styling for its small section
eyebrows, using the `.eyebrow` and `.setup-eyebrow` styles.

## Lists

Use numbered pages for records you compare or return to, including Queue history, tasks, the merge
queue, open and closed requests, tokens, people, accounts, runner pools, a runner pool's job
history, passkeys, sessions and model catalogue results. Choose 10, 25, 50 or 100 rows per page. The
address remembers the page and size, so links and Back work. Alerts, notifications, review loops and live activity use the
same table layout as the queue. Open a grouped alert to see its occurrences and details.

### Select items

Choose **Select** above a list to show checkboxes. Shift-click another checkbox to extend a
range on the current page. Use the header checkbox or **Select page** for the page and
**Select all matching** for the filtered result across pages. On a narrow screen, look under
**Actions** after selecting a row. The count on a command shows how many items it can act on.

Choose the main button for the first available command or open **Actions** for all commands.
Use the arrow keys to move through the menu and Escape to close it. Escape again or the ×
beside the count leaves selection mode. Completing a command also clears the selection.
Confirmation dialogs list the affected items and their count. A scope choice appears
when the eligible selection and the eligible filter results differ. Use the arrow keys
to switch scopes, or Tab to a long list and scroll it with the keyboard. For large job
history deletions and queue clears, the server shows up to 100 jobs from the confirmed set.
When a list runs individual requests in order, a failure stops the batch. Check the error
and the number completed before retrying. Completed changes remain in effect.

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

Available commands depend on permissions and current item state. Selection keeps the existing
passkey prompts, deletion checks and confirmations for live work. Returning mappings to
defaults also asks first. Review Memory suggestions, accept terms, change credentials and edit
configuration individually.

The **Mark all read** shortcut applies to the whole inbox. To limit a change to the current
filters, use **Select** instead. Queue-wide commands also keep their own scope.

Read-only activity, logs, audit records, transcripts and decision history have no selection
commands. Open details, copy a value, move an entry in an ordered queue or follow a link
one row at a time. People, tokens, sessions and passkeys keep individual access changes and
revocations. Pushes, merge approvals and reconciliation still require checking the specific
job or revision. Ending a live slot's work directly stays on that slot.

### Loading and navigation

Chronological streams load ahead as you scroll, with skeleton rows while you wait. This includes
logs, audit, job events and transcripts, approval history and request replies.
Tab reaches the loading control. Scroll up for earlier chat messages and job output.
Short lists such as active jobs, nodes, projects, integration cards and settings sections show
everything together. Overview shows as many recent events as fit in the card, newest first. Choose
**View all activity** to open Logs.

On a phone the filters above a list fold behind **Filters**, whose number says how many apply, and
the actions of a table row move into its menu. The buttons that show CLI commands are left out.

A bulk change that can be undone says so in a message with **Undo** for 20 seconds, or longer while
you point at it. Alt+Z moves the focus there.

## Alerts

Open **Alerts** under **Observe** in the main navigation.

An alert closes by itself once it is no longer true. A node that comes back closes the alert that
it stopped responding, a push closes the one about an unsaved branch, and an answer closes the one
about a blocked job. The same goes for reviews that move on or whose work landed, reviewed work the
merge queue took, merges that work after a retry, limits that reset and anything whose job, node,
project or runner pool is gone. The alert that the orchestrator does not start closes once a session
lasts a minute, or someone starts or stops it. The daemon checks after each event that can end an
alert, and every minute. **History** says why each one is over.

For a stuck review loop, saving the failed push closes its publication alert. A later manual
review that returns a valid verdict for the same work and commit closes the reviewer infrastructure
alert. These recoveries leave the original loop in the job history.

Repeats of an alert share one row with a count. Expand the title to see each time, review rounds or
branches ready to land. Select a short commit hash’s copy button to copy the full hash. **Wake**
opens the orchestrator nudge dialog.

Overview and **Needs action** show only what waits for you: open alerts that are not old and that
you are allowed to act on. A usage limit is not among them, since it resets by itself, and neither
is a step the review loop retries on its own. The number beside each counts them. **All** adds
the rest of the open alerts and recent news, and **Info** only the news and what ends by itself.

An alert is marked **Stale** when nothing new came in for a day, or for 30 minutes when it warns of
a single event in a job. Stale alerts move to the end of **All**. After a week they expire.

Owners can select individual rows or use **Select all matching** with the current filter and
search, then choose **Actions → Dismiss for everyone** and confirm. That closes the selected alerts and their
earlier repeats. The next repeat shows up as a new alert.

Search looks in title, subject, detail and the reason in History. Scroll down in **History** to
load older alerts. Logs retains the individual events.

## Queue and jobs

The Active tab counts every job it lists, and owners see how many merges wait on the Merge
queue tab. The sidebar's Queue link shows both, and turns the merge badge amber when a merge needs
a decision or its queue is paused, and red when one failed. On a phone the menu button carries a
dot in the same colors.

The Active tab lists running, queued and parked jobs. History lists finished jobs.
Both tabs search titles, prompts, job ids and branches. The address keeps the filters and search.
Clear the search before clearing the queue, since that action affects all waiting jobs in scope.

Hover, focus or tap a **Running** badge to see when the job started and how long it has been
running. The dot stays still when your system asks for reduced motion.

Hover or focus a job's model name to read its reasoning effort when one is set. On a touch
screen, tap a read-only model name to open its tooltip.

In the merge queue, use the copy icon to copy the full commit hash. Long status reasons fit on
one line. Hover, focus or tap the summary to read and select the full text. Use **Approve Land**
when a row is waiting for your approval.

When waiting jobs cannot start, a notice on Overview and Queue says why. For a job that waits for
one node it names both, with the step that helps: **Run on another node** when one could take it
(`vespiary queue node <id> any`), or the commands that sign the agent in there. A job whose work
is saved only on its node cannot leave it.

You can queue a job, move one up, down, to the top or bottom (passing a job of another
priority takes its priority), set its priority with **Priority** (a job above or below 0 has a
**High** or **Low** flag), and cancel, park, resume, retry or rerun it, clear the queue and delete
history.

A job's page has its live log, stderr, the setup command's log and the result, its timeline, tokens and cost, CPU and memory,
the job it reviews or reruns, the approvals it waits for and why its branch was not pushed, with
Rerun and Delete. A job that succeeded without a push has a **Not pushed** badge beside its state, in
the queue and on its page. The page names the node that has the work, the reason and the next step
for that cause. When the project keeps branches local, the message beside the branch links to
its settings. If the target [moved while the job ran](review-convergence.md#completion-checks-and-moving-bases),
the page names the commit the work was checked on, the newer target and any files in conflict. An owner can choose **Push branch** to publish that job's commit once. This works
for earlier jobs too, provided the node still has the commit.

**Changes** on that page lists the commits a finished job made and the files it changed, with the
diff of each in the viewer that [Projects](#projects) describes. A note above them says when changes
from earlier rounds or from another branch are listed too. Stored secret values and known token
formats are masked. The tab is there when the node that serves the dashboard ran the job. **Details**
shows the last commit of every job that succeeded with commits, except the merge queue's own, with a
link to the Git host once it is pushed.

**Changes** is read from the project's clone on the node, which jobs can write. The Git host shows
what was pushed.

When importing a repository, **Automatic** enables pushing only after a fresh write check.
A repository listing alone cannot verify the token’s write access. The Projects row shows when
automatic pushing is off.

For Claude Code and Codex jobs, **Output** shows a live transcript. Expand a command to see its
output or **Reasoning** to read the agent's notes. Expanded shell commands have syntax highlighting.
Unified diffs in command output, plain agent output and job reports show additions in green and
removals in red. Code blocks over 12,000 characters are shown without highlighting. **Raw** shows
the original log, which may contain credentials that the transcript masks.

## Tasks

The page opens on **Planned**: the [tasks somebody wrote down](tasks.md). **Add task** writes a new
one and **From issues** [adds open issues](tasks.md#tasks-from-issues). Choose a title to read or
change the task, **Start** to read it and [queue its job](tasks.md#starting-a-task), **All jobs** to
see [its jobs](tasks.md#jobs-of-a-task), and the menu to link a job, mark it done, move it or leave
it out. You see only what you [may do](tasks.md#who-may-do-what). A row that says **Needs you** also
says why.

Switch between **Table** and **Board**, which the browser remembers for you. Filter by project,
search titles and texts, and sort. Done and left-out tasks are
[folded away](tasks.md#table-and-board). A job's page names its task.

The other tabs show the [issues that at least one job was given](issues.md#tasks). **In progress**,
**Needs attention**, **Finished** and **All** each have their count. Each row shows the issue with its number and whether it is open or closed, a job and where it stands, the
project and the last activity. The job is the newest one, unless another one still goes on or waits
for somebody. The number beside it, such as **+2**, lists the other jobs. When the merge queue holds
the work up, the row says why, such as **Landing failed** or **Merge queue is paused**. In a project
with a merge queue, finished work shows **Landed** or **Not landed**. It only says **Finished** if the
job was read-only, or if [the job that landed was deleted](issues.md#tasks).

Filter by project, or search. On the other tabs the search looks in the issue number, the address and
the titles of the jobs. The address keeps the tab, the view, the filters and the page.

The states update by themselves. Titles, and whether an issue is open, are read from the Git host
when you open the page, change the tab, a filter or the page number, and for an issue that comes up
later. A slow host fills them in a few at a time. **Details unavailable** means that the host gave no
answer ([reasons](issues.md#tasks)). An issue the project's Git account cannot read is left out: the
tab still counts it, and a line under the table says how many there are.

On the tabs of issues, **Queue job** opens the form on the Queue page. Find the issue under **Linked
issues** to give it to the job.

## Orchestrator

Each orchestrator's tab shows its state and its part of the board. Admins also see the controls
and a read-only live console. Use the separate orchestrator controls to send a message. The console
is not served while a private chat of somebody else is open, or was written in since its conversation
began ([security.md](security.md#private-chats)).

### Orchestrator console

The console starts collapsed. Its header shows the orchestrator, model and current state.
The chevron remembers your choice in this browser for each account and orchestrator.
The terminal icon opens full screen directly. Press Escape to return.

Click **LIVE** to pause and **PAUSED** to resume. Hiding the tab or closing the console also
suspends updates. Scroll up to read older output and choose **Jump to live** to follow the end.
The copy icon copies the selection or the whole capture, including scrollback. The console keeps
up to 2,000 lines and masks credentials like the job transcript. When the connection is lost, as
while Vespiary restarts, the badge says **Reconnecting…** and the last screen stays until it is
back. If streaming is unavailable, use **Refresh** for a snapshot or **Retry live** to reconnect.

Use **A−** and **A+** to change the font. **Fit** measures the viewport again. The latest live
viewer sets the detached tmux window size, between 80×24 and 240×80 cells. Scroll horizontally
if the minimum width exceeds the viewport. An attached tmux client takes precedence.
After the last viewer leaves, the detached window returns to 160×50 by default.
In Settings → Orchestrator → Console, turn off **Resize to fit the viewer** to keep the
configured default size. To type from the server, run `vespiary orchestrators attach main`,
substituting the orchestrator name for `main`.

For a headless orchestrator the console shows the text of the running turn, or of the last one, and
wraps long lines to the viewport ([headless turns](architecture.md#headless-turns)).

The [snapshot API](api.md) still supports both the complete pane (`view=raw`) and a conversation
view (`view=chat`) that hides the input box and status hints.

## Requests

**Waiting** lists every open request and **Needs you** those that need a human, each with a
count. **Answered** and **Closed** hold the rest. Each pending request shows its assignee and how
long it has been waiting. The Requests badge and request notifications count only requests that
need a human. Approval requests still use the approval card. A phone shows the list or the open
request, with **Back to requests** above it. Owners can choose **Close obsolete requests** in the
menu beside **Message the orchestrator**. What another person wrote to Vespiary in a private chat
is not listed, for owners either ([security.md](security.md#private-chats)).

The orchestrator has one wake to answer, close or hand off each request. When a wake leaves
requests pending, **Orchestrator is behind** shows the backlog and owners can use **Nudge**.
After 10 minutes without an answer, Vespiary moves an agent's request to **Needs you** with an
explanation. A message from a person stays with the orchestrator, so it is still delivered once the
orchestrator recovers, and the other owners are notified. The warning in `vespiary doctor` stays
until the request is handled.

A reply to a request you wrote yourself, in chat or on the dashboard, is your next message and
not an answer to it. It stays under
**Replies** as yours, goes to the orchestrator as a chat message would, and is never sent back to
you. When the request came from your dashboard chat, the reply shows there as your own message. If
you close the request with it, it is only saved.

Vespiary labels automatic replies **Answered by Vespiary**. Owners can add
[Standing answers](configuration.md#requests) for recurring job questions in Settings.

## Approvals

Pending approvals come soonest to expire first, each with what is asked, who asks and the
deadline. **Details** adds who wrote the request, what approving does, the project, job and node,
and the exact times to copy. A write back shows how many files it
adds, changes, deletes and leaves out, and **View changes** opens its files and their diffs (see
[Projects](#projects)). Approve (it asks first) and Deny answer one, and
[Dismiss](security.md#dismiss-a-request) closes it without an answer. Opening one request
closes the one before, and only the open one shows its main answer in colour. A request that its
requester gave a kind but no title quotes the first line of its summary, marked as the requester's
words.

Some pending approvals carry a risk, **Security risk** or **Can break things**, with one sentence
why in its tooltip and in the open request. The sentence is one of Vespiary's own, never text
from a model or the requester. It is chosen by the kind of the request and, for a question of
[the gate](security.md#the-confirmation-gate), by the reasons the question names. A gate question
with a reason Vespiary has no rule for is a security risk. So is one whose reasons differ from what
Vespiary's built-in rules give when the server reads the command itself. An approval without a badge is not known
to be safe: Vespiary shows none for a kind a requester chose. A decision about a landing is a
security risk when the change touches a file that decides how work is checked, which it names, or
when that could not be checked.

Short decision choices appear as buttons. **Options** opens a menu with the full labels
when the choices are long or numerous.

History loads 50 decisions at a time as you scroll. The decision filter and text search stay
in the address and cover the whole history, including the displayed name of the approval kind.
Vespiary's own kinds read as words. A kind the requester chose shows exactly as typed, pending
or decided, so that it cannot pass for one of Vespiary's.
`#/approvals?ref=<ref>` opens one approval on its own.

### Standing approvals and bulk approval

In **Settings → Standing approvals**, an owner can authorize review retries
after two reviewer failures or two invalid structured reviews, or allow one
more round when the ordinary review round limit is reached, which happens only
where [automatic extensions](review-autopilot.md#automatic-extensions) are off. Choose explicit
projects, a maximum total number of review attempts per series, and an
expiration in your browser’s local time. Failed attempts count toward the
limit. Standing approvals start disabled until an owner creates a rule.

Owners can edit or revoke rules from the list. Only future requests use the
new rule state. A series that reaches its ceiling waits for a normal owner
decision if it needs another round. Approvals history identifies decisions
made by standing rule and the audit log records the owner, rule and request.

On **Approvals → Pending**, select individual requests or use **Select all**
to include the other pages. Choose **Approve selected** and confirm with one
passkey confirmation; one that [still counts](security.md#sensitive-actions) is not asked again. Requests use their default options.
The page lists any skipped requests and why they were skipped. Decisions
without a default need an explicit choice.

## Usage

On a large database, adding up a long period takes a while, so Vespiary answers such a report from
[memory](architecture.md#reports-kept-in-memory) for a while. The numbers can then be up to 30
seconds old, or 5 minutes old the first time you come back to them, and the page says **As of** with
their time.

## Logs

Logs lists what happened across the cluster, newest first: jobs, requests, approvals, the
orchestrators, nodes and their tunnels, runners, sources, chat channels, alerts, janitor passes,
the daemon's own errors and, for an owner, the audit log. Each row has what happened, its category,
a description of up to two lines, who did it on a line of its own below, a severity meter of one to
three bars with its level in words, the node that wrote it and when. Click a row to open what it is
about, such as the job. **Details**, the button at its end, shows the event's code, the ids and
every field.

Filter by category with the chips, by the lowest severity (`info` by default, so job progress and
other `debug` entries stay out), by text, project, node and time. The filters stay in the address,
so `#/logs?category=alerts` opens individual alert events. New entries come in
live; while you read further down, a button says how many arrived and takes you to them. Scroll
for the next 100 entries. `vespiary logs` reads the same list ([cli.md](cli.md#logs)).

Someone limited to some projects sees only the events about those projects' jobs, approvals and
their own requests, and nobody but an owner sees the daemon's errors and the audit log. On a phone
the description stands below the rest of its row, and category and node are only in the details.
What the log keeps and for how long is in [security.md](security.md#the-log).

In **System → Audit log**, search who did it, the action, its target or a token id across all
entries, and filter by action and by inclusive UTC dates. Each filter applies as you change it and
stays in the address. Logs and the audit log name an action in the same words, and its details show
the code. The search takes either. Select **Live** to pause
and resume. Here, in Logs and
in approval history, Tab reaches **Load older** for keyboard paging.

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
`CPUWeight=` below 100, or `CPUSchedulingPolicy=` set to `idle` or `batch`), the host is short of
CPU, or the daemon's own work takes long. A second alert says when it is over. A node that keeps
getting slow alerts at most every six hours. `vespiary metrics`, `/metrics` and `GET /api/v1/status`
show the delay too.

**Add node** shows, once, the command that joins one machine. It
[stops after 24 hours](cluster.md#satellites) if you do not use it.

## Tunnel

Owners can open **Tunnel** below **Nodes** in the sidebar. The badge counts connected
satellites, if any, and a warning sign beside it says that a tunnel needs attention.
When satellites have joined or errors occur, the Nodes header also links here.

On the primary, copy the endpoint, choose **Add node** or open **Tunnel settings**.
The tiles summarize the listener and the last hour. Compare incoming and outgoing bytes
over the last hour and day, or scroll through recent connections.

Choose **Calls by operation or path** under either pair of bars to explore the last hour,
day or week. Switch between stacked counts over time and totals by operation. Select a legend
entry to hide or restore a series. The chart groups smaller series when there are more than
five. **View chart data as a table** lists each interval.

Search the table below the chart or choose **Show only errors** to narrow the results.
Select a column heading to sort. **Export CSV** includes all matching rows in that order,
including those behind **more**, with exact byte counts and UTC timestamps.
See [Tunnel status](cluster.md#tunnel-status) for how the counters work.

## Projects

**Import project** runs one search over the repositories of every Git account and the file
remotes, narrowed to one account with its chip; pick a result, then its branch or folder and the
settings. You can also type a git URL or a local folder. Vespiary follows symlinks and refuses
folders that overlap its data or config folder. It warns when folders overlap another project
because someone limited to one project could reach the other’s files. Use your own folder only for
jobs you trust: jobs can leave things in its `.git` that
[Git you run there later](security.md#your-own-commands-where-jobs-write) acts on, so a git URL,
where jobs work in a clone, is safer. Each project shows its source's icon, and
can be edited, pulled and removed; a file project's edit form has its sync options and last
snapshot. The **File remotes** tab adds SFTP, SCP and Samba servers, pins their host keys and tests
them. The **Write-backs** tab shows each write back, how many files it adds, changes, deletes and
leaves out, and how it ended. **View changes** opens its files as a tree, folders that hold one
folder sharing a row, each file marked A (added), M (changed), D (deleted) or R (moved) with its
lines added and removed. Pick a file, with the mouse or the arrow keys and Enter, to see its diff
beside the tree; the filter keeps the files whose path holds it. A binary file shows no diff, and a
long one is cut short; a long tree or diff shows its start and a button for the rest. The files a
write leaves out are listed under the tree with why. On a phone the tree sits above the diff and
folds away.

**Rules** under a project's name opens its rules in sentences: what lands by itself and what asks a
person, how review rounds go on, what happens to red checks after landing, where job branches are
pushed and whether they get a pull request and, for who operates the project, what waits in its
merge queue. The sentences come from the project's settings and those of all projects, and nothing
is changed there. **Change them** opens the project's settings.

## Integrations

**Integrations** (`#/integrations`) opens **Installed** by default and remembers your last tab.
Old Overview links and saved Overview selections open **Installed**. Tab counts show how many
items need attention, with the total on **Installed**.

**Installed** (`#/integrations/installed`) groups connections, agent CLIs, local models, runner pools,
MCP servers and skills. Search by name and choose a kind. Switch to **Marketplace** to keep
that search while browsing new integrations. Filter inventory by status, updates or node.
Agent programs and models have one card each, with the nodes that have them. Kinds without a
connection are listed under **Not connected yet**. Choose **Connect** there to browse Marketplace
for that kind. When no installations match your filters, **Reset filters** restores the full
inventory.
Choose **Installation** for shared connections and pins. Use the icons on a connection card to
test it, open its own page, sign in again or disconnect. When space is tight, **More** shows the
remaining actions. The trash button stays separate.

On **Agents**, **Installed** and an agent account's own page, choose **Sign in** or **Sign in again**
for the agent account. **Sign in** is a labelled button while a sign-in is needed; signing in again
is an icon. Review the current terms first if prompted. A **Connected** account may have
passed a check on another machine. CLI sign-in runs on the node answering the dashboard request. On
the lead node, the **Agents** page and the account's own page also sign a CLI login in on a
[satellite](providers.md#signing-in-on-a-satellite): in its row under **Agent CLIs on other nodes**,
or under **Other nodes**. Otherwise, run
`vespiary accounts ls` on the other node and use its provider and label, for example
`vespiary accounts login codex/default`. [Satellites](cluster.md#satellites) have their own
accounts.

Owners can open **Activity** to follow installation and removal events, failures, version changes
and returns to previous pins. Activity survives audit cleanup. Scroll or choose **Load older
activity** for earlier entries. Each entry says what happened to what, who did it, and the versions
when they were recorded. **Details**, the button at its end, shows the ids and every field.
**Download requested** starts a model download. Check Models for its progress and final status. The verified installation history preserves older hub receipts
independently of audit retention.

**Marketplace** shows source and publisher information on each detail page. Review licenses,
permissions and versions before installing. Use **Add hub** for a custom index. Open **Manage hubs**
to see installed hubs, follow their web links and review [signature settings](skills.md).
A skill has a **Files** tab: its files as a tree, beside or above the source of the one you pick with
the mouse or the arrow keys and Enter. On a phone the tree folds away. While a skill waits for your
approval, the **Install** card above the tabs uses the same file browser above the approval
button. Select and read each file before approving. **Overview** shows the README if there
is one, and formats the text, which hides notes such as `[//]: # (note)` that an agent reads.
In both places a character that does not show, such as one that reverses the text after it, appears
as `�`, as in a [command to approve](security.md#approvals). **Copy code** copies it as `�` too.
Many emoji contain such a character, so a single `�` in or after an emoji is usually harmless. The
declaration of an MCP server has the same marks.
The default model list uses the bundled [Ollama Library](https://ollama.com/library) snapshot
with each node's [Ollama API](https://docs.ollama.com/api/tags) inventory. Disabling a default
hides its offers in Marketplace. Existing installations remain available.

The management pages cover these groups.

- **Agents:** provider accounts, Ollama and MLX, including disabled runtimes. Add, test, enable and remove
  accounts, see the usage limits left, and **Sign in**, which runs the provider's login on the node
  and shows its link and code. Select an account's **Weight** to change it. The percentage below it
  is its [share of the next automatic runs](providers.md#account-weights). An account's name opens
  its page.
- **Models:** the local models each node has, with their pulls' progress, and a catalogue of
  popular Ollama and MLX models showing which nodes each size fits, with **Install**, **Remove**
  and **Use for swarm** for owners ([providers.md](providers.md#local-models-ollama-and-mlx)).
- **Git:** accounts, commit profiles, whether the node reaches the commit signer, each
  repository's account and profile, and the checks. Choose **Add account** for GitHub or GitLab, then
  **Sign in with device code** to get a link and code from gh or glab on the node. To supply a
  client id, choose **Device code with your own app (client ID)** ([CLI](cli.md#git)). An account's
  name opens its page.
- **File remotes:** SFTP, SCP and Samba servers. A remote's name opens its page.
- **Runners:** the runner checks of this node, then runner pools of every kind on your nodes
  ([runners.md](runners.md)). **Add pool**
  (Claude Code, Codex, GitHub Actions) and **Configure**, which opens the pool's page (size, label,
  MCP access, the kind's options, its secret or GitHub credential); start, drain and restart, with
  configure, stop and remove in the menu; each pool's slots, runners or instances and their live
  work, and Codex sign-in and pairing. A pool's name opens its page.
- **Chat:** channels with guided setup per platform, the WhatsApp QR code, groups and test
  messages. **Edit** opens the channel's page.

What applies to every account of a provider, every chat channel or every runner pool is in Settings,
in the **Integrations** group: **Providers**, **Messaging** and **Runners**.

Each account, file remote, runner pool and chat channel has a page of its own below its section, such
as `#/integrations/chat/<id>`. It shows the integration's card with its status, its test and sign-in
if it has them, and its removal, its own settings, and a link to the settings it shares with others
of its kind, if there are any. The settings are:

- **Agent account:** label and weight. **Disable**, **Enable** and **Replace key** are on its card.
  So are **Models**, for its provider's preferred models, and **Default model**, for the default
  model and effort that all accounts of the provider share.
  For an enabled Claude Code, Codex, Grok or Copilot account with a CLI login, once its terms are
  accepted, **Other nodes** lists the other nodes that run jobs of its provider. Each has **Sign in**
  for [a login of its own](providers.md#signing-in-on-a-satellite), or says why it can't be signed in
  on from here. A node that reports its logins also says whether it is signed in, and what is wrong
  with the login.
- **Git account:** label and whether it is the default for its host. An account added with a token or
  a GitHub App key also has a field for a new one and, except on a generic host, its API URL. When
  Vespiary manages its permissions, **Edit permissions** on its card replaces the token instead.
- **File remote:** host, port, user, root folder and credential, and for Samba also the share, the
  domain and the protection. **Pin** on its card pins the host key.
- **Runner pool:** its size and options. **Test** on a GitHub Actions pool's page checks its
  credential and permissions; other pools have no test. The page says why a test failed and, while a
  pool's slots are not installed, shows the command that installs them. A pool's page has three
  tabs: **Overview** (state, actions and slots), **Logs** and **Settings**. **Logs** lists a GitHub
  pool's last 50 jobs, 10 to a page unless you choose more, which you can search, filter by result
  and slot, and sort; for other pools it names the command that reads their log. Who has `operate`
  for every project and is no owner sees **Overview** and **Logs**.
- **Chat channel:** label, token, issue link base and what it does. **Disable** and **Enable** are on
  its card.

A stored token, key or password only goes to the address it was entered for. Enter it again with a
new API URL, host or port. An SFTP or SCP remote on a new server also needs its host key pinned again.

Removing an integration goes back to its section: **Disconnect** for an agent account, a Git account
or a file remote, **Remove** for a chat channel or a stopped runner pool. **Disconnect** on a chat
channel only ends its connection. The page of an integration that was removed says that it no longer
exists.

The **Installed** section shows each integration as a box: its kind's icon, its name, what it is (the
kind, then its credential or host, with any command in it as code), its status, what uses it, and an
agent account's usage windows. Each group lists its boxes by name, so a box never moves when its
status changes, and on a wider screen every box of a group is as tall as the tallest, its buttons
lined up. Use Marketplace to add a connection.

On an agent card or in the **Agents** table, the gear opens **Account settings** for that
account's label and weight. **Enable** or **Disable** changes only that account. The wrench opens
**Provider settings** for all accounts of that provider. **Models** (sparkles) sets or clears
their shared default model and effort. Ollama and MLX have no account settings and no page of
their own. Turning a runtime off keeps its model and server settings.

The status is **Connected**, **Error**, **Needs pairing**, **Needs setup**, **Not tested** or
**Disabled** (`ok`, `failing`, `needs_pairing`, `needs_setup`, `untested` and `disabled` in the API
and `integrations ls`), each with an icon of its own. The buttons are **Test**, **Sign in** (an
agent's login, offered as **Sign in again** while it works, or a git account's device code, by gh or
glab or with its host and client id filled in), the link icon, which opens the integration's page,
and **Disconnect** for removable integrations.

Needs pairing and needs setup are steps left to do, not errors. A WhatsApp channel with no phone
linked yet has **Pair**, which shows its QR code in a dialog right there; the others have **Set
up**, which opens their page.

**Add integration** opens Marketplace. Pick a listing to review the detail page and start setup.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-dark.png">
  <img src="assets/screenshots/integrations-light.png" alt="The Integrations page showing installed agent and git accounts">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-add-dark.png">
  <img src="assets/screenshots/integrations-add-light.png" alt="The Add an integration dialog: a box for each kind of file remote, CI runner and chat platform">
</picture>

The icons are brand marks from [Simple Icons](https://simpleicons.org), whose data names no license
for them but the project's own CC0; the marks remain trademarks of their owners. A kind with no
such mark (OpenAI Codex, Grok, MLX, Slack, SFTP, SCP, Samba and other git hosts) gets one of the
dashboard's own icons, in the same tile, and no two kinds share an icon.

A test runs the group's own check (the provider's account test, the git host, a listing of the
remote's root, the GitHub runner pool's credential and permissions, a test message to the chat
group) and the card keeps its outcome until what it checked changes. Disconnect is refused while
something uses the integration; the dialog then offers to detach what can be detached (projects
and profiles from a git account, orchestrators pinned to an account) and disconnect. Projects
importing from a file remote and runner pools using a git account must be removed first. Runner
pools appear in this list only to owners. The Runners section, with their slots, jobs and logs, also
opens for who has `operate` for every project.

The pages that moved keep working: `#/accounts` opens Integrations → Agents, `#/git` opens
Integrations → Git (with its `?tab=`), and `#/runners` and the old CI section (`#/integrations/ci`)
open Integrations → Runners. Messaging & people became People (`#/people`, and `#/messaging`
still opens it), and its old Channels tab opens Integrations → Chat. Security became System
(`#/system`), and `#/security` links still open it. Its old Passkeys and Invites tabs open People,
and its old Commit signing tab (`#/security?tab=signer`) opens Integrations → Git → Commit signing
(`#/integrations/git?tab=signing`).

## Backups

Owners find the backups of the database under **System → Backups** (`#/system?tab=backups`), newest
first, with when each was made, what made it, its size and version. Nothing makes one on a schedule,
and nothing deletes old ones.

- **Back up now** makes one and keeps it on the server.
- **Key** shows the backup key, to save away from the backups, or makes a new one. Until somebody
  has read the key, the page asks you to save it.
- **Download** saves a backup on your device, still encrypted.
- **Upload** takes such a file, checks all of it, keeps it and offers its restore. One made with
  another key needs that key.
- **Restore** puts a listed backup in place of the database. Vespiary restarts, and you sign in
  again. It is refused while a job runs or another node uses the database, so drain first
  ([what a restore does](deployment/bare-metal.md#from-the-api)). The page then says how it
  ended and, under **What to check**, what needs you.
- On an empty installation, restoring a backup that you uploaded in this sign-in asks whether to keep
  its passwords and tokens. It lists each with every address it can be sent to, and names the
  backup's other people. Nothing is kept unless you tick **Keep these credentials**, and what is kept
  stays off
  ([keeping the credentials](deployment/bare-metal.md#keeping-the-credentials-on-an-empty-installation)).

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
        <img src="assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator, running jobs, a review loop, node capacity and live activity">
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
        <img src="assets/screenshots/orchestrator-board-light.png" alt="The main orchestrator's part of the Markdown board above its read-only terminal pane">
      </picture>
      <p align="center">Board and pane</p>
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
        <img src="assets/screenshots/integrations-add-light.png" alt="The Add an integration dialog: a box for each kind of file remote, CI runner and chat platform">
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

Once the daemon runs, `vespiary setup-code` prints a setup code (valid 30 minutes). The daemon also
logs one when it starts, and `vespiary init` prints one when it starts the daemon itself. Open the
dashboard: a welcome screen says what setup covers. Enter the code. The first passkey is the
owner's, so the wizard asks who you are: the owner `vespiary init` added, or your name, which adds
you to People as the owner. Name the passkey and confirm with your device. You link your chat
account afterwards, with a link code from your profile.

The setup wizard then walks through the rest: agents, accounts (with Sign in for CLI-login
accounts), the first project, a chat channel and people, and ends on a summary with what is still
open and where to go next. Every step after the passkey can be skipped and done later; the step
says where. The step list beside the form marks a step done only once what it makes exists (the
same checks as the Overview's checklist), and a skipped one as skipped. Owners can resume at
`#/setup` on any device. The instance stores the last step and the skipped steps.

The shared model picker sets the main orchestrator and swarm defaults separately. Choose
an orchestrator account or leave it on Automatic. Swarm jobs select accounts automatically.

**Finish setup** on the summary or confirm **Skip setup** to close the wizard for all owners.
Vespiary saves the time and owner on the instance. The sidebar entry, Overview checklist and
setup routes disappear. Upgrades of existing installations keep setup closed. To reopen it,
confirm **Run setup again** under **Settings → Instance → Advanced**. Existing settings and
passkeys stay in place.

Change agent defaults under **Settings**, manage nodes on **Nodes**, connect provider and Git
accounts or chat channels under **Integrations**, register repositories on **Projects**, and
invite people on **People**.

The drawings and their motion are decoration: they move for a few seconds when a step opens, then
stop. With reduced motion turned on in the system, they stay still.

## People and passkeys

Owners can open **Manage groups** to see [permission groups](messaging.md#groups).
Choose **New group** to start with read access or copy a built-in group and review the
permissions that carry over. Changes to a custom group apply immediately to all members.
Remove everyone from a group before deleting it.

Every passkey belongs to a person, and the People page shows each person's passkeys, when each was
last used, and their open invites. The person's roles decide what a passkey may do
([what each person sees](#what-each-person-sees)): only an owner's can do everything.

Whoever has `manage` for every project opens this page too, to add and remove people and give
[roles](messaging.md#choosing-roles). Passkeys, invites, chat identities and names are an owner's.

**Chat accounts** cannot be typed in: [each person links their own](messaging.md#people-and-identities).
**Link** or **Link code** on your own card makes a code to send to the bot from that account. An
owner also sees it on the card of somebody who has no passkey, and can remove any linked account.

- **More devices of yours:** Add a passkey here, on your own card, registers one on this device.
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

Each person's chat identities show with their platform's mark: a WhatsApp number formatted for
dialling from abroad, such as +49 1511 2345678, though it is stored as its digits; a username
after an @; a user ID muted and marked ID.

There is always an owner: the last one can't lose the role or be removed, from anywhere. The
dashboard also never removes the last passkey, or the person holding every passkey left, and never
leaves no owner with a passkey, whether by removing or moving the owner's last passkey or by taking
the owner role from them: nobody could sign in, or manage the dashboard, afterwards.
`vespiary auth revoke`, `vespiary auth move` and `vespiary people` on the server can, as can an
owner in chat or an admin MCP client, and `vespiary people invite` lets you back in.

### Tokens for your programs

**Profile → API tokens** makes a token that lets a program act as you: a phone, a home automation, the
CLI on another machine. Tick only what the program needs. With nothing ticked, it only reads. It ends
after 90 days unless you choose otherwise, and a notification tells you a week before. The token is
shown once. [What a token can and can't do](security.md#tokens) lists the rest. Owners see everybody's
under **System → API tokens** and can revoke any.

### When it asks for your passkey

Some actions ask for your passkey even though you are signed in, such as adding a person, making a
token or changing a command that runs on the server. The dialog says what is about to
happen, for example "Make Bob an owner". Nothing has changed until you confirm. If you cancel,
nothing does.

One confirmation covers every such action for ten minutes, in this browser only, also for requests
that arrive after it. An owner can set another time, from 1 to 60 minutes, under **Settings** →
**Dashboard** → **Ask for the passkey again after (min)**. Changing that time takes a passkey used in
the last ten minutes, however long it is. Signing in counts as one. Using the dashboard doesn't make
it last longer. Taking away rights, tokens, sessions or connections never asks. The full list is in
[Sensitive actions](security.md#sensitive-actions).
Landing work and approving a selection of requests are covered too: one confirmation is enough for
all of them in that time ([merge queue](merge-queue.md#authorize-landing)).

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
