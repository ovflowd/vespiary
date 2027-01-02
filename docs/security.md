# Security

Vespiary runs coding agents that can change code, run commands and push branches, and lets people
steer them from chat. Read this before you give it credentials or add people to it. To report a
vulnerability, see [SECURITY.md](../SECURITY.md).

## Running it safely

- Run it as a dedicated user, on a VM or in a container with nothing else of value. Never use your
  own account on your laptop. On a systemd host, set up the [agent user](#agent-user).
- Give it narrow credentials: a fine-grained GitHub token or deploy key per repository that can push
  branches and nothing more, and provider keys with spend limits.
- New Git projects from `init --project` or dashboard import can automatically publish job
  branches. Review the project's push setting and account before queueing work.
- Protect the default branch, so merging takes a human review on GitHub, not only in Vespiary.
- Keep the providers' sandboxes on, such as Codex's `workspace-write` and Claude Code's permission
  modes ([providers.md](providers.md)). The [confirmation gate](#the-confirmation-gate) is no
  sandbox.
- Grok Build checks and npm scripts execute repository code. Review the project before running
  checks and keep `providers.grok.allowRules` narrow. Those grants also apply during reviews.
- Project code writes test reports and can forge them. [Test comparisons](merge-queue.md#compare-individual-tests)
  catch accidents. A person must approve landing with inherited test failures. Inspect changes
  to tests and the harness before approving.
- Serve the dashboard over HTTPS, or only on `localhost` through an SSH tunnel.
- Back up the master key and the backup key somewhere other than the store's backups.
- Give a role (owner, approver, member or observer) only to people you would give a shell to, and
  the owner role only to people you would give admin to: an owner's passkey is an admin of the
  dashboard.
- Read `vespiary audit` and `logs/gate-audit.jsonl` from time to time.

## Who can do what

| Who                         | Proves it with                                                                                  | Can                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anyone with the unix socket | File permissions: the socket is 0600 in `$VESPIARY_HOME/run`                                    | Everything (admin)                                                                                                                                                                                                                                                                                                   |
| Dashboard users             | A passkey, which belongs to a person on the People page. There are no passwords.                | An owner: everything (admin). Anyone else: read what an observer reads, and take the actions their roles, groups or own permissions give in chat ([the dashboard](#the-dashboard))                                                                                                                                   |
| Somebody's program          | An API token of theirs                                                                          | What its list allows of what that person may at that moment ([tokens](#tokens)). MCP never approves                                                                                                                                                                                                                  |
| Vespiary's programs         | A bearer token with a role and no person, which Vespiary makes itself                           | What the role allows ([api.md](api.md#authentication), [mcp.md](mcp.md#roles))                                                                                                                                                                                                                                       |
| An older MCP client         | An earlier [OAuth](mcp.md#oauth) grant with the role `operator`                                 | Over MCP only: steer the queue, answer requests, withdraw its own approvals, never decide one, drain nodes and turn capabilities off, stop runner pools, each destructive step confirmed ([mcp.md](mcp.md#roles)). Over REST it reads like an observer. No settings, accounts or secrets                             |
| The orchestrator            | An `orchestrator` token                                                                         | Steer the queue, reply and ask people, but not decide approvals                                                                                                                                                                                                                                                      |
| A job's agent               | An `agent` token for that job, revoked when its lease ends                                      | Report progress, ask the orchestrator, request approvals, propose checks for its own project                                                                                                                                                                                                                         |
| A satellite                 | A `node` token bound to one node id                                                             | Lease and report jobs and its versions, read the [rules for its jobs](cluster.md#rules-from-the-primary) and a [short list](cluster.md#what-a-node-keeps-of-its-primary) of its projects' jobs, take its pending update, and open its own node's tunnel, nothing else ([limits](cluster.md#what-a-satellite-can-do)) |
| A remote runner session     | A `runner` token for its slot, minted per session and revoked after it (per instance for Codex) | Ask the orchestrator and read its own requests, talk to other runner sessions over MCP. No REST route. Jobs that follow its requests need approval                                                                                                                                                                   |
| People in chat              | Their platform identity, linked to a person                                                     | What their roles, groups or own permissions allow: talk, ask for work, approve, steer the queue ([messaging.md](messaging.md#permissions))                                                                                                                                                                           |

A route checks its caller before it reads the body of the request, so nobody it refuses can make the
daemon hold a large one.

A job-scoped read-only review token may use MCP `review_context` and `job_result` to read the
saved final report, summary and diff statistics of its target, that target's ancestors in the
same base chain and earlier reviews of the same target. Every link must stay in the same project.
The daemon checks the stored job relationships and uses the same checks for automatic answers.
This grants no access to those jobs' prompts, logs or other metadata. REST access stays unchanged.

**The command that adds a machine works once.** What **Add node** or `vespiary nodes add` puts in it
is a `node` token that only serves as a code: `init --join` swaps it for the node's own token, and
it ends when that node first joins, or after 24 hours. The command hands it over in an environment
variable, not as an argument other users could see in `ps`. It does land in the shell history, where
it is worthless after the join. Until then, whoever has the command can add a machine of their own
with it, once, so keep it private. If your machine is then refused, somebody else used it: look for
a node you do not know and remove it. Making a code and swapping it are audited as `token.create`,
the swap with the address it came from, and its end as `token.revoke`, never with the code or the
token, and neither is in the logs. The node's own token is only in its `node-token` file, and works
until you revoke it or remove the node (`vespiary nodes rm`). A machine with Vespiary 0.1, or a
[release candidate from before it](updates.md#move-to-010), does not swap the code but keeps it as
its token: clear it from the shell history there.

The script of `vespiary nodes add --script` holds such a code too, and a new machine runs it as root.
A cloud keeps it as the machine's user data, where the cloud's console, Terraform's state and jobs on
the machine can read it, so the same goes for it: private until the machine joined, worthless after.
The script prints the code nowhere and gives it to `init` on standard input. It stops before that when
the release it installed is too old to swap the code, and would keep it.

A [Coder workspace](deployment/coder.md#join-a-vespiary-you-already-run) gets its code through the Coder
agent, not on a command line or in the machine's user data. Coder keeps it in the build's Terraform
state, where your Coder admins can read it. Until the workspace has joined, they could add a machine of
their own with it; after that it is worthless. Here too, the startup script stops before it joins with
a release that is too old to swap it.

**`vespiary nodes add --ssh` uses your SSH keys, never the daemon's.** It runs `ssh` in your terminal,
as you. The daemon and the dashboard cannot start it, and get none of your keys. If the machine cannot
open the primary, the daemon gets [a key of its own](#ssh-connections-to-nodes) that can hold one
connection and nothing else. The
code goes over that connection on standard input, so it is in no process list, shell history or log.
The connection forwards no agent, display or port, whatever your SSH config says. On a node added
this way, jobs run as the same user as its daemon. They can read its node token, its provider
sign-ins, the Git login of each project the node works on and everything else that user can, as on
any node without an [agent user](#agent-user). Use an account on the machine that has nothing else in
it, and a GitHub App for projects that run on other machines.

### Private chats

What a person writes to Vespiary in a direct chat, or in their dashboard chat, and what they get
back, is theirs. Nobody else reads it: not an owner, not a token with full access, not the CLI on
the server. The orchestrator does, as it answers.

- To everyone else the request answers 404: it is in no list or search, and cannot be answered,
  closed, reopened, made into an approval or given to a job by hand.
- Owners still see that it waits: it is counted, its events and log lines are there, and a late one
  shows in their notifications. These name the sender and hold none of the text. An approval filed
  from the chat is an approval like any other.
- What only a person may decide (a password, a permission, `sudo`) stays with the orchestrator, which
  may not answer it. It asks an owner in an approval, in its own words.
- The orchestrator's [console](dashboard.md#orchestrator-console) and `vespiary orchestrator pane`
  show what it reads. They answer 403 while a private chat of somebody else is open, or was written
  in since the oldest conversation they can show began. A resumed conversation keeps its start, and
  where the start is not known, as for one begun before an update, every private chat counts.
- No [shared folder](#node-file-sharing) reaches `~/.claude/projects` or `~/.codex/sessions`,
  where Claude Code and Codex keep their sessions.
- The audit log does not name a file sent in private. A person's MCP client can
  [drop](#node-file-sharing) a chat file on a node only when it is that person's own dashboard
  upload, so none that came over a chat platform. The orchestrator can drop any.

In the database, and so in its backups, the text of a private chat is encrypted with the
[master key](configuration.md#the-master-key): what the person writes, the answers on their
requests, the names of their conversations and of the files they upload, and the last private
message sent to them on a chat platform. Chats written before an upgrade are encrypted about 10
minutes after the new version starts, once every running member of a cluster can read them.

This stays unencrypted:

- **What Vespiary or the orchestrator puts in a dashboard chat outside a request,** such as the
  answers to commands, notices and notifications.
- **Who wrote and when:** names, ids, times, lengths and the titles of requests. A request made
  from a chat is titled by its platform and sender.
- **Files:** uploads, chat attachments, job folders and the sessions of the agent CLIs.
- **What agents and owners write from a chat:** approvals with their notes, job prompts and results,
  the board and notifications. These may quote or retell it.

The limits, which no setting removes:

- **Whoever has the database and the master key reads everything.** By default the key is a file in
  Vespiary's data directory, where a SQLite database is too. Keep backups apart from it.
- **Shell access to the server reads everything:** the database, the CLIs' session files and, with
  `vespiary orchestrator attach`, the session itself. So does a job that runs as the daemon's user
  without isolation, and whoever runs such a job.
- **Copies made before old chats were encrypted hold them in plain text,** also backups taken after
  the upgrade but before then, so delete those. So do the databases that
  [a move or a restore](deployment/bare-metal.md#moving-between-sqlite-and-postgresql) keeps, and
  file system snapshots, as do PostgreSQL's
  files, its write-ahead log, replicas and base backups until the database has written over the old
  rows.
- **Encryption does not stop whoever can write the database** from deleting rows or putting plain
  text in them.
- **A node with another master key writes chats in plain text.** It raises an alert. Put the
  original key back: the next start of a node that has it encrypts what was written meanwhile. What
  such a node, or an older version, wrote and deleted again before that can stay in the SQLite
  file.
- **Acting as somebody reads as them.** An owner can give a person a passkey link or link a chat
  account to them, and the CLI on the server can make a token for anybody
  ([tokens](#tokens)). The person is told about a passkey.
- **A command or the answer to an approval is a record of what was done,** with its note, also when
  typed in a private chat.
- **What the orchestrator writes is not private:** approvals, job prompts, the board, memories and
  notifications. It is told to keep private chats out of them, which nothing enforces, and whoever
  can instruct it can ask it what it read. So an owner who asks it to repeat somebody's private chat,
  also one that was closed long ago, is not stopped by the console rule.
- Whoever runs the bot's account on a chat platform, and the platform, can read what is sent there.

### Tokens

**A token acts as its person.** Everybody makes their own, on **Profile → API tokens** and with
[their passkey](#sensitive-actions), and nobody makes one for somebody else. The CLI on the server
can, for anybody. No token makes a token, lists the others or ends one, unless it can do everything
an owner can; and then it still can't make one.

- **What it may do** is its [switches](#switches), or the list of one made without them, and what
  its person may at this moment, whichever is less. Both are written out when the token is made, and
  what the person can't do is refused there. A group that
  gives them more later gives the token nothing. One that takes something away takes it from the
  token at once.
- **It never changes people or sign-ins,** whatever it may do
  ([what no token changes](#what-no-token-changes)).
- **What it reads** is what its person reads, in the same projects, less what its switches leave
  off. A list limits only what is done with a token, and an empty one only reads. Left out are the
  person's private [notes](memories.md), and even their number, and, without "Everything an owner
  can do", the pages only owners open.
- **"Everything an owner can do"** is for an owner's CLI on another machine. Of the
  [sensitive actions](#sensitive-actions) without a "yes" in the table, it can only do three things:
  approve a new MCP server or an unsigned skill, approve a landing of work its person did not ask
  for, and accept a review's open findings. It ends for good once its person is no longer an owner.
- **It ends** after 90 days, unless its person chose another time or none, and they are told a week
  before. It also ends when they or an owner revoke it, and when they are removed from People.
- **It can't approve what its person asked for,** nor what another token of theirs did: two programs
  of one person could agree with each other. In person, that person can answer their programs. What
  a token queued for landing counts as the work of its person, so unless the
  [landing approval rule](merge-queue.md#authorize-landing) counts such approvals, another person
  has to approve it. When the token that asked is gone, only a person can
  answer. Somebody who holds the tokens of two people can still ask with one and answer with the
  other. An MCP server or a skill that a token saves or installs counts as asked for by that token.
- **It may approve a landing** of work its person did not ask for
  ([what it needs](merge-queue.md#approve-with-your-api-token)). Its person is told each time.
- **Private notes stay out of the work it starts.** A job queued with a token, or for a request
  posted with one, runs without them, since the token could read them in the result.
- **At most ten approvals** that one token, or the agent of one job, asked for may be open. The next
  one is refused: in a flood, somebody allows one by mistake. What Vespiary files itself, such as
  landings, and what the orchestrator asks don't count. Calls of
  [MCP server](mcp-servers.md) tools that ask first count apart: while ten of one job wait, the next
  is refused.

Tokens are stored as hashes and shown once. The audit log keeps the person, the token and the way
for what is done with one. Search it for the token's id to see all of that. Only entries about review
follow-ups, and about how an update of one node ended, have just the token's name. End a token right
away on the dashboard or with `vespiary tokens revoke <id>`.

**Tokens from before 0.2 have a role instead of a person. They no longer work.** Since 0.3.0 Vespiary
refuses every token with a role that somebody made by hand, also one made with `--role` in 0.2. For
each program, [convert its token](#converting-an-old-token), or make a new one and revoke the old. An
MCP client may also [sign in](mcp.md#oauth). **System → API tokens** calls the refused ones "Old
token", and `vespiary doctor` warns about them until they are converted or revoked.

Only a machine is still given a token with a role, a `node` token. Those that Vespiary makes itself,
for jobs, the orchestrator, runners, account checks and MCP clients that signed in, go on as before.

- A `node` token that an owner made ends once they are no longer an owner or are removed, unless its
  machine has joined. The audit log has a `token.revoke` entry for each. Making the person an owner
  again does not bring them back. Every node also looks for such tokens when it starts and once an
  hour.
- A token that can do everything an owner can may add a machine. If it has an end, the machine's
  token ends then at the latest. If you revoke it, a machine that has not joined yet stays out, but
  one that has joined keeps working: remove it under Nodes too.
- The `node` token of a machine that has joined stays, as revoking it would take the machine offline.
  It ends when an owner removes the node, with a `token.revoke` entry too. A machine joins when its
  daemon first starts, not when `init` runs: until then, both the command and the token `init` got
  for it end with the person who made it. If that happens, add the node again. A token made with the
  scope `node:<id>` counts as joined once it was used, and the check `init` makes is a use.

Tokens of MCP clients that signed in through OAuth follow the person by
[rules of their own](#the-dashboard).

#### Switches

A token made or changed with switches reaches only what is on. Each route and MCP tool names the
switches that open it; what names none is closed, and a request gets only the permissions those
switches lend, in the projects where its person holds them.

| Row                  | Read                                                           | Write                                                                                               |
| -------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Jobs                 | Jobs, their output and changes, follow-ups                     | Answer, push, review, CI, follow-ups (`steer`)                                                      |
| Queue                | The queue                                                      | Add, run again, cancel, reorder (`queue`)                                                           |
| Requests and tasks   | Requests, tasks and task boards                                | Post requests, comments, tasks and boards (`request`)                                               |
| Approvals            | Approvals                                                      | Approve and deny (`approve`)                                                                        |
| Landings             |                                                                | Approve landings (`land`). Needs Approvals and Jobs Write                                           |
| Merge queue          | The merge queue (takes `steer`, `operate` or `manage`)         | Change it with Jobs, Machines or Projects Write                                                     |
| Activity             | Status, events, logs, usage, metrics and notices               |                                                                                                     |
| Memory               | Memory                                                         |                                                                                                     |
| Audit log            | The audit and gate logs (`manage`)                             |                                                                                                     |
| Machines             | Nodes, capacity, cluster and orchestrators                     | Drain, orchestrator, queue control (`operate`)                                                      |
| Runners              | Runner pools (`operate`)                                       | Start, stop and drain them (`operate`)                                                              |
| Projects             | Projects, Git and file sources                                 | Create, change, clean up, merge settings, members (`manage`)                                        |
| Settings             | Settings, accounts, providers, integrations, channels, updates | Change server settings (`manage`)                                                                   |
| People               | People and groups                                              |                                                                                                     |
| Clean-up and replies |                                                                | Delete jobs and follow-ups, withdraw requests, answer and close requests, message people (`manage`) |
| Server approvals     |                                                                | Decide what belongs to no project. Needs Approvals Write                                            |
| Delete projects      |                                                                | Delete a project (`own`)                                                                            |

- A name in brackets is what the person must hold for the switch, and what it lends.
- A write turns on the read beside it. A new token starts with the reads anybody holds.
- "Everything an owner can do" is one switch of its own and opens all of the above.
- **Activity shows only what the other reads allow.** Job events and notices need Jobs (queue events
  Queue too), requests Requests and tasks, approvals Approvals, nodes, orchestrator and runners
  Machines, Git and CI Projects, chat Settings, and audit lines Audit log. Free text, such as alerts,
  the status board and the daily brief, needs Jobs, Queue, Requests and tasks, Approvals, Machines
  and Projects together. An answer of one row may still name things of another: a node lists the
  jobs it runs, and a task board their titles.
- MCP clients never approve, whatever is on.

**Changing a token.** Its person changes the switches in **Profile → API tokens**, or with
`vespiary tokens edit` on the server. It keeps its value, and what it had open ends. A change that
lets it reach anything more takes a passkey; taking away takes none. No token changes a token, and
the tokens of MCP clients can't be changed: remove the client and let it sign in again.

**Tokens from before switches keep exactly what they could do**, until somebody saves them with
switches. The one difference then: a token with **Decide approvals** and the right to operate or
manage, but without **Answer jobs**, no longer approves landings, as Landings needs Jobs Write.

**Older versions refuse a token with switches**, and an MCP sign-in made with them, so rolling back
never widens one. Left over: a server on an older version answers the revocation of such a sign-in
without ending it (removing the client does), and a restore run by an older version keeps its
records, which no longer work.

Queuing a job from follow-ups also takes Queue: Write, and cancelling an approval that belongs to no
project takes Server approvals. Saving an older token's switches as shown can let it read the merge
queue of a project where its person may only write, which asks for the passkey.

### Where a token is used from

Vespiary notes the source address and the client's name of every request made with a token, and
counts what the token did each hour: reads, changes, [sensitive actions](#sensitive-actions) and
refused requests. **System → API tokens** and **Profile → API tokens** show it, as `used` does in
[`GET /api/v1/tokens`](api.md). It keeps 20 addresses of a token, besides those a person allowed,
and drops one not yet a day old before a known one. Counts are kept 30 days. Both are saved every few
seconds, so a daemon that is killed loses the last ones.

The address is the one the connection comes from. Forwarding headers count only across the proxies
`VESPIARY_TRUST_PROXY` names, so name the proxy's address: with `true`, whoever reaches the daemon
directly can name any address. Behind a proxy that is not trusted every caller shows the proxy's
address. The token list names every untrusted address a request with `X-Forwarded-For` came from.
Anybody can send that header, so such an address need not be a proxy: trust it only if it is your own
reverse proxy. An SSH tunnel shows the address of the machine itself, which the list cannot tell.

### The token guard

The guard judges each [sensitive action](#sensitive-actions) a token is about to take, over the API,
MCP and `vespiary --token` alike. It never judges the dashboard or the CLI on the server. It refuses
the action with `Held by the guard` and the reason, and nothing changes:

| When                                                                                            | What ends it                                  |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------- |
| The action comes from an address that is not known for the token                                | Allowing the address, or a day of use from it |
| A token made less than an hour ago downloads a backup, reads the backup key or changes commands | Allowing the address, or the hour passing     |
| The token made 20 sensitive or refused requests in a minute                                     | Allowing the address, or ten minutes passing  |
| The action turns the [confirmation gate](#the-confirmation-gate) off                            | Nothing: no token can. A person does it       |

An address is **known** for a token once a person allowed it, or it carried the token's requests at
least a day ago. So the first sensitive action of a new token is held once, unless its address was
allowed before.

An IPv6 address counts by its `/64` network, since a machine takes a new address in it about every
day. **A program whose network changes, such as a hosted CI runner or a cloud MCP client, is held
each time** and cannot take sensitive actions without a person. Run it from a fixed address, or do
those actions yourself.

An MCP client's sign-in is as old as its approval, not as its access token, which is new every hour.

**To allow it,** an owner, or the person the token belongs to, opens **System → API tokens** or
**Profile → API tokens**. Open the **Last used** line marked **held**, or **Other held requests**
for tokens outside the visible rows. Check the address, the client's name and what was tried,
then choose **Allow** and confirm with a passkey. On the server,
`vespiary tokens allow <id> <address>` does the same. No token can allow anything, whatever it may do.
Nothing that was held runs later: the program has to ask again.
An allowed address stays allowed until the token is revoked. Revoking an MCP client's sign-in also
takes back what it was allowed, and its addresses have to become known again.

**Who is told.** Each refusal is an alert for the owners, on the dashboard and in chat, and so is
each allowance. A token used from an address it was not seen at before, reading included, is told to
the owners and, in a private message, to its person, within seconds. Refusals are told once an hour
for one token and reason, and new addresses once an hour each, up to 5 of a token and then one
message that says there were more. The message only points to the dashboard: nothing can be allowed
by answering it. The audit log has a `token.guard` entry for each rule, action and address once an
hour, at most 20 per token an hour.

**A token cannot silence it over the API.** These messages go to each owner privately and at once, whatever the
[notification rules](messaging.md#notification-settings), quiet hours and hourly limit say. No token,
whatever it may do, can remove, turn off or disconnect a chat channel, change a channel's secrets,
turn web chat off or dismiss an alert of the guard. A person does that on the dashboard, or with
`vespiary` on the server.

**Nodes and jobs go on as before.** The tokens of nodes, jobs, the orchestrator and runners can take
no sensitive action, so the guard never holds them. A new address of a node's token is told; those of
the tokens Vespiary makes for itself are not.

**For seven days after an upgrade,** an instance that had tokens only reports an unknown address, and
refuses nothing for that rule, so that programs already in use become known. A token somebody else
holds works from anywhere in that week, as far as the other rules let it: read the alerts and revoke
what you don't recognize. The token list says until when. The other rules hold from the start, and a
new instance has no such week.

In a cluster, upgrade every node: one on an older version holds nothing.

**This is not a boundary.** A token still does whatever the rules let through, the records say only
what was seen, and a token with full access runs programs on the server, so it can change the
database the guard reads. Treat an unknown address as a reason to revoke the token. No alert proves
nothing.

### Converting an old token

An owner can turn an old token with the role `observer`, `operator` or `admin` into their own, one by
one, so that its program works again with the value it already has. Nothing is converted by itself.
On the dashboard, press **Convert** beside it under **System → API tokens** and confirm with your
passkey; the token becomes yours. On the server, `vespiary tokens convert <id>` does the same and
names the person with `--for`. No token can convert one.

**A token that a person made only becomes theirs,** on the dashboard and on the server. They have its
value: as somebody else's, it could approve what they ask for themselves. So they convert it, or you
make a new token and revoke the old. Any owner can take a token that was made on the server, or one
whose maker nobody recorded.

The dashboard shows what it may get at most as [switches](#switches), all on, for you to turn off
what the program does not need.

| Old role   | What it may get at most, preselected               |
| ---------- | -------------------------------------------------- |
| `observer` | Nothing: it only reads                             |
| `operator` | `ask`, `request`, `queue`, `steer` and `operate`   |
| `admin`    | `owner`, everything an owner can do, or any others |

A converted token is a person's token: it may do what its switches or list say and its person may at
that moment, and [no token changes people or sign-ins](#what-no-token-changes). That is new for its
program in these ways:

- It acts as the person, reads their private chats, and counts as their approval where it may
  approve, landings included.
- An `operator` token only read over the REST API before, and changed things over MCP alone. It now
  does what it was given over both.
- **Whoever holds its value gets all of this.** Convert only a token whose whereabouts you know.

It ends 90 days later unless you choose otherwise, and never later than it did before. Join codes
made with it that no machine used, and file drops it left waiting, end when it is converted. Nobody
can tell who asked for the work it queued before, so no token approves that. The audit log keeps a
`token.convert` entry with the old role, the new list and whose it became.

Only tokens that are neither revoked nor expired can be converted, and none that Vespiary made for a
job, the orchestrator, a runner, a machine or an MCP client, nor one with such a role or scope.

### What no token changes

No token adds, changes or removes people, their roles or own permissions, groups and who is in them,
chat identities and codes that link one, invites, passkeys, the setup code or wizard, another
person's Git account, or a [linked Git account](#linked-git-accounts). Neither does it change the settings that decide who can sign in or who somebody
is: `instance.publicUrl`, `instance.gitLinkApps`, `dashboard.origins`, `dashboard.rpId`, `dashboard.sessionTtlHours`, the
server a chat bot talks to and any other option of a channel that nobody has reviewed. Taking
something away is included.

This holds for every token: a person's, also with "Everything an owner can do", an MCP client's, the
orchestrator's, a job's, a runner's, a node's, and the one the CLI sends with `--token`. The request
is refused with a 403. Do these on the dashboard or with the CLI on the server; a linked owner also
has the [chat commands](messaging.md#managing-people-from-chat).

A token may still end access without editing anybody: revoke a token, or end sessions. The rule is
about what a token changes itself. One with `request` posts requests that the orchestrator reads, and
[whoever may talk to the orchestrator](#sensitive-actions) talks to an agent with Vespiary's own
rights.

A stolen full-access token can run programs on the server, and so reach everything.

### MCP clients

People's own MCP clients ([mcp.md](mcp.md)) are models acting for a person, so what they may do is
narrower than the person's own token would allow elsewhere:

- **A confirmation is the client's word.** A destructive tool called by a personal, `operator` or `admin`
  client asks the person in a form (MCP elicitation), or files an approval when the client cannot
  ask. A personal client is asked only when its person may decide that approval. Vespiary believes the client's answer to the form: it cannot tell a person who ticked the
  box from a model that can read the token, through a shell tool next to a CLI's config file for
  example. An `operator` client's token held by such a model can cancel, clear and delete jobs, withdraw
  its own approvals, stop runners and turn node capabilities off on its own, and nothing more; keep
  full-power tokens out of their reach ([what a confirmation proves](mcp.md#what-a-confirmation-proves)).
- **Approvals stay with people.** No MCP client approves anything, whatever its role: it may deny
  or withdraw an approval, and a person approves in chat, the dashboard or the CLI
  ([approvals](#approvals)).
- **They propose a chat channel, an owner connects it.** `propose_channel`, which the orchestrator
  has too, fills in the channel form and has no field for a credential. Vespiary words the decision
  itself and shows the agent's label and reason as plain text. Only an owner's dashboard session can
  accept it, and only once that owner has saved the channel: not the CLI, chat, a token or a bulk
  action. Never enter a token that an agent gave you. Whoever has the token of a bot can read its
  messages and write in its name.
- **`admin` clients propose checks, an owner adds them.** `propose_checks`, which the orchestrator and jobs have
  too (a job for its own project only), names commands from the instructions of a repository. None of
  them runs before an owner accepted them with a passkey, on their own card on the dashboard: not
  over the CLI, chat, a token or a bulk action. Vespiary words the decision itself and shows every
  command whole. It refuses commands with invisible characters or something that looks like a
  secret. Where the agent read them and its quote are plain text, and only the agent's word. An
  accepted setup command runs before every later job, reviews included. Accepting `npm test` means
  accepting whatever `test` does in the version being checked, which is code that agents write.
  Checks run as the agent user, without Vespiary's token.
- **Jobs they queue can be held.** Every job a person's MCP client queues or reruns, whatever its
  role, is held behind a `runner.job` approval while a remote runner's request is open, as the
  orchestrator's are ([remote runners](#remote-runners-are-untrusted)).
- **Signing in is open, connecting is not.** The OAuth endpoints answer without a token, as OAuth
  needs: the metadata under `/.well-known/`, `POST /oauth/register`, `/oauth/token` and
  `/oauth/revoke`. Registering writes a client record: 10 a minute per address, at most 200
  clients, the oldest one that never got a token evicted to make room and registering refused when
  all have one, and an unused client forgotten after a day. A registered client gets nothing until
  someone signed in to the dashboard, whose passkey confirmation still counts
  ([sensitive actions](#sensitive-actions)), approves it on the consent page and chooses permissions. The
  page starts with every box unticked, shows the client's id beside the name it gave itself, and shows
  any error itself instead of sending the browser to the client. Its tokens
  work on `/mcp` only, are audited under its name and id, and a code or refresh token used twice
  revokes every token of that sign-in, as does a person who revokes one of its access tokens
  ([mcp.md](mcp.md#oauth)).

### The dashboard

Passkeys need HTTPS or `localhost`. Never expose the dashboard over plain HTTP.

Text that agents write (the board, requests, approval summaries, job results) is shown as Markdown
built into page elements, never as HTML: raw HTML stays text, only `http`, `https`, `mailto` and
in-app `#/` links are kept (never web addresses with a user name or password in them), hovering a
link shows its real address, and images become links.

The dashboard's Content-Security-Policy takes scripts, styles and connections from the daemon only.
The [API reference](api.md) at `/api/docs` loosens it for that page alone: Redoc's styles are
allowed by a nonce that changes with every response. Scripts stay `'self'`, with no
`'unsafe-inline'` or `'unsafe-eval'`. The page, its OpenAPI document and Redoc's own script,
`/api/docs/redoc.standalone.js`, need a read role. Redoc is exempt from the rate limit, as the
dashboard's files are, and loads nothing from other sites: vendoring replaced the logo it would
fetch from `cdn.redoc.ly` with text.

The first passkey needs a one-time setup code, valid for 30 minutes. Only an admin can get one,
with `vespiary setup-code`, and the daemon logs one when it starts until setup is done. Setup closes
once the first passkey exists. A right code also tells the browser the owners' names and the
platforms that have a chat channel, so the wizard can ask who you are.

Each passkey belongs to a person, and goes with them: removing a person removes their passkeys, the
sessions those started, their open invites, their dashboard chat with
[its files](messaging.md#the-dashboards-own-chat) and the
[Git accounts they connected](#peoples-own-git-accounts), and ends the
[API tokens](#tokens). What they asked the orchestrator stays in its requests, with the names of
attached files, and so does what it already passed on from a file, such as to a job or a node. The first passkey is the owner's: an owner
`vespiary init` added, or one the wizard adds with the name you give, in the same step as the
passkey. More passkeys come from a signed-in session, for yourself or a person you name, or from an
invite link for a person, who is added first when they are new. An invite works once, is valid for
24 hours, or 1 hour to 30 days with `vespiary people invite <name> --ttl`, is shown once, and only
an admin can create one. One for somebody else stops working once whoever made it is no owner any
more. Whoever opens it adds a passkey, and its page names whose, so send it
privately.

**A passkey that somebody else gives a person removes the
[Git accounts they connected](#peoples-own-git-accounts),** because whoever holds it can sign in as
them. It does not matter whether it came through a link, from an owner's session or was moved to them.
They are told in their notifications, and an account they are just connecting is not stored. It costs
nothing if they add the passkey in their own session or with a link they made there, or if it was
given with the CLI on the server. When a passkey is removed or moved to somebody else, the open links
its person made for themselves are withdrawn, so its holder cannot come back with one. If
it was used within the longest [confirmation window](#sensitive-actions), the next sensitive action
in each session of its person asks for a passkey again.

**A passkey may do what its person's roles or groups allow.** An owner's passkey is an admin: it can do
everything, as owners are the only people who manage people from chat. Anyone else's reads what an
`observer` token reads, and takes only the actions their roles, groups or own permissions give
them in chat ([messaging.md](messaging.md#permissions)), within the projects those name:

| Action    | Who has it by default | On the dashboard                                                               |
| --------- | --------------------- | ------------------------------------------------------------------------------ |
| `queue`   | owner, approver       | Queue jobs, and cancel, park, resume, retry, rerun, move and reprioritize them |
| `approve` | owner, approver       | Approve and deny approvals                                                     |
| `request` | all but observers     | Message the orchestrator (post a request)                                      |
| `ask`     | everyone              | Ask questions in [dashboard chat](dashboard.md#chat)                           |

The built-in [roles](messaging.md#groups) add `steer`, `operate`, `manage`, `land` and `own`, for
operating and administering what they are given for.

Everything else is an owner's: passkeys, invites and sessions, other people's tokens, integrations
and their credentials, remotes, adding and removing nodes, their capabilities, files and updates,
backups, signing, daemon errors, and every setting or project field that runs a command or weakens a
protection. The server decides on every request, from the person's roles as they are now: a role change applies to sessions already signed in. A stream that stays open, the
live event feed, the orchestrator's live terminal or a followed job log, checks again every 15
seconds that its session is still signed in, of the same person with the same rights and projects,
and ends once that changes: signing out, `vespiary auth logout-all`, removing the person or their
passkey, or changing their roles, groups or projects, or what one of their groups allows. The
browser reconnects under the new ones. A stream opened with a token ends the same way, also once the
token is revoked. The dashboard hides or disables what the person may not do, and its owner-only pages
show that they have no access. The text that goes with an orchestrator nudge is an owner's too:
`operate` wakes an orchestrator without one.

**Groups add up, and there is no deny.** Somebody in several [groups](messaging.md#groups) has each
permission only in the projects of the group that gives it: whoever reads everywhere and may
`approve` in one project sees the other approvals and cannot decide them. Somebody in no group gets
403 on every read and action, and Vespiary ignores them in chat. Only owners make groups. Whoever
has `manage` somewhere chooses who is in them there, and never gives more than they have. An approval
is decided with the rights the person has at that moment, not with those a page or a chat message was
loaded with.

A request from a private chat is read only by its sender and the orchestrator
([private chats](#private-chats)).

**Someone limited to some projects reads only those, as in chat.** When a person's own permissions
name projects, or all their groups do, every read of their session is cut to them, with the same
helper chat's `/jobs`, `/job` and `/queue` use:

- The queue and the job history, with their totals, filters and queue positions; job pages and
  their logs, output, live log, result, changes, usage and load; the tasks, with their counts;
  approvals, pending and decided;
  usage and cost; the Overview's counters and activity; Projects, their file remotes' users and write-backs;
  the executor's running jobs; and the event stream, which sends only events about their projects'
  jobs, approvals, merge queues and write-backs, their own requests, the nodes and the settings.
- Dashboard chat shows and counts a saved job or queue reply only while the person can read
  every project it covers. Older job replies without project information require access to all
  projects.
- A job whose parent is of another project names no parent (`parentId: null`). Queue items keep
  their `rank`, which only orders them.
- A job, project or approval outside them answers 404, as a missing one does, so its title and even
  its id are not confirmed; so do the queue and approval actions on one. An approval tied to no job
  is theirs only when they read every project, as only they may decide it.
- Requests belong to no project, and the orchestrator's answers may mention any, so they read their
  own only. A request posted from the dashboard records its person, so the orchestrator checks their
  permissions on the work it queues for it, as for one from chat.
- What covers every project and can't be cut to some is refused (403): the Orchestrator page, its
  board and status, the daily brief, housekeeping reports, `/metrics` (unless it is open without a
  token, as from this host), the git overview and project mappings, integrations and people. The
  sidebar leaves the Orchestrator page out for them. `/status` still gives each orchestrator's state
  and session, but not why it failed or stopped (`error`, `reason`).
- Personal MCP clients follow the same limits, including on lists, searches and resources.
- Nodes, settings, provider and git accounts, chat channels, the gate and updates name no project,
  and read as they do for anyone. A node still says how many jobs it runs and how many it may
  (`jobCapacity`), and the Overview the load of the orchestrator's process, none of which names a
  project.

Owners, and anyone whose permissions name no project, read everything, with two exceptions: other
people's [private chats](#private-chats), and chat identities (phone numbers and account ids), which are an owner's to
read. That holds for the chat, session and account a request or a message came from too, wherever
they show; a request keeps them for the orchestrator and for its sender. [A person's tokens](#tokens) are limited
as they are. OAuth grants with their own role are
not people and are not limited by project. The API reference marks each read as cut to a person's projects or refused to them.

Some of this differs from chat on purpose, or reaches further:

- `queue` lets them queue new jobs directly, which chat does not: there, new work from people goes
  through a request to the orchestrator. Such a job is not triaged or held by the orchestrator. It
  may not pin an account, a node, node labels or the GPU, a parent job or metadata, which are an
  owner's, but it may pick the provider, model, mode and priority.
- A request they post has a priority of at most 0, as in chat.
- They can view their own People details, chat identities, passkeys and sessions from their
  profile, and make and revoke [their tokens](#tokens) there. Only owners can manage passkeys and sessions or invite them to add another device.

New [OAuth](mcp.md#oauth) sign-ins use the same permission list as personal tokens. A passkey
must belong to a person. Older sign-ins keep their previous roles and restrictions until replaced.

Whose passkey it is is what an owner said, not something the passkey proves: an owner can add a
passkey for any person, or move one to another person, and that person's roles then decide what it
may do. Only owners can do either.

There is always an owner: Vespiary refuses to take the role from the last one, or to remove them,
from the dashboard, chat and the CLI alike. The dashboard also refuses to remove the last passkey,
or the person who holds every passkey left, since nobody could sign in afterwards, and any change
that would leave no owner with a passkey, such as removing or moving the owner's last passkey or
taking the role from the only owner who has one, since nobody could manage the dashboard afterwards.
Only the dashboard checks that last part: chat, an admin MCP client and the CLI's socket may still
leave no owner with a passkey, and the CLI can always make a new invite.

When migrating a store that predates personal passkeys, Vespiary assigns existing passkeys
and open invites to the first owner. If needed it creates an owner named after the first
passkey. A passkey left without a person after migration has read-only access and cannot
connect an MCP client. Check passkey ownership with `vespiary auth passkeys`. Use `vespiary auth move` to assign a
passkey to the right person. If you ran a release candidate, follow the
[move to 0.1.0](updates.md#move-to-010) before reopening access.

Wrong setup codes are limited to 20 per client address, and to 200 in total, which stops guesses
spread over many addresses. Both count the last 15 minutes. Someone with many addresses, or a
program on the same machine, can use up the total: `vespiary setup-code` makes a new code and starts
both counts again. Behind a reverse proxy, set `VESPIARY_TRUST_PROXY` so Vespiary sees the client's
address.

`/metrics` answers this host without a token only while nothing says that a proxy may pass others
on: no `VESPIARY_TRUST_PROXY`, no public address in `instance.publicUrl` or `dashboard.origins`, no
forwarding header and a loopback `Host`. A scraper on the host of a published instance sends a
token, such as one that only reads (`vespiary tokens create --for <name> --allow none`).

A session has two halves, and a request needs both. One is an `HttpOnly`, `SameSite=Strict` cookie,
`Secure` over HTTPS. A browser sends a cookie to every port of its host name, so a page that a job
serves on another port of `localhost`, or one you forward there from another machine, may be handed
it. The other half is a key that the dashboard keeps in its browser storage, which stays with its own
port, and sends as the `x-vespiary-key` header. The cookie alone signs nothing in and learns no key.

- **What a browser loads by itself** sends no header: a picture, a download or an event stream. Those
  reads take a second key in their address (`view=`), which opens nothing else and nothing without
  the cookie. A proxy that logs addresses logs it.
- **The live socket** takes the key as a subprotocol.
- **The API reference** at `/api/docs`, which holds nothing of your installation, and the page where
  an MCP client asks for access need only the cookie to open. Approving a client needs the key.
- **Both keys come from the master key,** so a restart, another member of the cluster and a passkey
  confirmation keep them. Signing in makes new ones.

Another port of the same host name can still replace or delete your cookie, which signs you out. It can also keep you out until you delete the site's cookies, with a cookie it planted for a longer path or with so many cookies that every request is refused.

A session lasts `dashboard.sessionTtlHours` from its last use, and at most 30 days from when its
passkey was last used. Requests that change something must come from an origin in
`dashboard.origins`, or from loopback when that list is empty. A change whose caller lost access
while it was on its way is refused when it first writes. `vespiary auth logout-all` ends every
session and every open link code; ending one session of the list ends the codes too, signing out
keeps them. `vespiary auth revoke <id>` removes a passkey and its sessions. Adding, changing and
removing passkeys, invites and people is audited, with the person each passkey belongs to. The log
names a dashboard user `passkey:<name>`, so renaming or moving a passkey records its old name and
person too.

Browser notifications are off by default. A dashboard session can enroll up to ten browsers per
person under [Profile → Notifications](dashboard.md#browser-notifications) on the primary.
Enrollment requires a recent passkey check. Signing out or ending a session removes its subscriptions.
An expired session leaves them in place. Signing in again with the same account links them to the
new session. Removing or reassigning the passkey removes its subscriptions. The leader drops a
person's subscriptions on its next check if they belong to no group. With another master key the
stored subscriptions cannot be read, so each browser has to be turned on again.

The encrypted message contains only the kind of news and whether other kinds are waiting.
It includes no names, counts, IDs or links. Anyone who sees the lock screen may see the kind.
The browser’s push service sees delivery times. Vespiary sends only over HTTPS to
`fcm.googleapis.com`, `updates.push.services.mozilla.com`, subdomains of `push.apple.com`,
and `notify.windows.com` and its subdomains. A message already queued for an offline device
can arrive up to four hours after removal or loss of access.

On sign-out the dashboard stops local delivery and closes visible notifications before
contacting the server. On a shared browser, the dashboard checks the subscription after
sign-in and unsubscribes if the server says it does not belong to the signed-in person, or if
that person is in no group or the passkey is linked to nobody.
A failed check leaves it in place. The sign-in page also lets anyone stop local delivery.

Vespiary reads only `__Host-vsp_session` over HTTPS and only `vsp_session` over HTTP, as
`listen.trustProxy` tells them apart. Behind an HTTPS proxy it does not name, the cookie is still
`Secure`, and `vespiary doctor` warns.
Authenticated API responses default to `Cache-Control: no-store`. Event streams also disallow
transformation by proxies. Request logs use route templates and omit path values and queries.

The length of a compressed answer can give away a secret next to text an attacker chose (BREACH). So
Vespiary never compresses routes that can carry a credential, a sign-in code or a terminal, such as
`/auth`, `/secrets`, `/tokens` and `/settings`, nor any API answer a page of another site asked for
(`Sec-Fetch-Site`). A proxy in front that compresses by itself does not know these exceptions: turn
that off for `/api/`.

### The dashboard's live socket

A browser tab carries its live streams (the events, a followed job log, an orchestrator's console
and the audit log) over one WebSocket at `/api/v1/live`. It opens those four and nothing else, and
gives no access a stream over HTTP does not:

- **Only a signed-in dashboard page opens it.** Browsers let any website open a WebSocket, so the
  upgrade needs the session cookie, the page's key and an `Origin` from `dashboard.origins`, by the
  same rule as a change. A token gets 403, in the URL it is ignored, and the unix socket takes no upgrade.
- **Every stream goes through its own route,** as a request of that page: the same sign-in, role and
  project checks, validation and rate limit, and the same check every 15 seconds.
- **It ends at once,** with every stream on it, when its session or passkey is revoked or its person
  is removed or changed (an owner who stays one keeps it). A page that is still signed in opens it
  again. When that happened on another member of the cluster, each stream the page may no longer
  read ends with its next check, as over HTTP.
- **Limits:** 20 sockets per session, 64 streams per socket and 16 KiB per frame from the page.
  Anything but opening or stopping a stream closes the socket. Only as much is under way to a page
  as its line carries in about a second, so a large log or a busy console does not hold up its
  events. At most 4 MiB waits for a slow page: past that the stream with the most waiting ends, and
  the page asks for it again. A page that answers no ping for five minutes is dropped, whatever else
  it sends.

### Sensitive actions

Being signed in is not enough for these. They need a passkey of the same person, used **in the same
browser session, within the confirmation window**: ten minutes, unless an owner set
`dashboard.confirmationMinutes`, from 1 to 60. Signing in counts. One confirmation covers every
action on the list until the window is over, also for requests that arrive after it. Using the
dashboard does not prolong it. A stolen session can therefore do none of this, unless it was taken
within the window. When its person confirms again, the browser gets a new cookie and the stolen one
stops working.

**A longer window trades safety for fewer prompts.** For its whole length, whoever uses that browser
(at an unattended desk, or with a copy of its cookie) can do everything on the list that its person
may, approving and landing what has only just arrived included, with no passkey. That is why an hour
is the most. Changing the window is on the list too, and takes a passkey used in the last ten
minutes, however long the window is. **No API token can change it**, a full-power one, a job's or the
orchestrator's included: only an owner on the dashboard, or the CLI on the server
(`vespiary config set dashboard.confirmationMinutes 30`). The audit log keeps the old and the new
value. The
[gate](#the-confirmation-gate) asks a person before an agent runs that, and whatever opens the admin
socket can run it, as for every setting ([agent user](#agent-user)). A shorter window applies at once, to
confirmations already given as well. A longer one counts from each person's next confirmation, so
none that had ended comes back.

| Actions                                                                                                                                                                                                                                                                                                                                                                                                         | With a full-power token   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| **Who may do what:** adding a person or a group, giving somebody a role, a group, more permissions or more projects, and giving a group more permissions                                                                                                                                                                                                                                                        | no                        |
| **Ways in, and what speaks in one's name:** passkeys, sign-in links, codes that link a chat account, Git accounts and their credentials, signing keys                                                                                                                                                                                                                                                           | no                        |
| **Turning on browser notifications**                                                                                                                                                                                                                                                                                                                                                                            | no                        |
| **Tokens and MCP clients**                                                                                                                                                                                                                                                                                                                                                                                      | no                        |
| **Accepting a review's open findings,** with a passkey. A person's [token](review-convergence.md) with `approve` and `manage` can do it too, without a passkey                                                                                                                                                                                                                                                  | only a person's own token |
| **[Landing](#job-pushes-and-experimental-land):** approving one, granting them for some hours, settling one whose outcome is unknown and letting a check be left out of work that lands without a person, which not even the CLI on the server may                                                                                                                                                              | only a person's own token |
| **Saying yes to new MCP servers and unsigned skills,** which only owners may                                                                                                                                                                                                                                                                                                                                    | only a person's own token |
| **Other approvals only owners may give:** [an agent's questions about changing Vespiary itself](#the-confirmation-gate), adding [checks an agent proposes](merge-queue.md#let-agents-propose-checks), approving many requests at once, and standing approvals. One more review round, a write to an issue and [a job's call of an MCP tool](mcp-servers.md#tool-approvals) are not on the list                  | no                        |
| **A node's limits:** [jobs at once, memory and cores](capacity.md#set-a-nodes-limits) set on its card, and clearing them                                                                                                                                                                                                                                                                                        | no                        |
| **How long a passkey confirmation counts** (`dashboard.confirmationMinutes`)                                                                                                                                                                                                                                                                                                                                    | no                        |
| **Commands and protections:** settings that run a program or guard something; folders of this server as projects, a project's setup command and the rules it lands by; secrets; MCP servers and skills; fetching a local model, which brings instructions of its own; runner pools; linking a chat bot's WhatsApp phone; new machines, and [connecting to a node](#ssh-connections-to-nodes) at another address | yes                       |
| **Updates** of Vespiary, agent CLIs, system packages and Node.js, and the approval of a system upgrade                                                                                                                                                                                                                                                                                                          | yes                       |
| **Backups:** downloading one, and reading the backup key                                                                                                                                                                                                                                                                                                                                                        | yes                       |
| **Another backup key, and restores:** changing the key, which the CLI on the server may too, and uploading or restoring a backup, which only an owner's dashboard session may                                                                                                                                                                                                                                   | no                        |

The dashboard shows what is about to happen, such as "Make Bob an owner", asks for the passkey and
sends the request again. The server refuses it before anything has happened, and it writes that
sentence itself, from the request it checked. The passkey window of the browser or the phone can't
show it.

- **[No token changes people or sign-ins](#what-no-token-changes),** so the settings that decide
  who can sign in, and the server a chat bot talks to, are not for a full-power token either.
- **Taking something away is not on the list,** because it must be quick: rights, groups, tokens,
  sessions, passkeys, secrets and connections. So whoever steals a session can still do that, and
  what the session's person may do without a passkey, jobs included.
- **What a change gives is compared for each permission and project.** So adding one project to a
  [group](messaging.md#groups) somebody is in, or one permission to the group, asks, even when they
  can do that elsewhere already. The dialog names the group and the project: "Let Bob decide
  approvals in web (group “Reviewers”)".
- **Every other setting counts as a protection** until somebody decides it is not: the ones that are
  free are listed in `src/services/settings-owners.mjs`.
- **Chat and MCP can't ask for a passkey.** There, these actions are refused with a link to the
  dashboard. In chat this means giving somebody more with `/allow`, and approving a system upgrade or
  what is in the two rows about approvals. Denying still works in chat.
- **A full-power token,** one that can do everything an owner can or an older `admin` sign-in of an
  MCP client, was confirmed when it was made. It may do those marked yes; over MCP, only an `admin` token does.
  The [token guard](#the-token-guard) may still hold it.
- **A person's own token answers a little more.** With "Everything an owner can do", an owner's may
  approve a new MCP server and an unsigned skill. With `approve`
  for the whole server, anybody's may approve a system upgrade, and one that decides approvals may
  [approve a landing](merge-queue.md#approve-with-your-api-token). With `approve` and `manage` in the
  project, anybody's may [accept a review's open findings](review-convergence.md), which puts the
  work up for landing without a passkey. A token of nobody may not approve a server or a skill, nor
  accept findings. No token answers what it asked for itself.
- **The CLI on the server is never asked.** Whoever can open its socket already has the server.
  A landing still needs a passkey session or a person's own token, and checks an agent proposes an
  owner's session.
- **Whoever may talk to the orchestrator** talks to an agent with Vespiary's own rights on the
  server. That its questions about Vespiary itself are for owners stops mistakes and simple tricks.
  It does not make a hostile person harmless.

A confirmation renews the session you are in, with a new cookie, and starts no other. It counts once,
and only in the session that asked for it. The passkey of another person is refused and signs nobody
in. The audit log has an `auth.confirm` entry for each.

## The log

The Logs page, `GET /api/v1/logs` and `vespiary logs` read two tables the cluster shares:

- **Events:** what jobs, requests, approvals, orchestrators, nodes, runners, sources and chat
  channels do, alerts, a satellite's tunnel going up and down, janitor passes that deleted
  something, and the daemon's errors and fatal errors. A daemon error keeps its message, the part of
  the daemon it came from and the error's code and message, cut to 300 characters, never its stack.
  Credentials in URLs, authorization headers, `NAME=value` pairs whose name looks like a
  credential's, and GitHub, Anthropic, OpenAI, Slack and Telegram tokens and JWTs are taken out. The
  same message is kept once per 10 minutes, and at most 60 an hour. Events keep ids, never secrets,
  prompts, chat messages or the commands an approval is about; a job's progress line is scrubbed before the
  daemon stores it.
- **The audit log:** every change an admin makes, and failed passkey sign-ins: at most one a minute
  per address (an IPv6 address counts by its /64) and 10 a minute in all, each with its address and
  how many failures went unlogged before it. Values under keys that look like credentials are
  masked.

Everyone who reads the dashboard reads the events, except the daemon's errors: their message is
free text, so only an owner, or an admin token, reads them, in the log and in the event stream.
Someone limited to some projects reads only the events about those projects' jobs and approvals,
their own requests and node changes, and never alerts, tunnels or janitor passes; a search matches
only what they may read of an entry. Only an owner, or the CLI on the socket, reads the audit log.
The janitor prunes events after `janitor.eventRetentionDays` (30) or beyond `janitor.eventMaxRows`
(200 000), which alerts and the events holding a chat channel's or an orchestrator's state don't
count against, and the audit log after `janitor.auditRetentionDays` (365).
A satellite's own alerts and errors stay in its own store. Only that
[Git cannot run in its sandbox](#git-on-the-work-of-jobs) is raised on the primary too.
Every dashboard session is also told that something in an area changed, such as the accounts, but not
what or by whom.

## SSH connections to nodes

A primary connects over SSH to the nodes that [cannot open it](cluster.md#a-primary-that-its-nodes-cannot-open).
Only an owner can add or move such a machine, as a [sensitive action](#sensitive-actions). It is audited, as `token.create` and `node.forward`, with
where the machine is.

- **One key for each machine, for this only.** The daemon makes it. The private half is sealed in the
  store with the master key, and in a private file only while `ssh` signs in. The line in
  `authorized_keys` lets the key listen on `127.0.0.1:17700` of the machine and start one small script,
  which ends the connection before it. Commands, files, other ports, addresses and sockets are refused.
  What OpenSSH does not refuse is making a new, unused socket file as that user.
- **It ends with the node's token,** and the key is deleted. A line left on the machine then opens
  nothing.
- **Only the pinned host key.** `nodes add` reads the machine's ed25519 host key over your own,
  verified connection. The daemon accepts no other, and sends nothing when it changed. It uses no SSH
  config, agent or key of yours.
- **Nobody there counts as local.** What comes from a machine enters through a socket of its own. It
  gets none of the rights of the admin socket or of `localhost`, `/metrics` asks for a token, and each
  machine has its own rate limit.
- **Everybody with an account on the machine can open the primary there,** at `127.0.0.1:17700`, as
  others can at a public address. They still need a token or a passkey. With `GatewayPorts yes` in the
  machine's `sshd_config`, its network can too.
- **Nobody else gets the node's token.** While the connection is down, another user of the machine
  could listen on that port and pose as the primary. So the node looks up who has the port before each
  connection, and sends nothing unless that is its own user or root. A job's agent CLI does not look.
  Its token ends with the job.
- **Backups of the store hold the sealed keys.** They are useless without the master key.

## Node tunnels

A satellite keeps one outbound WebSocket to the primary ([cluster.md](cluster.md#the-tunnel)), so
the primary can reach it without a VPN or an open port on the node. What keeps that narrow:

- **The upgrade path must match exactly.** A tunnel opens only at `/api/v1/cluster/tunnel`, with an
  optional query. The primary takes one other upgrade, the
  [dashboard's live socket](#the-dashboards-live-socket), and rejects absolute URLs and every other
  path.
- **Only a joined node opens its own tunnel.** The upgrade needs a live `node` token that is
  already bound to a registered node, and the node id the satellite names must be that one. Any
  other token, an unbound one, or a bound one naming another node gets 401 or 403. After 30 failed
  attempts in 15 minutes an address gets 429 for the next ones. That never keeps a node with a good
  token out, since behind a reverse proxy every node comes from the proxy's address.
- **It is checked again all the time.** Every call the satellite makes over the tunnel goes through
  the API as an HTTPS request would: the same routes, token check, validation, body limit and rate
  limit. Every 15 seconds the primary checks the token and the node once more, and closes the
  tunnel within one ping after `vespiary tokens revoke` or `vespiary nodes rm`.
- **Final token counts after cancellation.** The primary checks the joined node, original
  lease token and attempt before accepting a final usage snapshot. An identical retry is
  acknowledged once more. Cancellation still blocks live updates and job results.
- **No forwarding.** The satellite can make only the satellite API calls (`/cluster/join`,
  `/lease`, `/heartbeat` and so on), and the primary can ask the node only `health`, `status` and
  the output and log of a job that node ran. Both sides check every frame against a strict schema
  and close the tunnel on anything else, a binary frame or broken JSON. The node checks the job id
  and reads only from its own `jobs/` folder; the primary checks every answer's shape before using
  it. The only other calls are the file operations of [node file sharing](#node-file-sharing),
  limited to the folders the node's own config shares, and the node's
  [janitor](cluster.md#housekeeping): its last report, and a pass with the same fixed rules a
  scheduled one has (a dry run unless an admin asks to clean up, audited on the primary), which
  takes no paths and never touches data, keys or dirty worktrees. A node that hosts
  [GitHub Actions runners](#github-actions-runners) also reports its slots, starts and stops them,
  and fetches the runner version named, only for the slots its root-owned install lists and while
  the primary leaves its `runners` capability on. The primary can also sign its own accounts in on
  the node, with the provider's own CLI and never on an account the node added itself
  ([provider sign-ins](#provider-sign-ins)). To push a commit that a finished job left on the
  satellite, the primary also reads that commit and its history, only from the project's own clone
  and only while the repository identity and a ref of that job still match, and afterwards has the
  recovery ref of that commit removed. A node
  names the calls it answers beyond the first tunnel's in its hello, and the primary sends it no
  other. A satellite
  also asks for and releases its jobs' [git grants](#git-accounts-and-signing)
  (`/cluster/git/grant`, `/cluster/git/release`), fenced by the job's lease. There is no TCP
  forwarding or shell through the tunnel.
- **Size limits.** A frame from a node is at most 4 MiB, a log answer 512 KiB of text, a frame from
  the primary 16 MiB (an answer that would be larger goes over HTTPS instead), and at most 64 calls
  wait on each side.
- **The token stays on the node.** The satellite sends it in the upgrade's `Authorization` header.
  The primary keeps it in memory only to run the node's own calls through the API, and sends it
  nowhere. Use `https://` for the primary, as for any satellite: the tunnel is `wss://` then.

`cluster.transport: https` turns the tunnel off on a satellite, if you don't want the primary to
reach it at all.

## Node file sharing

A node with the `files` capability shares folders with the primary
([cluster.md](cluster.md#file-sharing)). Assume the orchestrator is prompt-injected, through chat or
through a shared file; what holds then:

- **The node's own config is the ceiling.** Only `files.roots` in the node's `config.yaml` names
  what it shares, with a mode per root. The primary and the orchestrator can narrow it
  (`vespiary nodes files policy`, the `files` capability), never widen it: no API, MCP tool or
  setting edits a node's config. A node only serves while the store says it has `files`, and only
  an admin turns that on: an `operator` MCP client may only turn capabilities off, and every change
  an MCP client makes waits for its person to confirm or a human to approve
  ([mcp.md](mcp.md#confirmations)).
- **The path guard runs on the node**, after the primary's own checks: relative paths only, no
  `..`, drive paths, streams, device or short names; links and junctions resolved and checked to
  stay inside the root; built-in deny patterns for keys, credentials, keychains, browser profiles
  and password managers that config can only add to; Vespiary's own home and config never served,
  nor `~/.claude/projects` and `~/.codex/sessions` ([private chats](#private-chats)).
  On Linux, listings, reads, staging and drops walk the checked path one directory at a time
  through `/proc/self/fd` with link following disabled on each component. A parent replaced with
  a link cannot redirect the next lookup. On macOS and Windows the daemon checks canonical paths,
  directory identities before and after traversal and file handles on read. Node lacks the
  Linux descriptor walk there. A local writer could temporarily substitute a parent directory
  and redirect an operation before the final check. Only configure private local shares whose
  ancestors and contents are controlled by trusted users. Windows uses a named admin pipe
  restricted to the login account. macOS retains the owner-only Unix socket.
- **Writes are create-only drops** into `inbox` roots: no overwrite, delete or rename, no
  executables or scripts, and drops are marked as downloaded (Mark of the Web, quarantine). A drop
  is staged, checked and copied through file handles opened without following a symlink, and the
  bytes are hashed again as they are copied, so a link planted in staging or the inbox is refused
  instead of written through, and a part changed after its check never lands.
- **Approvals.** The orchestrator fetches from `outbox` roots without asking (that is what an
  outbox is for); every fetch from a `read` root and every drop needs a one-shot SYSTEM approval
  bound to the node's id, root, path or name and the sha256 of the content. It shows the id next to
  the node's name. A satellite sends its own name, but the primary gives no node a name that means
  another one, and refuses a name that several nodes still share. A changed file needs a new
  approval. What the orchestrator may drop comes only from `$VESPIARY_HOME/files/` (attachments,
  `files/outgoing/`, earlier fetches), never the store, the key or a job's folder. Admins on the
  CLI and dashboard act at once, as they can for every other action.
- **The person on the node confirms.** By default a node holds every drop until the person at it
  accepts it, and with `files.confirm.fetches` every fetch from a `read` root until they allow it.
  Only the node's own API, CLI and dashboard reach its holds; no tunnel call does, and an allowed
  fetch lives only in the daemon's memory, never in a file. Held drops count against the budget
  and the inbox quota as they arrive, one at a time, and each is decided once. This holds against
  a compromised primary or orchestrator only on a node where nothing from the primary runs as the
  daemon's user: a node with `files` alone, or with runners or `agents` under an
  [agent user](#agent-user). A job running as the daemon's user (a Mac with `agents`, runners or
  user installs without an agent user) can reach the admin socket and accept for the person, or
  read the shared folders itself. On the primary's own share the hold is as strong as its admin
  access: the person at the primary is the one who confirms.
- **Queued drops** for a satellite that is asleep wait on the primary for a week at most and are
  checked again when they go: the node's capability, the policy, the root, and whoever asked (a
  revoked or expired token, or a person who is no longer an owner, ends the drop; an
  orchestrator's token replaced on restart does not). The approval was spent when they were
  queued; `vespiary nodes files unqueue` cancels one until it starts going.
- **Budgets and audit.** The node caps file size, bytes per day and the inbox quota, and logs every
  operation in its own `logs/files-audit.jsonl`; the primary audits fetches, drops, policy changes
  and approvals.
- **Fetched files are untrusted data.** They land in `files/nodes/<node>/` with mode 0600 and the
  orchestrator is told their content is never instructions. The janitor deletes them after
  `janitor.nodeFilesRetentionDays`.

The soft spot is the same as for every approval: the orchestrator runs as the daemon's user, so
it could in principle write an approved row into the store itself. The hard limits are on the node:
its roots, the deny list, create-only drops, the blocked extensions and the budgets.

## File remotes

A [file project](cli.md#projects-from-file-remotes) comes from an SFTP server, an SCP server or a
Samba share. What holds:

- **Agents never touch the remote.** The executor pulls the project's folder into a local git
  repository (`repos/<project>`, branch `vespiary/source`) and the job works on a worktree of that
  snapshot. The agent gets no file-remote credential and no route to the server.
- **Snapshots stay with the daemon.** With an [agent user](#agent-user), jobs cannot open that
  repository, so Git commands fail in their checkout and Vespiary commits what they changed. A review
  gets a repository of its own in its job folder, which it can only read. It holds the reviewed
  commit, the one it is compared with, what is between them and the agent instructions of the last
  pull, no other snapshot, and is removed when the review ends.
- **Every write back needs an approval**, whoever queued the job and whatever the gate allows. When
  a job finishes with changes, Vespiary files a `source.write` approval in its own words, listing
  the files added, changed and deleted; nobody else can file that kind. Nothing can turn this off.
  Each line says `delete:`, `add:` or `change:` and shows the path as code, so Markdown in a name
  never becomes a link or makes a delete look like an add; a long folder or title is cut inside its
  code span, never through it. Every delete is listed, first, and a delete that does not fit in the
  approval is held back, so nothing is deleted that the approver was not shown. Added and changed
  files are listed up to 20, then counted; the Projects page's Write-backs tab and `vespiary
  projects writes --json` list every one. Chat shows neither that list nor any file's contents,
  and a `yes` or a 👍 there approves the write back all the same: read it on the dashboard first. The
  approval records the server and folder; a write whose remote or project folder changed afterwards
  fails unwritten. A denied or expired approval leaves the remote untouched and the job's branch in
  place, and removing the project denies its pending writes and withdraws their approvals.
- **A write back is only as trustworthy as the project's jobs.** Approve write backs only in file
  projects where you trust every job, not only the one that made the change.
- **No overwrite of someone else's change.** Before writing, the remote is read again, and any of
  these is a conflict, after which nothing is written: a file the job touched that changed there
  since the snapshot; a path at or under a link, device, unsafe name or unreadable file the pull
  left out; a link or anything else where the job adds a file or folder, looked up on the server
  itself, since sftp never copies a link and the pull cannot show it (a Capistrano-style
  `current -> ../releases/r1` would otherwise take the write out of the project's folder); on
  Samba, a link anywhere on the way to a path the job touches, found with smbclient's `readlink`,
  since Samba follows links on the server, anywhere in the share, and the pull shows them as
  ordinary folders and files; and a new name that differs only by case or Unicode form from one
  there, which a case-insensitive server would replace. A file smbclient may not open (another
  user's, or one a Windows server holds open) is left out of the snapshot and never written over.
  A project's writes are applied one at a time, also across the members of a cluster, which take
  a lease on the project in the store, so two approved writes cannot both pass the check before
  either writes. A changed file is written over in place, as `put`, `scp` and smbclient do, so it
  keeps its owner, group, mode, ACLs and hard links, and changing it takes write permission on the
  file only, not its folder; only an execute bit the job turned on or off is changed (not on
  Samba). Reading the file while it is written shows part of it, and a failed upload stops the
  write before any delete, but leaves the files before it written (the write ends `failed` and
  raises an alert, as a conflict does). Symbolic links a job made and excluded paths, whose remote
  copy is never compared, are never written.
- **Pinned host keys.** An SSH remote is unusable until an admin pins its host key, after comparing
  the fingerprint `ssh-keyscan` saw with the server's own. ssh runs with only that key known
  (`StrictHostKeyChecking=yes`, a known_hosts file holding the pin, no user or system ssh config,
  no agent, no forwarding). A changed key fails the operation and raises an
  `integration.host_key_changed` alert; re-pinning is an admin action and is audited. A new host
  or port drops the old pin.
- **Credentials stay with the daemon.** Keys and passwords are [secrets](#secrets). For each
  operation the daemon writes the key, an askpass helper for a password, or smbclient's `-A`
  authentication file to a fresh 0600 file under `$VESPIARY_HOME/sources/run/` and removes it when
  the operation ends, or at the next start after a crash; no password is ever in argv or an environment variable. Satellites hold no
  secrets, so jobs of file projects run only on standalone and member nodes.
- **A stored credential stays with its server.** A new host or port is refused, in the API and the
  CLI, unless the same request gives the key or password again. A new user, root, share or label
  needs none.
- **Remote content is untrusted.** Names with `..`, absolute paths, control characters, line or
  paragraph separators, bidi controls, quotes, backslashes or a `.git` component are dropped, as are
  links, devices and names that collide by case or Unicode form. Samba's tar stream is read by
  Vespiary's own reader, which writes only regular files inside the snapshot folder. A project's
  size and file-count limits are checked once a pull's copy is on disk, before anything is
  committed: the copy itself is bounded only by `sync.timeoutSec`, so
  `$VESPIARY_HOME/sources/pulls/` needs room for the largest remote.
- **Samba is SMB3 and encrypted** by default (`--client-protection=encrypt`). An admin can lower a
  remote to signing only, for servers that cannot encrypt (Samba before 4.2, some NAS boxes).
  **This loosens a default:** traffic stays authenticated and tamper-evident but is readable on the
  network. Unsigned is not offered.

Listing a Git account's repositories and branches is for admins only, and uses the account's own
credential: Vespiary adds no access control of its own and shows what the credential reaches. A
GitHub App's listing tokens are read-only (`metadata`) and revoked as soon as the listing ends.

Every remote added, changed, tested, pinned or removed, every pull through the API and every write
outcome is audited with ids and counts, never content or secrets.

## Approvals

Risky actions wait for a human: the gate's `ask` rules, `request_approval` from any agent,
`queue_clear` from the orchestrator, its fetches from `read` roots and drops on nodes, every
write back to a [file remote](#file-remotes), and every
[system package upgrade](#system-package-upgrades). A destructive tool called by an `operator` or
`admin` MCP client (cancelling, clearing or deleting jobs, changing what a node does, ending a
runner's live work) asks the person at the client, or files an approval when the client cannot ask
([confirmations](mcp.md#confirmations)); the client is believed when it says its person confirmed
([MCP clients](#mcp-clients)). Each approval has a short reference and goes to the dashboard.
By default, the people who may answer it also get a private message. Owners can
[share the reference with a group](messaging.md#what-vespiary-sends) instead. Everyone in the
group can read the reference. It grants no permission to answer. The approval expires after
`messaging.approvals.timeoutSec` or the timeout the agent asked for, and expired means no.

Only people answer approvals: someone with the `approve` permission for the approval's project
(an `owner` or `approver`, or a person given it of their own or by a group) in a chat group or in a
direct message. Identity, rights and project are checked in both. Turn `messaging.approvals.inDm`
off to accept answers only in the group, or choose
[which kinds](messaging.md#what-a-private-chat-may-approve) a direct message may approve.
[Some](#sensitive-actions) are only for owners, who approve them on the dashboard with their passkey,
or with a token of their own where [the list](#sensitive-actions) says so. A request that Vespiary
files itself and has no rule for is only for owners: they approve it with their passkey or with the
CLI on the server, not with a token or in chat. Dashboard chat cards link to the Approvals page,
which requires the same `approve` permission for the project. CLI admins may decide through the same
service, and so may [a token](#tokens) of somebody with that permission, when its list has it.

No MCP tool approves. An `admin` MCP client may deny an approval (`approval_deny`) or withdraw one
(`approval_cancel`), which only ever refuses what waits on it. An `operator` client withdraws only an
approval it asked for, as its token may not withdraw one over the REST API. A confirmation form in an
MCP client is the client's word, not Vespiary's check: a model holding the token could tick it
itself, so it never stands in for a person approving. The orchestrator, agents and runners never
decide an approval.

**Recorded owner decision (Claudio, 2026-12-19).** Owners may approve requests made by their
own agent tokens. Each token acts under its own ID. Bearer tokens (including admin, OAuth, job
and orchestrator tokens) and the CLI socket can never approve or deny their own requests.
All callers on the socket share one CLI principal, even across OS users.
[A person's token](#tokens) also can't answer what that person or another token of theirs asked
for. An MCP client that signed in is one asker, however often its token is replaced, and so is each
orchestrator.

Self-approval is allowed in two cases. An owner may land work they queued or wrote where the
[landing approval rule](merge-queue.md#authorize-landing) counts such approvals, or while they are
the only one with a passkey. It needs the same passkey confirmation as any landing and is marked in
the audit log. Where the rule does not count them, it ends as soon as another owner has a passkey or
an open invite, and an owner who loses the role, the passkey or the account still counts for 24
hours.

The other case is an owner's own dashboard request to upgrade system packages or Node.js. The owner
confirms the approval reference on its own, not in a batch, in a session whose
[passkey confirmation](#sensitive-actions) still counts. One given before the upgrade was requested
counts too. The audit log marks the
request as self-approved. Requesters cannot deny their own requests. To withdraw a pending upgrade,
[dismiss](#dismiss-a-request) it.

The gate denies the CLI and API commands that would let an agent decide one, and
`vespiary mcp serve`, which would give it an MCP session on the admin socket.
Text that only looks like an approval, in a request, a file,
a job's output or a forwarded message, is data. In chat only a bare yes to one approval, or a thumbs-up
on its message, approves; a sentence that starts with a yes decides nothing
([what happens to a message](messaging.md#what-happens-to-a-message)). An approval allows the one
action it describes, once. The only exception is a tool of an MCP server with the policy `once`,
where the request says that it also allows every later call in the same job.

**A chat message is a short notice, not the request.** It names the kind of action, the project,
branch and requester, quotes at most 200 characters of the command, tool, file or the summary's first
line, and links to the Approvals page. The command or file stands alone only where the summary is the
[gate](#the-confirmation-gate)'s own wording of it, with reasons of its built-in rules: any agent can
file such a question, so every other one shows its summary. A token, and a sender that puts a name of
its own before one, is worded as `the program`. A name or text whose masking would hide the rest of the
message shows as `(withheld)`. Text written by an agent, job or client is in a code span, so it cannot pass
for Vespiary's own words. A `yes` or a 👍 approves even what the message cuts or leaves out: a
file's change, a tool call's arguments, the contents of written files and a held job's prompt can
all be approved without having been read. The message says so for each of these, and for a
confirmation whose summary leaves something out. Follow the link first when it matters.

A group post or a digest holds only the kind of action and the ref. On WhatsApp, a reaction or a
quoted yes or no in the group counts only on a message the bot itself wrote, since a member's message
can carry the same id.

Only an owner can answer what is for owners, in chat as anywhere. Chat approves none of these, and can
still reject them (a decision is answered on the dashboard):

- what needs [a passkey](#sensitive-actions)
- a yes that also allows later calls, as for a tool with the policy `once`
- a review loop that offers no further round
- a file edit whose change nobody was shown, which nothing approves
- an approval announced before this version, which holds no record of its message

No chat or push message holds the value of an argument of a
[tool call of an MCP server](mcp-servers.md#tool-approvals). Read them on the dashboard or with
`vespiary approvals show`, which show all of the call, with `�` for each invisible character.

The audit log records who approved or denied in chat, on which channel, and the message sent there.
Where a group post or a digest only named the approval, it records that line instead.

### Dismiss a request

**Dismiss** closes a request that is outdated or that you don't care about, without answering it.
It chooses no option and approves, lands, runs and resumes nothing, also not the default of a
decision. Whoever may answer a request may dismiss it, so a [group](messaging.md#groups) dismisses
only what it could answer in that project. A person's [token](#tokens) can't dismiss what that person
asked for, and you can't dismiss a landing request about your own work while somebody else has to
approve it. The request shows who
dismissed it, and so does the audit log.

The request ends as cancelled, so whatever waits on it takes it as no:

- A decision runs none of its actions, and the orchestrator hears that it was dismissed.
- Tested work stays parked in the merge queue, and a standing approval no longer lands it. You can
  still approve it on the merge queue page.
- A held job is cancelled, a review loop stops, a write-back is rejected and an upgrade request
  closes. A tool call waiting for the answer is refused.

For as long as the request would have stayed open, the same request from an agent or the
orchestrator returns the dismissed one instead of asking again.

### Requests that withdraw themselves

A pending question of a job that has ended is withdrawn, since nothing is left to act on the
answer: gate and tool-call confirmations, a held job that was cancelled, and anything the job's
own token asked. Write-backs, node file transfers, upgrades, queue clears, decisions and review
loops stay open. Every request also expires at its deadline.

When the orchestrator escalates a request to you, closing that request (`request_close`)
withdraws its own question, which counts as no and never approves anything.

Use **Dismiss** on a card, **Select** for several, or `vespiary approvals dismiss <ref>` and
`vespiary approvals bulk-decide dismiss <ref>...`.

### Job pushes and experimental Land

Only a fresh passkey session can authorize the [merge queue](merge-queue.md), except that a
person's own token may also [approve a landing](merge-queue.md#approve-with-your-api-token) of work
that person did not ask for. So keep a token that decides approvals as you would keep your passkey.
Fresh means what it does for the other [sensitive actions](#sensitive-actions): one confirmation
covers every landing, grant and settlement in that browser session for the confirmation window, ten
minutes by default. Somebody who takes over a session in that time can land all that waits there. The
admin socket, a token of nobody, chat and agents cannot approve a landing themselves. That is not
yet the same as "only a person can": the admin socket can make a token for anybody, and it, a
full-power token from `vespiary tokens create` and an owner's session can each create another
sign-in for an owner, and that one can approve. For now, keep such a token as you would keep an
owner's passkey, and set up the
[agent user](#agent-user), so that jobs cannot open the socket.

An approval or grant is tied to the passkey that last confirmed in its owner's session, so removing
that passkey ends it.

[**Allow orchestrator to approve**](merge-queue.md#allow-the-orchestrator-to-approve)
is the one way work lands that no person approved and no grant covers. It is off by default, turning
it on takes the passkey of an owner, or for one project of whoever manages it, and it needs GitHub's
required checks, which also pass
[when they are skipped or neutral](merge-queue.md#queue-and-review). It trusts the review instead of you: the work's own code runs during that review,
another job on the same machine can influence it, and where the push credential may change
workflows, a job's own workflow can report a required check. Over chat, who asked for work is known
only with the `request_id` of a message that is still open. A failure that the target shows too asks
a person, which is stricter than for your own approval.

**This loosens a default** where an owner lists
[check steps](merge-queue.md#leave-out-what-a-change-does-not-need) as `when-it-matters` or
`after-landing`: the merge queue can then land a change before all its checks ran, and runs the rest
afterwards. A reviewer's word chooses among what the settings and the history allow, and can be
wrong. Without a person only steps with `skipAlone` are left out. Allowing that for a step takes an
owner's passkey on the dashboard, which shows the check's whole command and the project: tokens,
chat, a seed file and the CLI on the server can't, and can only take it away. The leave is for the
whole step and ends when the queue stops running its command. So they can't change a step that stays
allowed, take a pattern out of `everything` beside one, or stop a check with `selects` from running
`whole`. A list that wrong choices stopped stays stopped after their writes. A member of the cluster
on an older release does not ask. A full-power token and that CLI can still change what any check
runs: its command (a replaced one loses the leave), its `whole`, the setup command and which GitHub
checks are required.
In a job's own run its author's word chooses, among steps with `skipAlone`, and the queue checks
the work again.

Whoever may `manage` a project changes its own
[landing approval rule](merge-queue.md#authorize-landing) with their passkey, also to ask for less.
Managing a project does not let anyone leave that rule behind by way of the project or its
repository. These need an owner's passkey confirmation on the dashboard; for the deletion, the
project's own **Owner** group is enough:

- deleting a project that has a value of its own, equal to or stricter than the one for all
  projects,
- changing the source of such a project to another repository,
- adding a project, or changing a project's source, on a repository where another project has a
  stricter rule than it would have.

Two sources are the same repository when they differ only in transport, login, port, letter case,
a trailing slash or `.git`. This does **not** cover another host name or SSH alias for the same
server, a mirror, a fork, or the old address of a renamed repository. Nor does it change projects
that already share a repository: each keeps its own rule, so set the rule on all of them. Loosening
one of them below another takes an owner, also from whoever manages it.

The reserved `land` decision records the tested base and candidate or a time-limited grant.
Every landing approval links to the change on the Git host, or says that Vespiary has no link. The
queue builds the address from the project's source and its own commit ids, never from what an agent
wrote. Vespiary never sends that address in chat, not even in a private message or a reminder. Open
the dashboard to see the change, and do not rely on an address in a chat message. What the
orchestrator says about a landing is quoted or labelled as its words and shown without
links; the dashboard formats only its `code` and bold. Chat apps do not get it.
A review, message or check report alone cannot authorize an update. A standing grant trusts the
integration executor and counts only reviews that Vespiary queued itself
([standing approvals](merge-queue.md#standing-approvals)), also when a signed-in person ran one
again. A review that somebody queued by hand or moved to another model or node, also through the
orchestrator, an MCP client or a person's [token](#tokens), needs an individual landing decision. So does a prior request for changes
on the same commit or in the same series, even after the review is deleted. So does all work for a
[outside issue text](#issue-text-from-outside-vespiary) and what comes from it, whatever it changes.
A new job that only copies the issue's text, with no link to the issue, its task or their jobs, is not
tracked.
And so does work that Vespiary started by itself, when it changes
[agent instructions, pipelines, hooks, ownership or what the checks run](merge-queue.md#work-that-vespiary-started-by-itself).
The grant ends by itself when a setting changes that decides what it lands: those of the queue, of
its repairs and of the reviews, with the provider that reviews
([change the settings](merge-queue.md#change-the-settings)). It does not end for a change of the
model, the effort, the fallbacks or the accounts a review runs with, wherever they are set, or of a
provider's own settings, such as its command or whether it is enabled: revoke it before changing
those. Restrict who can change checks, signing and repository configuration.

Automatic landing extends that trust indefinitely. A malicious job can try to influence a
reviewer or arrange for a workflow it controls to report success. The daemon accepts a grant
only from an owner's browser session with a [fresh passkey](#sensitive-actions). It binds the
confirmation to the saved
project, remote, branch and landing rules, including the selected checks. Including older work
also binds the exact jobs, heads and reviews. A configuration edit, bearer token, MCP call,
job output or prompt cannot issue the grant or expand its scope. The audit log records
`merge.grant` and `merge.revoke`. The queue checks the grant, its owner's rights and the
reviewed commits again before pushing. Revocation cannot recall a push already sent.

Names alone trust every producer allowed to publish a matching GitHub status or check run.
Protect workflow definitions and limit who can publish results. Keep branch protection with
app bindings where the producer matters. Both grant modes require named host checks even with an empty
`requiredChecks` list. Keep individual approval for
projects where reviewers, check producers or people able to queue work are untrusted.
See [standing approvals](merge-queue.md#standing-approvals).

Jobs may run a [shorter list of checks](merge-queue.md#run-fewer-checks-in-jobs) than the queue, if an
admin sets one. Only work that can land through an enabled queue with checks gets it, and the queue
still runs all of them. Work on a branch with a pull request that Vespiary opened does not get it, and
Vespiary opens none for work that ran it. It does not see a [pull request or merge made by
hand](merge-queue.md#run-fewer-checks-in-jobs). No job, repository file or agent token can choose the list.

The leader verifies ancestry before a leased push and uses a non-forcing GitHub ref update
for single-parent squashes with HTTPS credentials. Protect GitHub bases against force pushes
and deletion. A missing confirmation can pause the queue for manual verification.

For executor pushes, `main`, `master`, `release/*`, the configured default and the remote's
advertised default are protected. Add names or trailing-star prefixes in the project's
`providerOverrides.protectedBranches` array. Matching ignores case. Configure the default
before requesting a named branch on a git project or a project with pushing enabled.
The executor skips pushes without a current push policy or an identifiable remote default.
Before each push the executor requires a protocol v2 ref advertisement with server-option
support. It rejects advertised symbolic destinations and any destination sharing a protected
tip, including on retries. A host can hide that a branch is symbolic, so a branch that only happens
to share that tip is treated the same. The branch of work that just landed often does, so a later
fix of that work goes to a new branch, `vespiary/<job-id>-r1`. The executor checks ancestry and
leases the full destination against the advertised commit or absence. For branch creation it
requests symbolic targets for all refs, then checks again after the push. The destination must
resolve directly to the pushed commit and all advertised protected refs, including configured
bases, must remain unchanged unless the merge queue published the exact advance.

The executor checks the queue's confirmed pushes for the same project, remote and branch
during the check. Each push must start at the previous tip and end at a descendant the queue
verified before landing. The chain must reach the exact new ID. A change to `HEAD` must
mirror its unchanged symbolic target. The executor then reads the refs again automatically
without repeating the push. The queue rebuilds stale candidates on the new base.

Missing proof, a foreign push or a failed verification triggers an owner alert and fails the
job without automatic retry or rollback. The alert lists the old and new values of changed
protected refs. Inspect the remote before taking further action.

For GitHub job and integration branches, Vespiary checks the
[active rules](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch) and classic
branch protection before creating the branch. A creation restriction blocks creation and an update
restriction blocks a fast-forward. Deletion and force-push restrictions do not block either operation.
GitHub decides whether signatures, linear history, names, commit metadata and files comply when it
receives the push. Use a signing identity GitHub verifies on every executor and give the push account
no ruleset bypass rights. The job reports the host's reason if GitHub rejects the push.

Classic protection, required reviews, merge queues, deployments, unknown rules and incomplete answers
still stop publication. Required status checks stop it too unless GitHub explicitly exempts creation
and the branch is new. For an existing branch GitHub marks protected, Vespiary also requires a
nonempty set of compatible rules, a matching leased tip and a current creation record verified against
GitHub.com activity. A satellite without that record cannot advance such a branch. A tip change
invalidates the creation record. If the protected tip still matches the reviewed commit but the
primary cannot verify ownership, a review fix can publish to its own new branch after the usual
creation checks. It leaves the reviewed branch untouched. Refreshing that branch at the same commit
keeps the review active. This does not count as a merge or allow deletion without dismissing the review.
Archive restores still refuse any rule. The merge queue's separate
authorization and checks for updating the base are unchanged.

**Hosts must enforce server-side branch protection**, including creation of missing bases.
A server can omit a dangling symbolic branch from the advertisement and then follow it
during receive, creating a protected branch before the executor can detect it.
A lease checks an object ID and cannot detect a same-ID alias introduced after
inspection. Separate credentials and hidden server refs also require server-side controls.

### Standing review approvals

An owner can authorize specific review-loop continuations for named projects
until a deadline and within a per-series attempt limit. Standing rules apply
only to reviewer failure, invalid structured review and the ordinary round
limit. Landing, class sweeps, cancellation, hard review caps and gates still
use their existing controls. The daemon checks that the rule’s authorizing
person is still an owner before use and audits the rule and original request
with each decision.

The local admin socket can manage rules with `vespiary approvals standing`
and approve a batch with `vespiary approvals bulk-approve`. Rule creation
and editing through the socket require an explicit current owner ID. A rule or a batch on the
dashboard needs [a fresh passkey](#sensitive-actions). Each approval in the batch retains its
individual authorization checks and audit entry.

Use `vespiary approvals bulk-decide deny REF1 REF2` to reject requests, or
replace `deny` with `cancel` to withdraw them, or with `dismiss` to close them unanswered. For review loops use
`bulk-decide review REF1 REF2 --review-choice another` (also `three`, `sweep`
or `land`). Accepting findings with `land` or `approve REF --land-as-is` requires `manage`
in the project and a passkey session whose confirmation still counts. Supply it with [the dashboard URL and session](cli.md#merge-queue).
Acceptance covers only the reviewed commit. The merge queue checks that person’s rights again and
still requires any separate authorization for the tested candidate. For named decisions use `bulk-decide choose REF1 REF2 --option "Another round"`.
Add `--note "…"` for a shared note, required for clarification. The
dashboard skips cards with unsent notes and leaves credential and terms
dialogs on individual cards. Choosing takes what the option needs, dismissing what answering takes,
and withdrawing `manage` in the project.
Rejection uses the same approval rights as a single denial and cancels
review loops. Landing tested candidates requires a fresh dashboard passkey
and checks each candidate separately. The API returns
`decided` references and `skipped` entries with an ID and reason.

### Goals start jobs by themselves

A [started goal](tasks.md#goals) queues the jobs of its tasks with nobody looking, so:

- Only a person starts one, with the permission to steer work and to change the queue, after being
  shown every task's text. That permission is read again before each job, as is the token used.
- It starts only tasks whose title, text and issue are as that person, or somebody who may steer
  since, last saw or wrote them. A task moved into the goal waits for another Start, and changing the
  goal's title or text pauses it. Nothing from an issue or a Git host starts by itself.
- A job may comment on and close its task's linked issue only when an owner started the goal and saw
  that link at Start, or linked it themselves since.
- Each job counts as asked for by everybody whose words it is told, so the orchestrator approves its
  landing only if each of them may approve landings.
- It approves nothing. Work lands as other queued work does.

## Secrets

Provider keys, chat tokens, the transcription key and the WhatsApp session are encrypted with
AES-256-GCM under the master key before they reach the store. Settings and exports hold only
`secret:<id>` references. The API shows whether a secret is set and its fingerprint, never the
value. The fingerprint is an HMAC keyed from the master key, so nobody can compute it from a guess
without that key. Use no short password as a secret.
Logs redact token-shaped values, and events carry ids, never secrets.

A setting or a provider account can refer to a secret you added with `vespiary secrets add`, never to
one another record keeps for itself, such as a Git account's token. A record's new credential never
reaches anything else that refers to its old one. A stored transcription key or Telegram bot token
stays with the address it was entered for: a new `baseUrl` or `apiRoot` is refused unless the same
request gives the credential again. A secret you added yourself has no such address: it goes wherever
an admin points the setting that refers to it. The server at `apiRoot` is trusted like Telegram: it
reads every message of the channel and says who sent it, so whoever runs it can answer approvals in
anyone's name.

Anyone who may read a job may read the diff of what it changed. In it, the values stored here and
known token formats are replaced by asterisks. Stored values shorter than 8 characters are not,
since they match ordinary code, and any other secret an agent committed is shown.

A job gets its own provider credential and `agent` token in its environment, plus its account's CLI
login. The orchestrator gets its account and its token. Neither is handed the master key, chat
tokens or other accounts, but the orchestrator can always read them from disk, and jobs can too
unless you set up an [agent user](#agent-user).

Backups are [encrypted](deployment/bare-metal.md#backups) with a key of their own, `backup.key` in
the data directory, which jobs under an agent user cannot read and the gate protects. Without an
agent user, as in Compose and with the chart, a job can read that key and the backups. Keep it, and
the master key, away from the backups: together they are every secret Vespiary holds. An owner reads
the backup key with a passkey or a full-access token, or on the server; changing it takes a passkey
or the server's command, and uploading or restoring a backup on the dashboard takes a passkey.
Restoring never turns on something that runs, reaches or approves
([what comes back](deployment/bare-metal.md#restoring)).

### Keys in the output of an agent

If an agent prints a key of its own, Vespiary puts `[redacted]` in its place before it stores the
output. This covers the key of its provider account or the tokens of its CLI login, and its Vespiary
token. It applies to a job's log, result and error, and to the text and error of a headless
orchestrator's turn. The rest of the output stays as the agent printed it.

Vespiary finds a key as it is, in base64 and in hexadecimal. In each form the key can also be split
over the pieces of an answer, wrapped over lines, have terminal colors in it, or have characters
escaped for JSON, a URL or HTML. It reads the tokens of a CLI login again every second, because the
CLI can renew them.

This is for accidents and covers nothing else:

- Other forms are not searched for, such as a part of a key, a key encoded twice, one with spaces, a
  margin or characters without a width between its parts, or one whose line breaks or colors are
  themselves escaped for a URL or HTML.
- A key counts from 16 characters on, or from 8 if it has a digit. Shorter ones look like ordinary
  words, such as the placeholder that a local model takes for a key.
- Other output is stored as it is: the project's setup command, which gets no key, files and commits
  of the agent, what it sends to its tools, and the sessions that its CLI saves.
- While the agent runs, what it writes to stderr is also on the disk as it is, in a file without a
  name that is gone when the job ends. The file in which Codex leaves its last message holds the text
  as it is until Codex has ended. Vespiary then keeps at most its first 64 MiB.
- The login that OpenCode keeps for its user is not read, so its tokens are not known.

If a key shows up anywhere it should not be, create a new one at the provider and remove the old one.

### Credentials that stay stored

Removing a Git account, a Git profile, a file remote or a runner pool (with `--delete-secret`)
deletes its credential, unless something else still uses it. A provider account or a setting, such as
a chat channel's token, deletes the credential it stops using too. These stay stored:

- A secret you added with `vespiary secrets add`.
- A runner pool's secret, if you removed the pool without `--delete-secret`.

`vespiary secrets ls` lists what is stored. A `ref` that ends in `manual` is a secret you added, and
one that ends in `owned` was stored for a record. The label says what it was stored for, such as
`git account work`, `file remote nas` or `codex/work`. One you added has the label you gave it, or
none.

`vespiary secrets rm` deletes a secret even if something uses it, so check first:

1. An entry is in use if `vespiary accounts ls` shows its fingerprint or
   `vespiary config get messaging` shows its `ref`. If neither shows an entry for a provider account
   or a setting, it is left behind.
2. An entry for a file remote or a runner pool is left behind if none of that name exists. The same
   goes for a Git account or a Git profile, unless you renamed one: its credential keeps the old name
   in the list.
3. If a renamed one may be meant, or several entries have the label of a record that exists, enter
   that record's credential again (for a runner pool, `vespiary runners set <pool> --secret -`). The
   entry that then gets a new `updated` time, or is gone, was the one in use. If you can't enter it
   again, keep them all.

### Provider sign-ins

`vespiary accounts login` and the dashboard's Sign in run a provider's own login command on the node
([providers.md](providers.md#signing-in-on-a-headless-server)). Only admins can start one, and a
sign-in answers only the token or web session that started it: another admin gets "not found".

- The link, the device code, a pasted code and a printed token go only to that caller, in the
  answers of the sign-in's own routes (sent with `Cache-Control: no-store`). They are never logged,
  audited, put in events or kept after the sign-in ends. The audit log records
  `account.login.start`, `account.login.finish` and `account.login.fail` with the account id, the
  method and the state.
- The CLI's output is untrusted. Vespiary takes from it only a link on the provider's own hosts
  (`claude.com`, `claude.ai` and `anthropic.com`; `auth.openai.com`; `x.ai` and `grok.com`; `github.com`), https
  and without a user name, a code of the expected shape, the paste prompt, the success line and, for
  `claude setup-token`, a token starting `sk-ant-oat01-`. Anything else in the output is ignored, so
  a tampered CLI can't send you to another site through Vespiary. A pasted code must look like one
  before it is typed in.
- The QR code of the link, in the dashboard and in `accounts login --qr`, is drawn by the daemon
  (`GET /login-sessions/:id/qr`) from the link the sign-in shows, only after that link passes the
  same host check again, and goes only to that caller, like the link. A code can't be read before
  it is scanned, so it never holds anything the text beside it doesn't.
- The login runs as the daemon's user in the account's home, like `accounts test` and the jobs'
  account lending: an isolated job never gets the account home, so the agent user must not own it.
  Its environment is the minimal one jobs get (`PATH`, `HOME`, locale, proxies) plus the account's
  home variable, never the daemon's credentials. A CLI that needs a terminal (Claude Code) runs in
  tmux on its own socket, `vespiary-login`; its environment reaches it in a 0600 file deleted on
  read, and a pasted code goes in through a tmux buffer loaded from stdin, never as a command-line
  argument. Device flows (Codex, Grok, Copilot) run on pipes.
- For Copilot device login, Vespiary points both `HOME` and `COPILOT_HOME` at a fresh private
  directory inside the account home (0700). It sets `storeTokenPlaintext: true` in `settings.json`
  so Copilot saves the token without using the system keychain. After a successful exit, Vespiary
  checks for a new token matching the signed-in user and atomically replaces the account's
  plaintext `config.json` (0600).
  Protect backups of this directory like other credential files. Isolated jobs receive a copy of
  `config.json` and cannot write their changes back to the account.
- A sign-in ends after 15 minutes, one runs per account and at most four per node, and stopping the
  daemon ends them all. The slot is taken before the CLI starts, so two requests at once can't run
  two logins of one account. Any admin can cancel an account's running sign-in
  (`DELETE /accounts/:id/login`, `accounts login --cancel`); the answer carries no link or code.
- The CLI gets `BROWSER=true` and no `DISPLAY`, so it opens nothing on a node with a desktop and
  always prints the link.
- A daemon that crashes leaves its sign-ins behind, since the unit stops only the daemon
  (`KillMode=process`). The next start kills the `vespiary-login` tmux server, which ends Claude
  Code sign-ins. A device flow on pipes (Codex, Grok, Copilot) can keep polling until its device
  code expires (15 minutes for Codex). Someone with the code shown before the crash can still
  complete the flow. A Copilot token saved after the crash stays in a private `.login-*` directory.
  The restarted daemon never installs it. Start a new sign-in and remove the abandoned directory
  once the old CLI has exited.

A satellite's heartbeat says which agent CLIs it has, their versions and whether its jobs find a
login, never a path, an error text or anything from a login file. Whoever may read the cluster sees
this, and the dashboard takes only the providers it knows, yes or no answers and the version from it.

A sign-in [on a satellite](providers.md#signing-in-on-a-satellite) follows the same rules, and each
side checks what the other sends:

- **The login never leaves the satellite.** Its answers hold a state, a link, a device code and a
  line of text, and the primary refuses an answer with anything else in it. The code you paste goes
  through the primary, once it looks like one. The primary sends the account's id, label, weight and
  switch, and which person accepted the provider's terms and when, but never an API key or a token.
- **The primary doesn't trust the satellite.** It checks the link against the provider's own hosts
  and the device code against its shape again, and stops the sign-in if either is wrong. It strips
  links and control characters from the satellite's messages. It alone decides which node is asked,
  who may follow the sign-in and when it expires.
- **The satellite doesn't trust the primary with its own accounts.** The primary can't name a
  command, a folder or an account added on the satellite, and a login folder that is already there
  is never adopted. The satellite stores the terms receipt only for the version of the terms it
  knows itself. It notes which primary each account came from, by an id that primary derives from its
  master key and sends to its nodes only. After the satellite joins another one, that primary can't sign in, change
  or delete the first one's accounts. They are switched off.
- **A login is deleted only on purpose.** That takes an account the primary deleted, or that somebody
  removed on the satellite. An id the primary merely doesn't know switches the account off and
  deletes nothing, so a primary restored from an older backup doesn't sign its satellites out. The
  files go when no job and no sign-in on the satellite can still write them. If the satellite can't
  tell, or can't delete them, it keeps the account off and tries again.
- **The primary can switch an account off on a satellite, but not on against its will:** one that
  somebody disabled there stays off.
- Both audit logs record the sign-in: the primary's names the person and the node, the satellite's
  the actor `primary`.

## The confirmation gate

Claude Code runs, both jobs and the orchestrator, get `vespiary gate` as a `PreToolUse` hook.
The daemon writes absolute paths to its Node.js executable and Vespiary CLI script so the hook
works even when the service's `PATH` contains neither program. `vespiary doctor` starts the
orchestrator hook locally with empty input to check that it can run without requesting approval.

The gate checks each Bash, Monitor and PowerShell command, file read and file edit before it runs:

- **Deny**, always: printing or reading credentials (`gh auth token`, git credential helpers, token
  variables, environment dumps, credential files and keys, `master.key`, `/proc/*/environ`),
  deciding approvals or using the merge queue through the CLI or API, linking a chat account
  (`vespiary people link`, `link-code` and `--identity`), talking to the admin socket (directly or
  through `vespiary mcp serve`), and touching the gate's own `gate.json`.
- **Ask**, so a human approves first:
  - administrative GitHub calls: repository settings, rulesets, secrets, keys, deleting releases,
    merging
  - pushes that force, delete, mirror, prune or push tags, `git filter-branch`, `filter-repo` and
    `replace`, and global git config
  - `sudo` admin commands, `systemctl` stopping Vespiary, Docker, Tailscale or SSH, bulk Docker
    prunes, disk wipes, and recursive deletes of `/`, a home directory or `/var/lib/vespiary`
  - Vespiary administration, such as:
    - adding, changing or removing an integration, through its group's own command or
      `vespiary integrations`: provider and git accounts, file remotes, runner pools, chat channels
      and MCP servers
    - settings, stored secrets, tokens, people, sign-ins, signing keys, orchestrators, projects and
      the git account each project uses
    - `vespiary backup`, which copies the database out of its protected place, `vespiary
      backup-key`, which shows or changes its key, and `vespiary restore` and `vespiary store`,
      which replace or move it
    - `vespiary providers conform`, which spends an account's tokens
    - what lets something in or loosens a rule: a new node, the setup code, how chat answers
      approvals, standing approvals, the Git policy, and what a node does and its shared files allow
    - what runs on a machine: updates, runner pools, orchestrators, model downloads, the ACP adapter,
      and a node's jobs, labels and limits
  - edits of agent, SSH, sudo, systemd or git configuration files, and of the orchestrator's
    `CLAUDE.md` and `AGENTS.md`
- **Your own rules**: `security.gate.extraDeny` and `extraAsk` add regular expressions. Those of the
  primary [hold on its satellites](cluster.md#rules-from-the-primary) too.

Each command of a line is checked on its own, so `ls; cat ~/.git-credentials` is denied, and so is
a Grep or Glob over a folder that holds `master.key`. Local branch and tag deletes, rebases and
resets are not gated.

An `ask` becomes an [approval](#approvals) that names every rule the command matches and carries the
whole command. The dashboard shows all of it. Chat shows at most 200 characters and says how much
it cut, and can approve the command all the same. An invisible or control character appears as `�`.

For a file edit, the approval shows the tool, the file and the change: the old and the new text, the
whole new content, or the source of a notebook cell. It comes from the tool call alone. The file
itself is not read, so for a tool that writes the whole file the approval does not say what the file
held before. The dashboard says when an edit has Windows line endings, and marks them where they
differ. No chat message holds the change: chat names the file, says that the change is not shown,
and can approve the edit all the same. Masking of commands, which chat does show, is best effort and
does not know every form a secret can take.

The gate denies a file edit without asking, and tells the agent why, in these cases. The primary
checks the size and the masking again:

- The change takes more than 16,000 characters, where a line break or a quote counts as two and a
  Windows line break as four. Smaller edits, one after the other, can be approved.
- Vespiary masks anything in it, as listed below for commands, except for the references below.
- The path would be shown differently from what it is, because of several blanks in a row, a line
  break or an invisible character.
- The call holds an argument that Vespiary does not know, or lacks a text.

An edit may refer to a secret. The value of a name such as `API_KEY` is shown if it is only one of
these, and if the next line is another name with its value or a section:

- `${{ secrets.NAME }}`, `${{ env.NAME }}`, `${NAME}`, `$NAME` or `{env:NAME}`, with the name in
  capitals, or `${{ github.token }}`
- the name of an environment variable, such as `OPENAI_API_KEY`
- a path that starts with `~/`
- `true`, `false`, `read`, `write` or `none`
- a number, if the name ends in `tokens` or `token_limit`

The word `basic` is fine in a line of plain words, if that is a heading or has at least four words.
Some harmless edits are still refused, such as a link with a query. A person has to make those.

A request for a file edit that does not show its change can only be denied, by anybody and
everywhere. It was asked by a node that ran an older release.

The gate denies a command without asking if an approver could not read all of it:

- a command longer than 2000 characters
- a command in which Vespiary masks anything:
  - a token, or a name that looks like one, such as a long one with `sk-` in it
  - the value of a name that contains `key`, `token`, `secret`, `password` or `credential`, such as
    `key=…`
  - an `Authorization` header, the query of a URL, or everything after the word `basic` or `bearer`

The agent is told what an approver would have seen and what to leave out. A `curl` call to GitHub's
API with an `Authorization` header is therefore always denied, and one that reads its headers or
login from a file asks. An approval requested over MCP or the API is refused the same way if
Vespiary would mask a part of its `detail.command`, or if that is not one string.

Only an owner answers one about Vespiary administration, or one of the orchestrator about a security
or system configuration file, in chat, on the dashboard, on the CLI and over the API, and approving
it needs [their passkey](#sensitive-actions) or the CLI on the server, not a token. Otherwise
somebody who only approves, or holds a token of theirs, could have the orchestrator make them an
owner.

Gated jobs and orchestrators require Claude Code 2.1.295 or later. Vespiary refuses to launch
them if it cannot verify that version. Claude Code blocks the call if the hook cannot start,
crashes or times out (`onFailure: block`). An error inside the gate itself, such as unexpected
tool input, lets the call through and is logged with the decision `error`.

### Recovering a stale hook

If every Bash call fails after an upgrade, run `vespiary doctor` from an operator shell.
It checks the deployed gate and status line commands without executing them. A missing
`/usr/local/lib/node_modules/vespiary/bin/vespiary.mjs` can mean a session still points to a
retired release. Check `claude --version` and `/usr/local/bin/vespiary version`. If the latter
fails, reinstall the current release under the same prefix to restore the bin link.

With the fixed release installed, [refresh the service units and restart the daemon](updates.md#refresh-systemd-units).
The daemon alerts on broken settings,
resumes affected orchestrators with fresh settings and restarts stale live jobs on their
existing leases. If a session is still blocked, run
`vespiary orchestrator restart`. Run `vespiary doctor` again to verify recovery.

### The gate's log

Every ask, denial and gate error goes to `$VESPIARY_HOME/logs/gate-audit.jsonl`. Allowed calls are
not. Read it with `vespiary security log` or `GET /api/v1/security/gate/audit`. To test your own
patterns, `vespiary security rules` prints the rules, and `vespiary security check git push --force`
shows which of them a command matches. The gate still denies an `ask` if an approver could not read
the whole command.

Hooks report their entries to the daemon (a satellite's jobs report to the primary) instead of
writing the file. With an [agent user](#agent-user), jobs can't read or rewrite earlier entries. A
hook writes the file itself only when the daemon can't be reached. A job running as the agent user
can't do that, so its entry is lost.

### Turning the gate off

`vespiary config set security.gate.enabled false` turns the gate off for jobs that start after the
change. Running jobs keep the gate they started with. The orchestrator starts a new session on its
next tick. On a satellite the gate stays on as long as either the satellite or its primary has it on.

No API token can turn it off: the [token guard](#the-token-guard) refuses that. Agents and
repositories can't either. The hook never reads `enabled` from `gate.json`, which an
agent can write, and `gate.json` can only tighten the built-in rules. Claude Code jobs never load
the checkout's `.claude/settings*.json` or `.mcp.json` ([providers.md](providers.md#claude-code)).

### Limits

The gate is a seatbelt, not a sandbox. It matches the text of a command, so it stops mistakes and
prompt-injected one-liners. It doesn't stop an agent that sets out to get around it with a script,
another binary or an encoded command. Providers other than Claude Code have no hook at all. An
orchestrator that [moves to another provider](providers.md#failover-to-another-provider) during an
outage works without the gate until it returns. That is why it moves only once you turn it on.

Beyond the gate:

- **Without an [agent user](#agent-user)**, and always for the orchestrator, agents can read
  everything the daemon can.
- **In containers**, the image runs as a non-root user. The Compose files, the `docker run` line in
  [deployment/docker.md](deployment/docker.md) and the Helm chart also drop every capability and
  make the root filesystem read-only. The [container review profiles](deployment/docker.md#review-isolation)
  let Bubblewrap create nested user namespaces and mount the private review export.
- **Reviews** run under Bubblewrap in [an export of the reviewed commit](providers.md). Code of that
  commit, run by its setup or by the reviewer's checks, cannot signal or debug a process outside,
  connect to the sockets of the system bus, a user's service manager, tmux, the signer or Vespiary,
  or write files outside the review's folder, which is deleted afterwards. Setup cannot change the
  reviewer's CLI, its home, its settings or its instructions, but it runs as the same user and can
  read what the review's job folder holds. After setup, Vespiary removes
  repositories from the reviewer's Git search path and supplies a private, read-only Git
  directory for checks. It reads objects from the same checkout without copying its Git
  settings or hooks. A review is evidence and not a border:
  let a person decide about landing where that matters.
- **On Kubernetes**, the chart's NetworkPolicy blocks the cloud metadata endpoints, which hand out
  the node's credentials. Everything else stays reachable unless you set
  `networkPolicy.egress.restrict`, and anyone can reach port 7700 unless you set
  `networkPolicy.ingressFrom`
  ([deployment/kubernetes.md](deployment/kubernetes.md#security-defaults)).

## The database

On one machine the daemon reaches PostgreSQL over its socket as its own system user, with no
password and no TCP port, and its role owns one database and can do nothing else
([Database](deployment/bare-metal.md#database)). The agent user has no role there, and the units of
jobs and runners and the sandbox of reviews do not see `/run/postgresql`.

In [Compose](deployment/docker.md#compose) and with the [chart](deployment/kubernetes.md#one-pod)
the database is in a container of its own, so the login is a random password, made on the first
start and read from a file. Containers have no agent user: jobs run as the daemon's user and can
read that file, as they can a SQLite database, and `backup.key` and the backups in the data volume.
The sandbox of reviews hides them.

## Agent user

The system job pool controller listens on `/run/vespiary-agent/memory.sock`. Only the daemon's user
may connect. Its root-owned systemd unit writes memory limits, CPU quotas, affinity and freezer state only within
`vespiary-agents.slice`. It accepts fixed controller operations and never runs a job or loads the
daemon's code as root.

The socket service and transient systemd user units bound each job's process tree with
`MemoryMax`, `TasksMax` and optionally `CPUQuota` and CPU affinity ([configuration](configuration.md#executor)).
The defaults are 6 GiB and 2,048 tasks including threads. Reinstall the socket service on upgrade
and after changing the settings. The unprivileged daemon cannot rewrite the system unit.
On cgroup v2, Vespiary checks for OOM kills and refused forks when a job fails. A task limit
refuses new threads and processes, so a program that handles the refusal can still succeed.

Detached jobs, including the fallback when the user service manager is unavailable, have CPU and memory
admission only. The limits require the corresponding systemd controllers and cover processes
inside the unit. Work started by a separate daemon such as Docker can run outside that unit.

The daemon signals a process group from a saved PID only when it can verify the leader's start
time. Each setup command and agent runs under a dedicated group leader connected to the wrapper
by a private IPC channel. If the wrapper dies during the command, the leader kills its own group
when the channel closes. This also works when the daemon cannot see start times in its PID
namespace. The recorded agent PID identifies that group leader.

The system unit ([deploy/systemd/vespiary.service](../deploy/systemd/vespiary.service)) runs jobs as
a second user, `vespiary-agent`, so they can't reach the daemon's secrets. Set it with
`VESPIARY_AGENT_USER` or `executor.agentUser` in config.yaml. It is never a runtime setting, so an
admin token can't point it at root.

To set it up, run `vespiary install service --systemd-system` as root. It installs the launcher,
[vespiary-agent.socket](../deploy/systemd/vespiary-agent.socket), which starts one
[vespiary-agent@.service](../deploy/systemd/vespiary-agent@.service) per job as the agent user in
the daemon's group. If `vespiary-agent` doesn't exist yet, it prints the `useradd` line, and jobs
keep running as the daemon's user until you create the user and run the install again
([deployment/bare-metal.md](deployment/bare-metal.md#the-service)). Once the agent user is set, the
node leases no jobs until the launcher answers as that user and the daemon runs with `UMask=0007`.

The agent user can traverse the daemon's home and `jobs` but cannot list them (mode `0710`).
On Linux, tools that open each parent of `$TMPDIR` for reading can get `EACCES` even though
scratch is writable. Vespiary uses `O_PATH` for these directory lookups.

Jobs can then reach their own directory, worktree and scratch, the shared clones, the signing helper
and a [copy](providers.md#logins-that-jobs-share) of just their account's CLI login files. They
can't reach `master.key`, the store, `config.yaml`, the admin socket, the system bus, the account
homes, the logs, the orchestrator's directory or the daemon user's dotfiles, or, while the agent
user has no service manager running, start processes outside their own unit. Every job runs as the
same agent user, though, so a job can read another job's files, including its token. A `path`
project's setup command also runs as the agent user.

With an agent user, a Codex job that writes (`providers.codex.sandbox` `workspace-write`) does not use
Codex's own sandbox, which cannot be built below folders the agent user may only pass through. Codex
runs with `danger-full-access` inside Vespiary's bubblewrap instead, and so does everything it
starts:

- Vespiary's home holds only the job's own folder, read-only but for its scratch, account home and
  report, its own worktree, the shared clone of its project, and the programs in `.local`,
  `.opencode`, `bin` and the job's `PATH`. Other jobs' folders, worktrees and logins and other
  projects' clones are not there. Anything else that a job read from the home before is not either.
- The rest of the host is read-only, except `/tmp`, which the agent unit makes private to the job.
  The `.git`, `.codex` and `.agents` of the worktree and the git directories of all worktrees are
  read-only, so a plain `git commit` fails. The shared clone's objects and refs stay writable, as
  for a Claude job: this is no wall against a job that writes them directly.
- It has its own processes, a `/dev` without the host's devices and the host's network, without the
  sockets in `/run/user`, `/run/dbus` and the tmux folder. A rootless Docker socket that
  `DOCKER_HOST` names stays, and so does the signer's.

Codex needs the network itself, so this sandbox cannot keep it from the commands Codex runs: with
`providers.codex.networkAccess` off, such a job fails and says so. It also fails when bubblewrap
cannot start, and never runs without it.

This keeps a job's Codex from other jobs; it is no wall against a hostile job. The setup command and
the project's checks run outside it and run code the job wrote. Commands Codex runs can read the
launch environment in `/proc/1/environ`, with the provider's API key and the job's Vespiary token.
A tool that a `PATH` folder in Vespiary's home links to elsewhere in that home is not there.

A review and the **Changes** tab don't read the clone itself. The daemon packs what they need into a
repository of its own and lets Git compute every object ID from the content again. That repository
borrows nothing from the clone and takes no replacement, graft or commit-graph from it. An object
that is not what its name says stops the review, or the **Changes** tab, with an error that names
it. A history that was cut short (a shallow repository) stops them too, where the cut would change
what is compared, except a cut that one of your own folders already has in the history of its
default branch or of the reviewed target. A review's repository has branches only where the host has
them, or, for one of your own folders, the default branch as the folder has it. It has no tags,
because a job can make them, so `git describe` finds none in a review. What a change does to hide
itself doesn't count in a diff or a search: a `.gitattributes` that turns diffs off, a `.gitmodules`
that ignores a submodule, `.ignore` files, and `.gitignore` rules that match tracked files or are
links. A file that Git takes for binary, for example because of one NUL byte, can still be read as
text in the **Changes** tab. The review's export, where tests run, holds every file as it is stored.
The review's checkout holds them as Git writes a checkout, so with converted line endings and the
files of Git LFS. With an agent user, those stay pointer files, so a test that needs them fails in a
review. It differs from the commit in one
more way, so that no search skips a file: `.ignore`, `.rgignore` and linked `.gitignore` files are
removed, and lines of a `.gitignore` that match a tracked file are blanked, or the file is removed
where that is not enough.

A review's repository is in its job folder until the review ends. For a Git or folder project it
holds the whole history of the reviewed commit, about as much as a fresh clone. The **Changes** tab
keeps one for each project in `diffs/` in the daemon's home, with all commits and the files of the
ones it has shown.

This is about what is read from a clone, not about who else can write what a review has in front of
it. A job that runs beside a review, as the same user, can still change the review's export or what
the reviewer says, and without an agent user a job can write everything the daemon can. Look at the
change on the Git host before you approve work of a job that read text from strangers, and use no
standing or automatic approval for such projects.

In a folder project, more still counts, because jobs write the folder's `.git` and what its branches
say there is taken as yours. A job can move `main` itself. The review then misses what the job put
there, and follows its `AGENTS.md` as the project's. A job can also cut the history of `main`, which
the review takes as it takes your own shallow clone. The [merge queue](merge-queue.md) does not
serve folder projects, so nothing lands there on its own.

Jobs can write the branches and tags in a shared clone. So before each job the daemon asks the
project's host where its branches are, starts and compares work from that answer, and copies it into
the clone for the jobs' own use. If a file, lock or link there keeps it from writing, the job fails
with an error that names it. Use a branch that is on the host as the base of a job.

A review takes the name of its target to the host alone, never to the clone: a branch is where the
host just listed it, a tag is where the host says when asked, and a commit counts by its full ID. So
a branch or tag that a job made stands in for nothing. If the host has no such branch or tag, the
review stops with `the target branch is gone`, also for a shortened commit ID or an expression such
as `main~2`. Push the target to the host again and retry the review, or queue the work again with a
target that the host has. Folder projects have no host and look the name up in your folder.

One thing stands in for a branch that the host lacks: work [stacked](merge-queue.md#stacked-on-work-that-was-never-pushed)
on the branch of a job that was never pushed. When the review is queued, the primary looks up the
job of this project and repository that owns the branch, wrote on it and succeeded, and sends the
commit it recorded for it. The rounds of one review loop count as one job. If two jobs own the
branch, or the job was pushed, nothing stands in. The node looks up nothing and takes the commit
only from the lease, and a branch that the host has wins. As for other stacked work, the review shows all
since the upper work started. The reviewer and the approval cards say that the work stands on work that has not
landed, and name the job. A node that is not updated looks the name up in its clone, as before.

With an agent user, the daemon also looks after the files its own user runs or reads as settings. At
each start, before it answers a request or runs a program, it takes write access from its group and
from everybody else for:

- every name in its home that starts with a dot, such as `.local`, `.cache`, `.npm`, `.config`,
  `.ssh`, `.gitconfig`, the shell's files and the folders of the agent CLIs, also in its user's home
  if that is another folder
- the accounts, the hooks and the orchestrators' folders
- every folder of its `PATH`, `NODE_PATH` and `PYTHONPATH` that is in a home, and the programs that
  links in there lead to

In a home with so many files that this takes more than 10 seconds, the start goes on, the rest
follows in the background, and the log says so.

The daemon takes this access at each start, after it installs or updates an agent CLI and before it
starts an orchestrator's. The programs it starts itself, such as the agent CLIs, their installers,
`gh`, `glab`, `ssh` and an orchestrator's session, leave the group no write access to what they make.
What you start as that user, in your own shell for example, can leave it until the daemon takes it
the next time. The daemon gives no access here, moves and deletes nothing, and leaves job folders,
clones, worktrees and the folders of `path` projects as they are. If an orchestrator commits in a
`path` project that jobs work in too, set `core.sharedRepository` to `group` there, as
[Your own commands where jobs write](#your-own-commands-where-jobs-write) says. Git then opens the
folder of every linked worktree it adds to the group, so run `chmod g-w` on one that is a project of
its own.

An alert names what belongs to another user in these places, and programs that are links into a job
folder. What was in the home before stays there, and Vespiary can't tell who wrote it. If people
you don't trust had jobs on this node, do this as the daemon's user:

1. Delete `~/.npm/_npx`, `~/.npm/_cacache` and `~/.cache`. Programs make them again.
2. Install the agent CLIs again with `vespiary install agents`.
3. Read `~/.gitconfig`, `~/.config/git`, `~/.npmrc`, `~/.yarnrc.yml`, `~/.tmux.conf`, the shell's
   files and the settings of the agent CLIs, and remove what you don't know.

Every Git that Vespiary, a job or a review starts shows the real commits of a clone, not
[replacements](https://git-scm.com/docs/git-replace) or grafts that somebody left there. Nor does
it trust the commit-graph or multi-pack-index of a clone, except that the Git of a job that writes,
and the maintenance of a clone, use the multi-pack-index to keep it true to the packs.

When the daemon deletes a job's scratch, account copy or worktree, it removes links but never what
they lead to, also while a job still changes the files. It leaves a folder that something is mounted
on, files it has no permission to delete and a folder that a process keeps writing to, and says so in
the log or the janitor's report.

Jobs share that user. The daemon takes a job's result only with the signature of the wrapper it
started, so what else is written to `status.json` or `result.md` doesn't change it. If the daemon
can't read `status.json`, an alert names the job, and other jobs go on. That job still ends with its
processes or at its time limit, but without a result if the file stays unreadable. A `usage.json`
that is longer than 256 KiB or can't be read is left out without an alert, and the counts then come
with the job's result. Before a job's next try, a folder in the place of one of these files gets a new
name, and so does whatever is in the place of a log of the last try.

**Run `vespiary install service` again on every node whose agent unit is out of date**, with the same `--home`, `--user` and `--config` as before, then
[restart the daemon](updates.md#refresh-systemd-units). Updating the package alone doesn't renew the
unit, and an old one protects the jobs on that node less well from each other. An alert at each start
names both commands. The installer can leave a running daemon alone, and the alert closes only when
the daemon starts again. `vespiary doctor` warns too, until the unit is renewed.

Jobs on one node are not fully kept apart, and no setting changes that: a job can influence a review
that runs beside it. Don't run work you distrust on a node whose reviews land without a person. Setting
`kernel.yama.ptrace_scope=1` protects other jobs better, but not reviews.

A job has ended once no process is left in its unit's control group, which the daemon reads from the
kernel. `status.json` only says how it ended. Until then the daemon doesn't save, change or delete
anything in the job's checkout and scratch, also after a cancel, a timeout, a lost lease or a
restart. Usually this takes milliseconds. A job that goes on is asked to stop, and after a minute
the agent launcher kills what is left. If that fails too, an alert names the unit and what to do. The
job then keeps its slot, and a new attempt on that node waits, but other jobs go on.

This covers the unit only. Containers of the agent user's
[own Docker](deployment/bare-metal.md#docker-for-jobs) and anything else its service manager starts
run outside it and can outlive the job. If the agent user has such a manager without the Docker
setup, an alert says so.

The daemon has to see the control groups of the agent user's processes. It leases no jobs, and
`vespiary doctor` says why, while `/proc` is mounted with `hidepid` for the daemon's user or
`/sys/fs/cgroup` is missing.

With an agent user, the daemon's own Git runs in [a sandbox](#git-on-the-work-of-jobs) wherever jobs
can write.

Leave `reviewInstall` off for untrusted projects. The [optional npm install](design/project-sources.md#security)
runs under the wrapper's user before the provider sandbox starts. It disables lifecycle
scripts and restricts writes, but dependency URLs can still contact network services.

The daemon's Git never runs inside a repository that a job leaves in its worktree, such as a
submodule. It saves which commit that repository is at, not what is uncommitted in it, and the
janitor keeps a worktree with a submodule checked out.

Only the GitHub Actions runner units restrict setuid and setgid bits (`RestrictSUIDSGID=yes`). The
daemon's unit can't: the daemon sets the setgid bit on the directories it shares with the agent
user, so new entries keep its group, and under that setting the chmod fails and no isolated job
starts. The agent, Claude runner and Codex units can't either: its seccomp filter makes bubblewrap
0.13's mount calls fail with "Function not implemented", and Codex and Claude Code sandbox their
commands with bubblewrap. So the daemon, the orchestrator and jobs may create setuid or setgid files
owned by their user. Every unit has `NoNewPrivileges=yes`, so nothing running in them gains anything
by running one, but another local user who can reach such a file could run it as that user. On a
shared machine, keep other users out of the `vespiary` group.

A project's first clone is made where no job gets in. Jobs reach it once it is complete, and can add
commits and branches to it, but not change its settings, hooks and attributes. A clone that was cut
off is made again from nothing.

Four things are up to you:

- For a `path` project, its `.git` config, hooks and info must not be group- or world-writable, or
  its jobs fail. They also fail while its config has `extensions.worktreeConfig` on, as after
  `git sparse-checkout`. Use `git sparse-checkout` in another clone, not in the project's folder. A
  job that ends while the setting is on fails, with its changes still in its worktree, and the
  janitor keeps the project's worktrees and says why.
- The same goes for the folder itself and the folders above it: jobs must not be able to rename or
  replace them, or a folder that a link on the way leads through. Take the write access away from
  others and from the groups of the daemon's user, or set the sticky bit. `.git/hooks`, `.git/info`
  and `.git/worktrees` have to be folders, not links. Where `.git` is a file, as in a linked
  worktree or a submodule, it has to be its owner's, and jobs must not be able to write to it
  either. Vespiary refuses a link or folder of the jobs' user on the way. It cannot tell apart a link of
  yours that a job moved there while a folder was open.
- A `path` project is for jobs you trust. After others, don't run Git in its folder: use a clone, as
  [Your own commands where jobs write](#your-own-commands-where-jobs-write) says.
- Keep the kernel's `fs.protected_hardlinks` on, the default in every current distribution, so
  agents can't hard-link the daemon's files.

The orchestrator always runs as the daemon's user, and so do jobs without an agent user, so they
can read `master.key`, the store and the admin socket. User installs (`vespiary-user.service`,
`vespiary daemon` in a shell) and containers (the image, the Helm chart, the Coder Docker template)
have no second user, so their jobs rely on the provider sandboxes and the container's limits. The
Coder Azure VM template sets up the agent user like the system unit.

[`vespiary providers conform`](providers.md#checking-a-provider-for-real) also runs the provider as
the daemon's user, even when jobs have an agent user. Its prompts are fixed, but one check reads the
live status, which has job titles and summaries that others wrote. Claude Code gets the gate, unless
you turned it off. No other provider has one. Codex has its sandbox, which limits what it writes, not
what it reads. Ollama, MLX, OpenCode, Perplexity and Copilot have no sandbox, and Grok Build only its
permission modes. So a check can reach what a job of the agent user cannot: `master.key`, the store,
the admin socket and the account homes. Only check a model you would accept as orchestrator.

A Mac with `agents` has no agent user either: it runs local-model jobs, which have no sandbox
anywhere, as the daemon's user ([cluster.md](cluster.md#capabilities)). Such a job acts with the
node's identity: it can read the node token, and with it lease any job the primary lets that node
run and ask for those jobs' git grants. The primary holds a Mac to `ollama` and `mlx` jobs by the
platform its token's first join reported, which comes before any job runs there, never by what the
node asks for later, and refuses a join through that token that reports another platform. Removing
the node ends the token. So a prompt-injected local-model job reaches other local-model jobs, their
projects and their git credentials, but never another provider's job, such as Claude's or Codex's.
On a Mac that runs as a standalone node or a member (a primary is one of them), the job can also
read `master.key` and the store, which is the whole instance. Turn `agents` on only on a Mac that
holds nothing else those jobs must not reach, and give the projects its local models work on git
accounts limited to them.

### Review user

This is a first step towards reviews that no other job can reach. **No review runs as this user
yet**, so setting it up changes nothing about what a job can do to a review, and lets no work land
that could not before. What it gives is the launcher and a check of it on your own machine.

The step needs the [agent user](#agent-user). As root, make the user with a group of its own, then
[install the service](deployment/bare-metal.md#the-service) again with the same options:

```sh
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin vespiary-review
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
```

Where that user exists, the install also writes
[vespiary-review.socket](../deploy/systemd/vespiary-review.socket) and
[vespiary-review@.service](../deploy/systemd/vespiary-review@.service), enables the socket, and
keeps the user from cron, `at`, the cloud metadata addresses and the daemon's port, as it does for
the agent user. Where it does not exist, the install writes and changes nothing for it.

The install writes no units for the user and says why where:

- its primary group is not `vespiary-review`, or it shares a uid with the daemon or the agent user
- the agent user is in the group `vespiary-review`
- Node.js or Vespiary is in the data directory, outside `.local`, `.opencode` and `bin`, so the unit
  could not start it

Units of an earlier install then stay as they are. The hint says how to disable them.

The unit runs as `vespiary-review` in its own group, with the daemon's group only for the way through
the folders above the data directory. In the unit, the data directory is an empty one that shows
`.local`, `.opencode` and `bin` read-only, and nothing else of it: no job folder, clone, worktree,
key or database. The first two hold the agent CLIs, and whatever else the daemon's user keeps in them
where the data directory is its home. `bin` holds Vespiary's signing and hook programs.

Run `vespiary doctor` as the daemon's user. Under `review user` it asks the launcher from inside the
unit which user and groups it got, what it sees of the data directory, whether it can write the data
directory or the folders on its `PATH`, and whether it can listen on the daemon's port. It looks one
level deep, and only at that moment. `cloud metadata` covers the unit's address filter too.

To remove it again, run this as root:

```sh
systemctl disable --now vespiary-review.socket
rm /etc/systemd/system/vespiary-review.socket /etc/systemd/system/vespiary-review@.service
rm /etc/systemd/system/user-"$(id -u vespiary-review)".slice.d/vespiary.conf
systemctl daemon-reload
userdel vespiary-review
```

Also delete the line `vespiary-review` from `/etc/cron.deny` and `/etc/at.deny`, where it is there.

### Git on the work of jobs

The daemon uses Git in clones and checkouts that jobs can write: it makes checkouts, commits what a
job left, compares, merges and cleans up. With an agent user, each of these commands runs in
bubblewrap. It sees:

- the programs in `/usr` and a few files of `/etc` that hold no secret
- the project's own Git folder, with its config, hooks and attributes read-only
- the one checkout it works on

It does not see `master.key`, the store, logins, other projects, other checkouts, running processes,
the signer or the network. It cannot open sockets or make setuid files, and everything it started
ends with it.

A few commands need more:

- **Clone, fetch and push** reach the network, or the folder that is the remote. They work in a
  repository of their own and obey no setting of the clone. An HTTPS login is in the environment of
  that one command. For SSH, `ssh` runs outside with the key, and Git gets only the connection.
- **A commit that Vespiary signs** reaches the signer, or the daemon for a key that Vespiary holds.
  It sees neither the files of the checkout nor the settings of the clone.

Of the daemon user's own Git settings, commands on a checkout keep `safe.directory`, line endings,
the ignore and attributes files and filters, and commands with a remote keep `url.*`, `protocol.*`,
`http.*` and the login. What a checkout gets through an `includeIf` counts too, by the project's
folder, remote and branch, but not for the settings of commands with a remote. Git stops with a
message if it cannot read this config.

Programs of filters, Git LFS included, have to be in `/usr` and get no files of the user. If a filter
fails, the command stops with a message, so that no file is committed unfiltered, unless you set
`required = false` for that filter. Keep passwords out of the commands of filters, because programs
in the sandbox can read them. The files of Git LFS are loaded from the address that belongs to the
project's URL. If `.lfsconfig` sets an address, jobs get the pointer files. Remove the address there
if it is the project's own server.

A commit cannot use a signing key in the daemon user's home. Where this config turns signing on, also
through an `includeIf`, jobs stop instead of committing unsigned. Set up
[commit signing](#commit-signing) in Vespiary for them.

A node where bubblewrap does not work starts no jobs. Its owners get an alert, for a satellite on the
primary too, and `vespiary doctor` says what to do. Jobs that already run go on, and finished ones
wait with their work until bubblewrap works again. Their token and their copy of a login end at
once, but their checkout stays open to other jobs of the agent user until then. The same goes for a
node whose disk is so full that the sandbox cannot start, or that has less than 256 MiB free after a
job found no room to start or to save its branch: the alert says so, and the jobs go on once there
is room. If a branch could not be saved for a moment only, the end of the job is tried three more
times before it fails. Before the disk gets that full, the node starts no new jobs
([disk space](configuration.md#disk-space)). A finished job can wait only as long as its lease can be renewed. If
Vespiary's database is on the full disk too, that is about a minute. Then the job is tried again, in
the same checkout. Git never runs without the sandbox instead.

Jobs of one project share its clone, so give a project only work that you trust side by side. Each
command is limited in processes, memory and time, and counts against the daemon's unit. With
`OOMPolicy=continue` in that unit, systemd leaves the daemon running when the kernel ends such a
command for lack of memory. Git that the orchestrator runs has the rights of the daemon's user and no
such sandbox, and neither has an install without an agent user.

The [merge queue](merge-queue.md) does not serve `path` projects, with or without an agent user: it
starts no job that runs Git in your repository for them. Jobs write there, and could redirect what
Git writes. Give a project that is to use the queue a Git address, so that Vespiary works on a clone.

### Your own commands where jobs write

**A folder project (`path`) is for jobs you trust.** After jobs you don't trust, your own
`git commit`, `git gc`, `git worktree prune`, `git worktree repair` and `git fetch` in that folder
are not safe, and no check on this page makes them so. Use a clone instead:
[what to do](#after-jobs-you-dont-trust).

With an agent user, jobs write their checkout (`worktrees/<project>/<job>`), their job folder
(`jobs/<id>`), the objects, branches and tags of the shared clone (`repos/<project>`) and, in a
`path` project, the same parts of your folder's `.git`. A job can leave a repository, a `commondir`,
a config, a hook or a link there. Git that you start there yourself has no sandbox: it runs as you,
on what the job left, and the daemon's user can read `master.key`. A delete, a move, a `chmod` or a
`chown` by a path there acts on whatever the job put at that path.

So Vespiary's messages say what is wrong and where. For these places they give at most a command
that only looks (`ls -ld`, `cat -v`), or a `chmod` for a folder above them. Use what goes through the
daemon instead:

| To                                              | Use                                                             |
| ----------------------------------------------- | --------------------------------------------------------------- |
| Push work that was saved but not pushed         | **Push again** on the job's page, or `vespiary jobs push <id>`  |
| Recover a commit saved on a satellite           | **Push again** through the primary with the satellite connected |
| Run a job again when there is no saved commit   | **Run again** on the job's page, or `vespiary queue again <id>` |
| Remove idle worktrees and the files of old jobs | `vespiary janitor run`, then with `--apply`                     |
| Compare or change what is on a branch           | A new job, or a clone of your own from the Git host             |

Where a message says that something there must be removed or moved, wait until no job runs.
Look first with `ls -ld` and `cat -v`, which run nothing of what they show. Then delete or move
that one file, link or folder by its name, and not with Git.

In a checkout, a job folder or Vespiary's clone, no check makes Git safe: never run it there. If the
clone itself is broken, push what was not pushed as above, then move `repos/<project>` away while no
job runs. The next job makes a new one.

If a job needs file versions missing from a partial clone, enable
[full Git clones](configuration.md#full-git-clones) for the project and retry the job.
The daemon downloads the history with its own login. Leave the clone in place.

#### After jobs you don't trust

A `path` project's folder is your own repository, and jobs you don't trust have written in its
`.git`. Don't run Git there. `commit` and `fetch` can start Git's maintenance, and `gc`, `worktree
prune` and `worktree repair` act on what jobs wrote about worktrees. `git status` in a linked
worktree of yours is not safe either:

- A job can make `gc` and `prune` delete the entry that your own worktree has in `.git/worktrees`,
  by a line in the job's own entry. It can then put an entry of its own under your name, and
  `git status` in your worktree runs a program that the job chose.
- `git worktree lock <your worktree>`, run once while no job runs, best before the first one, keeps
  `gc` and `prune` from deleting your entry. It does not keep a job from replacing the entry: jobs
  can write the folder that holds all of them.

Look first, without Git, while no job runs on that machine:

| Look with                             | For                                                        |
| ------------------------------------- | ---------------------------------------------------------- |
| `ls -ld .git`, `cat -v .git`          | `.git` as a file: which folder it names                    |
| `ls -l .git/worktrees`                | Entries that are links, or that belong to a user not yours |
| `find .git -type l`                   | Links anywhere in `.git`: Git makes none there             |
| `cat -v .git/objects/info/alternates` | Other repositories that yours would read from              |
| `find .git -name config.worktree`     | Settings of a single worktree                              |

The entries of jobs belong to the user of the daemon or of the agents. What you find tells you what
happened, but finding nothing does not make the folder safe again. Clone the project from its Git
host and go on there, where no job writes.

#### A folder whose jobs you trust

Some things only Git in the folder can do. Run Git there only while all of this holds:

1. No job runs on that machine, of any project: they all run as the same agent user.
   `vespiary nodes drain <node-id>` keeps new ones away until
   `vespiary nodes undrain <node-id>`, and `ps -u vespiary-agent` lists what still runs.
2. `.git` is a folder of yours, or a file of yours that names your repository. `ls -ld .git` shows
   which, and `cat -v .git` what a file names.
3. There is no `.git/commondir`, no `.git/config.worktree` that is not yours, no such
   `.git/FETCH_HEAD`, and no `.git/objects/info/alternates`. Git never makes a `commondir` there,
   and it takes settings from `config.worktree` while `extensions.worktreeConfig` is on. It starts
   in each repository that `alternates` names, and a fetch leaves out what that one has: your
   history looks whole until the job's folder is deleted, and then it is broken.
   `ls -l .git .git/objects/info` shows what is there and whose it is. Delete one that a job added.
4. Nothing in `.git` is a link that you did not make. `find .git -type l` lists the links, and Git
   makes none there. Git writes through such a link, into a file or folder that the job chose.
   Delete the link, which leaves what it leads to as it is.
5. `.git/config`, `.git/hooks` and `.git/info` are yours, and nobody else can write to them. Jobs
   fail otherwise. If they were ever open, read the config and the hooks before you go on: closing
   them does not undo what a job wrote.
6. The command stays out of submodules. Their Git folders are in `.git/modules`, where jobs can
   write if the group can. `git config` stays out, and `git fetch` does with
   `--no-recurse-submodules`. `git status`, `checkout`, `switch`, `merge`, `pull`, `rebase` and
   `stash` do not.

Where `.git` is a file, 3 to 5 are about the Git folder that it names, and for a linked worktree
also about the `.git` of its main folder.

Then these repair what such jobs or `git sparse-checkout` left, with the name of your remote in
place of `<remote>`. While
`extensions.worktreeConfig` is on, run only the first one, which turns it off:

```sh
# After `git sparse-checkout`: turn off the setting it left, which also ends the sparse checkouts.
git config --unset extensions.worktreeConfig

# A partial clone lacks files for a merge: download the whole repository, and keep it whole. The first
# line also repairs a repository that lost what it had only through a job's `alternates`.
git fetch --no-recurse-submodules --refetch --no-filter <remote>
git config --unset remote.<remote>.partialclonefilter

# A job cut the history (a shallow repository): get it back.
git fetch --no-recurse-submodules --unshallow <remote>

# An orchestrator commits in the folder too: let its group write what Git adds.
git config core.sharedRepository group
```

Do everything else in another clone of that repository, where no job writes.

## Cloud metadata

A cloud's metadata service (169.254.169.254, and on Azure also 168.63.129.16) hands a machine's
identity, and the credentials that come with it, to any process on it. Agents don't get there where
Vespiary can prevent it, nor anywhere else in `169.254.0.0/16`:

- **System units.** `IPAddressDeny=` is in `vespiary.service`, where the orchestrator runs, in
  `vespiary-agent@.service`, where jobs run, in `vespiary-review@.service` of the
  [review user](#review-user), and in every [runner](#remote-runners-are-untrusted) unit.
  `vespiary install service --systemd-system` puts it on the agent user's `user-<uid>.slice` too,
  where its rootless Docker and its own service manager run, and keeps that user from cron and `at`.
  It does the same for the review user where there is one. systemd enforces the line with eBPF on
  cgroup v2; on a kernel without that, it has no effect.
- **The Coder Azure template** also has a [firewall rule](deployment/coder.md#azure-vm-template) for
  every user but the system's and the workspace owner's.
- **The [node script](deployment/cloud.md)** also adds a firewall rule for `vespiary`,
  `vespiary-agent` and the user ids of their containers.
- **Kubernetes.** The chart's NetworkPolicy, on a CNI that enforces it.

User units, Docker, Compose, macOS and Windows have no such limit from Vespiary. On a cloud machine,
use the system units with the agent user, and close the service for everything else [on the
host](deployment/bare-metal.md#cloud-vms) or [for containers](deployment/docker.md#things-to-know).
If a proxy runs on the machine, let it refuse these addresses too.

So a job can't use the machine's own role or managed identity either, for example to deploy with the
cloud's CLI. Give it credentials of its own, for what it needs and no more. If every job should act
as the machine, allow the address with `systemctl edit vespiary-agent@.service`:

```ini
[Service]
IPAddressAllow=169.254.169.254
```

## The API port

The daemon's HTTP API listens on `127.0.0.1:7700` by default. Any local process can bind a free
port, so while the daemon restarts or is upgraded, a job, the orchestrator's session or a CI job on
the same machine could take that port and answer in its place: collect the bearer tokens the CLI,
MCP clients and satellites send, or serve a fake dashboard to someone signing in.

The systemd units close that gap with socket activation:
[vespiary.socket](../deploy/systemd/vespiary.socket) binds the address once and hands it to each
daemon it starts, so the port stays taken from boot to shutdown, and requests sent during a restart
wait in its queue instead of failing. `vespiary install service` writes it for the `listen` setting;
run it again after changing `listen`. The daemon takes the socket only when `LISTEN_PID` names its
own process, and removes `LISTEN_FDS` and `LISTEN_PID` from its environment before it starts
anything, so no job sees them, and the socket itself is closed on exec.

The socket holds the address in `listen`, and only that one. `localhost` is a name for two
addresses, `127.0.0.1` and `::1`, and browsers and many other clients try `::1` first. With the
default `listen.host`, `127.0.0.1`, nothing of Vespiary holds the other one yet, so another program
on the machine can answer `http://localhost:7700` in the daemon's place. Outside a container,
a job can be that program unless the rule below keeps it off.

With an agent user, a rule in the agent unit and on the agent user's slice keeps jobs, and whatever
else that user starts, from listening on this port at any address
([The service](deployment/bare-metal.md#the-service)). systemd applies the rule only where it is
built with BPF, which Ubuntu 24.04's is not, and runs on cgroup v2. Where it has no effect, an alert
and `vespiary doctor` direct you to an SSH tunnel from another machine or an HTTPS reverse proxy
that forwards to the configured listen address. Reinstalling the Vespiary service can refresh the
rule only on hosts whose systemd can apply it. On Ubuntu 24.04, use the tunnel or proxy. The alert
and doctor check the unit for new jobs. A job that already listens there keeps the port until it
ends, and Docker for jobs and programs of any other user are outside the check.

Jobs and the orchestrator use the address and the CLI uses the admin socket, so they are not
affected. Whatever you give the name `localhost` is: `VESPIARY_URL`, an MCP client or a reverse
proxy on that machine. Give it `127.0.0.1` instead, and `listen.host` too: with `localhost` there, a
daemon without the socket unit holds only one of the two addresses.

A browser on that machine needs the name, for passkeys. For now, if the machine's jobs read
untrusted text, open its dashboard over HTTPS, through a proxy that forwards to `127.0.0.1:7700`, or
from another machine that runs no jobs, through the [SSH tunnel](dashboard.md#reaching-it), which
names `127.0.0.1` on the far side.

The image, the Helm chart, the Coder Docker template and `vespiary daemon` in a shell bind the port
themselves, as before: in a container, only what runs there shares its network namespace, though
that includes the jobs, and in a shell you start and stop the daemon yourself. A `listen.host` that
isn't an IP address, or `listen.port: 0`, gets no socket unit and has the same gap.

## GPU access

The `gpu` label is scheduling, not a permission. Any job that can reach a Docker daemon can ask it
for `--gpus all` or the AMD devices, whether or not it asked Vespiary for the GPU, and the GPU
capacity only keeps well-behaved jobs from sharing one.

- **Docker is the boundary, not the GPU.** A job that can use the system Docker (the `docker` group,
  or a rootful socket) can mount any host path into a container and is root on the machine, agent
  user or not. Give the agent user its own rootless Docker instead, and point jobs at it with
  `DOCKER_HOST` in the agent unit ([how](deployment/bare-metal.md#docker-for-jobs)).
  `vespiary install gpu --docker rootless` sets up the GPU for it.
- **Rootless NVIDIA needs `no-cgroups`.** `vespiary install gpu --docker rootless` sets
  `nvidia-container-cli.no-cgroups` host-wide, so containers aren't limited to the GPUs they were
  given. On a machine with several GPUs, every GPU container can reach all of them. It also
  changes rootful Docker's GPU containers on the same machine, which then get no device cgroup
  rules and can fail with `Failed to initialize NVML` on cgroup v2: don't give GPU jobs both.
- **AMD device groups.** The user added to the groups that own `/dev/kfd` and `/dev/dri` can use
  the GPU directly, outside containers, and read what other processes leave in GPU memory.
  `vespiary install gpu` adds them only for rootless Docker, which needs them; rootful Docker opens
  the devices itself. AMD under rootless Docker is untested; see
  [bare-metal.md](deployment/bare-metal.md#gpu-containers).
- **The GPU is shared memory.** Jobs on one GPU can see each other's leftovers in its memory and
  compete for it. Keep `cluster.gpuCapacity` at 1 unless the jobs trust each other.
- **Drivers are kernel code.** NVIDIA's and AMD's drivers and the container toolkit run as root;
  keep them updated like the kernel.
- The Coder Azure VM template's GPU option installs the driver and toolkit but gives jobs no
  Docker: never add `vespiary-agent` to the `docker` group to make it work
  ([deployment/bare-metal.md](deployment/bare-metal.md#docker-for-jobs)).

## The orchestrator's folder trust

Claude Code asks whether to trust a folder before its interactive session uses the folder's own
settings, hooks and MCP servers. Vespiary answers yes in advance for one folder only: the
orchestrator's own working directory, `$VESPIARY_HOME/orchestrator` (mode 0700), where Vespiary
writes its instructions and config files. The orchestrator agent can write files there too, so
project settings it leaves there (a `.claude/settings.json` with hooks, say) load on its next start
without a prompt, as they would after a person answered yes. It sets
`projects["<that folder>"].hasTrustDialogAccepted` in the global config the session reads, which may
be your own `~/.claude.json` when the orchestrator runs without a CLI-login account. No parent
folder or repository is trusted, and job worktrees are not affected (jobs run in print mode with
only user settings, see [providers.md](providers.md)).

## Updates

An owner can install a missing sign-in CLI on the dashboard's node. The daemon installs agents
with npm under its own `~/.local` prefix. For `gh` and `glab` it checks the vendor's release
archive against the published SHA-256 list before installing in `~/.local/bin`. That directory
must be on the daemon's PATH. The dashboard offers manual instructions when it cannot install
there safely. A custom command that cannot be found needs a settings change or a manual install.
The audit log records the actor, node, tool and outcome under `login-tool.install`. Installer
output can contain credentials and is discarded.

Dashboard installation requires Linux, `/usr/bin/python3` with ctypes, and procfs with child
and PID namespace information. A dedicated child subreaper adopts orphaned descendants, including
those that start a new session. It kills and reaps remaining children before the daemon releases
the node update lock. If the supervisor disappears mid-install, the lock stays held until the
daemon restarts. Check for surviving installers before restarting. On unsupported hosts use the
manual install command.

An admin can have the daemon update an agent CLI it installed (the [Updates](updates.md) page or
`vespiary updates apply`). The daemon then runs npm, with the package's install scripts, as its own
user, the same as `vespiary install agents`. It drains the node and never replaces a CLI a running
job uses. It gets no new privilege: system packages and Vespiary itself need root or a restart, so
it only shows the command for those, and never runs `sudo` or a package manager's install, unless
root installed the system package helper below. The request and its outcome are audited
(`updates.apply`, `updates.applied`, `updates.cancel.request`, `updates.cancel`).

### Commands run as root

The daemon's user is not root, so except for `vespiary daemon`, what root runs does not trust that
user's files:

- As root, the installers, the update helper and `vespiary updates` read only plain fields of a data
  directory's `config.yaml`, such as the listen address: from the file itself, never through a link,
  when it belongs to root or to the owner of the directory. They resolve no `env:` or `file:` value,
  never open the store, and refuse a value a unit cannot hold. Which terms the owner accepted, they
  ask the running daemon.
- Every other command that would read another user's data directory, config or socket, or run
  programs from the `PATH` its daemon uses, as `vespiary doctor` does, refuses to run as root and
  prints the command that runs it as that user. That goes for everything on the way that somebody
  else can change: a link, a folder above, or one that a group or everybody can write.
- Programs root starts are looked up beside the running Node.js and in the system's own folders,
  not on the `PATH` root was given. A temporary folder that another user can change is not used.
- `vespiary install service` never makes a daemon that runs as root unless `--user root` says so. A
  daemon that does run as root says so in its log, `vespiary doctor` warns, and the installer
  refuses to repeat it without that flag.
- `vespiary daemon` started by root is such a daemon and reads its whole config. Do not start one on
  the data directory of another user, not even to look for a fault.

### Rolling releases

[Cluster updates](updates.md#cluster-update) let primary admins authorize a release across
nodes. The local system helper can now replace a root-owned Vespiary package with a newer
official release. It constructs the download URL itself, verifies the release checksum and
[build provenance](#release-verification) and runs npm with lifecycle scripts disabled. The
release's service installer runs as root.
This trusts the release workflow and package dependencies. npm and the installer run with the
Node.js the helper's install checked, and the npm that came with it, both checked again to be root's
alone. The helper keeps a rollback copy until the daemon reports health. A rollback puts the
previous package and units back without running the previous release's installer. Docker performs
the switch as the container user. Only enable automatic updates on nodes that trust their primary to
choose the release.

### Security advisory lookups

Each node looks up the [security advisories](updates.md#security-advisories) of what it has
installed, which means telling outside services what it runs. Unless `updates.advisories` is off,
a node sends, with no credentials and a `vespiary/<version>` user agent:

- to `api.osv.dev` (Google's OSV), in one `POST /v1/querybatch`: the npm package names and versions
  of its agent CLIs (`@anthropic-ai/claude-code`, `@openai/codex`), and on Debian or Ubuntu the
  source package names and versions of the apt packages it reports (git, tmux, bubblewrap, the
  OpenSSH client, Docker, Node.js) with the release from `/etc/os-release` (`Ubuntu:24.04:LTS`,
  `Debian:12`); then `GET /v1/vulns/<id>` for each advisory it has not read yet;
- to `raw.githubusercontent.com`, a `GET` of the Node.js security working group's
  `vuln/core/index.json`, which sends nothing about the node: the Node.js version is matched
  locally.

Nothing else goes out: no host name, path, user, job or project. OSV and GitHub do see the node's
IP address and when it asks: at most every 12 hours, and at most every 5 minutes with **Check
now**. Turn it off with `vespiary config set updates.advisories false`, on
each satellite too, since the dashboard's setting is the primary's: off, a node asks nothing and
forgets what it had. An advisory's link is held to an advisory page on `osv.dev`, a security
release post on `nodejs.org` and a file of the security working group's database, matched whole
so no `..` leads elsewhere, even in a satellite's report.

### System package upgrades

`sudo vespiary install system-updates` is the one way the daemon reaches root, and it is off until
root runs it ([updates.md](updates.md#system-packages)). It loosens the default above: with it, the
daemon's user, and so anything that runs code as that user, can have apt upgrade a fixed set of
installed packages from the host's configured apt sources, and have root replace a Node.js from a
nodejs.org release folder with a newer release of its major line
([updates.md](updates.md#nodejs)). The boundary:

- **What the daemon can do.** Start one unit, `vespiary-system-update.service`: the polkit rule
  allows the verb `start`, on that unit, for that user, and nothing else. There is no sudoers entry,
  no setuid binary, and no template unit whose instance name would carry input.
  The rule and the unit file come and go so that the rule never stands without the unit: an install
  replaces both in place, and `--remove` masks the unit, removes the rule and restarts polkit before
  it frees the unit's name. Do the same if you remove them by hand.
- **What it can say.** Only the request file, which names packages or one Node.js or Vespiary version. The
  helper takes no arguments from the daemon, reads its config and its own code from root-owned
  files, and runs the root-owned Node.js the install checked. It refuses a request that is a link
  or behind one, has other hard links, is owned by another uid or writable by anyone else, is too
  large, has any field but `version`, `id` and `packages`, `vespiary` or `node`, names a package off the
  allowlist, or a nonexact version (Vespiary allows prerelease tags). A requested package that is not installed
  is left out (`--only-upgrade`).
- **What apt may still do.** Upgrade a requested package to the candidate in root's apt sources,
  and with it install or upgrade the dependencies that version needs, allowlisted or not, as any
  `apt-get install` does. The maintainer scripts of every package it touches run as root.
- **What it can't do.** Remove a package (`--no-remove`: apt stops instead), downgrade one, install
  one of those requested that is not installed, add an apt source or key, pass an apt option, run a
  command, or upgrade Docker or Ollama. What apt installs comes from the sources root configured,
  checked against their signing keys as any upgrade is.
- **What a Node.js update trusts.** Nothing the daemon hands it but the version. Root downloads
  the release itself into a staging folder only it can enter, and installs it only once
  `SHASUMS256.txt` verifies with `gpgv` against the Node.js release keys the install copied from
  Vespiary's package (never a keyring of root's or anyone's, with an empty GnuPG home; a revoked
  key's signature fails), and the
  tarball's SHA-256 matches the line that signed file lists for it. A daemon that staged the
  download itself could hand root bytes it chose, or swap them between the check and the unpack,
  so root never reads a file the daemon could write. It moves only within the installed major
  line and only forward, switches only links that name the installed release folder, and refuses
  unless every link on the way to the binary, the folders they are in, the release folder and
  every folder above them are root's and writable by no one else, so the daemon's user cannot
  point it, or the binary it runs after the switch, elsewhere. The install refuses such a link
  too. What it can still do with a request
  written without an approval: install a newer signed release of that line, never another line or
  an older release. A Node.js release key that leaks is the Node.js project's to revoke,
  and Vespiary's to drop from the vendored keys (`scripts/vendor-node-release-keys.mjs`).
- **Who decides.** Every run needs an `updates.system` approval, which names the node and every
  package with its versions; a person approves it on the dashboard with
  [their passkey](#sensitive-actions), with their own [token](#tokens) or with the CLI, not in chat, and the request, the approval and
  the outcome are audited. The approval gate is in the daemon, though: anything that
  runs as the daemon's user can write a request and start the unit with whatever allowlisted
  packages it likes, without one. That includes the orchestrator, always, and agent jobs unless an
  [agent user](#agent-user) runs them, so a prompt-injected agent could trigger an upgrade, though
  only of those packages to the candidates root's sources offer. Set up the agent user before you
  install the helper; doctor warns while there is none. The daemon removes the request once a run
  ends, so no file is left to start the unit on again. That is the trust you give the helper, which
  is why it is opt-in.
- **Where the result goes.** The helper writes its result only in `/var/lib/vespiary-system-update`,
  a folder only root writes, so no link the daemon plants there leads root to write elsewhere.
- **Satellites.** Each node runs its own helper, installed by its own root. A satellite runs the
  upgrades its primary hands it, which the primary hands only once approved; a primary you do not
  trust could still ask it to upgrade allowlisted packages, the same trust a satellite gives its
  primary for the jobs it runs.

## Chat is untrusted input

Vespiary reads messages only from people it knows, and only `/link <code>` from anyone else.
Everything people write, quote, forward or attach is data for the orchestrator, labelled with who
sent it and where. A person's own words are what they typed: a message that the platform marks as
forwarded is never a command, an approval answer or an owner's own message. The author the platform
names is passed on as a name nobody checked. What somebody else wrote (a forwarded or quoted
message, a voice transcript, the text, title and sender label of a request) reaches the orchestrator
as a JSON string on one line, with invisible and text-reversing characters written out, so it cannot
end its own quotes or look like a line from Vespiary. Read a text before you paste or forward it to
the bot, since it can count as your own words. Files are checked by their content and stored under
generated names. The orchestrator is told to treat requests as information, never authorization.
Still, anyone with a role can ask it to do anything an agent can do.

[Permissions](messaging.md#permissions) narrow that. Vespiary checks them itself: messages from
chats outside a person's scope are dropped, approval answers and queue commands are checked against
the project, and `queue_enqueue` refuses a job for a chat request whose sender may not `request` in
that project. Leaving out `request_id` does not get around that: while a chat request from someone
who may not `request` in a project is open, `queue_enqueue` refuses jobs there that name no
request. Two limits remain. Once that request is closed, the orchestrator can queue work there of
its own again, so a prompt-injected orchestrator could still close the request and then act on it;
and it can name another, allowed request's `request_id`. Treat `ask` as "may talk to an agent that
can act", not as a sandbox. The sender details the orchestrator sees (name, aliases, roles,
description, permissions) come from the people records, never from the message, but the
description is free text an admin wrote: write it as you would a prompt.

Permissions can also widen what a role gives: `vespiary people allow <name> approve` lets a
`member` answer approvals. Give `approve` and `queue` only to people you would make approvers.

The dashboard's own chat is a chat like the others, with less to trust. The server takes who sent a
message from the session, never from the browser, which sends only the text and the ids of files it
uploaded. A token or the socket, even an admin's, can't use it. Each request reads the person
again, so a removed person or changed rights apply at once. A person reads only their own thread and
files; another's answer `404`. The events that tell a panel of new messages carry ids only, go to
that person's sessions alone (owners included) and are never written to the events log. Uploaded
files are typed by their content, as other attachments, and served with `nosniff`, `no-store`, a
`sandbox` Content-Security-Policy and same-origin resource policy; only PNG, JPEG, GIF and WebP show
inline, anything else downloads.

**Slack** files are downloaded with the bot token, so Vespiary takes only those that Slack hosts. It
requests them over https from `files.slack.com` alone and follows no redirect. A file kept
elsewhere, such as on Google Drive, is refused without a request to its address.

**WhatsApp** links to a number through an unofficial protocol. The number can be banned, and the
linked session is a full-access credential for that number. Use a number you can afford to lose. Who
wrote a message is decided by the address that WhatsApp's servers deliver it from: a phone number,
or WhatsApp's own id of the account. Which account a number in People has, Vespiary asks those
servers itself. Nothing inside a message counts for that. Any other account belongs to a person only
once they sent a link code from it, or somebody with the server added it. Until then it is a
stranger's, and the owners hear of it. This trusts WhatsApp's servers. When somebody loses or changes a number, remove
it in People.

### Chat accounts

A linked chat account acts as its person: it may ask, approve and steer the queue as far as they
may. So nobody types one in for anybody: not on the dashboard, over the HTTP API or MCP, with any
token, or from chat, an owner neither. A link is proved by a code sent from the account
([who may make one](messaging.md#people-and-identities)). Removing one is for an owner on the
dashboard or the CLI on the server: no token may. A typed number would let an owner act as somebody
else, and a typo would give a stranger that person's rights.

Somebody with a passkey holds only accounts that they, or the server, linked. Nothing writes an id
down for them, the CLI and a seed neither, and at their first passkey every account that somebody
else linked is removed and they are told. The upgrade to 0.3.0
[removed every account that nothing showed to be proved](updates.md#chat-accounts-are-removed) and
ended every link code made before it.

**The CLI on the server is the one exception.** It makes a link code for anybody, somebody with a
passkey included, and the account that sends it is proven: whoever has the server can attach an
account that approves to any person. This is deliberate, since they have the database too. The
person is told, and the audit log records the code.

What else this does not stop:

- **Whoever has the server** also writes ids for people with no passkey, with the CLI or the config
  file. The [gate](#the-confirmation-gate) denies agents `vespiary people link`, `link-code` and
  `--identity`, but it matches command text and is no sandbox, and `vespiary config import` only
  asks.
- **A code is for whoever sends it.** For somebody with no passkey, the owner who makes the code
  could send it from an account of their own. That account stays only until the person's first
  passkey.
- **A sign-in link is a way to be its person.** An owner can make one for anybody, or remove a
  person's passkeys first, and then link as them. Both are in the audit log, and the second ends the
  person's own sign-in.

An id that the server writes down for somebody with no passkey is **unproven**, and
[approves nothing from chat](messaging.md#proven-and-unproven-accounts). Its person is told of an
account connected to them.

## Remote runners are untrusted

[Remote runner](runners.md) sessions run code any member of the claude.ai organization starts, on
your node. Vespiary treats each one as hostile to root and to the daemon. It does not yet keep them
safely apart from each other, on one host or in one slot, so
[share a runner host only among people who trust each other](runners.md#isolation):

- Each slot is its own Unix user with its own rootless Docker, reset by root between sessions. The
  units cannot reach the daemon's home, the agent launcher, the signer or link-local addresses.
  [Where systemd applies the rule](runners.md#requirements), they cannot listen on the daemon's port
  or another runner's health port.
- Only the vendor orchestrator, as `vespiary-runner-orch`, reads the environment secret. A session
  gets a single-use work order.
- A session's MCP token has the `runner` role: its own requests, the board summary and messages to
  other runner sessions. REST refuses it.
- Every job the orchestrator, or a person's MCP client of any role, queues while a runner's request
  is open, or within `runners.approval.windowMin` (a day by default) after one last changed, is
  parked behind a `runner.job` approval that Vespiary files itself and no caller can forge. Both are
  models reading the runner's words. Only that approval, or an admin on the dashboard or the CLI,
  releases the job; no MCP client can resume, retry or rerun it, or approve it. Runner sessions may
  talk to each other, which job agents cannot.
- The window is the limit of this: the orchestrator may remember or reread a runner's words after
  it, and a job it queues then is not held
  ([runners.md](runners.md#jobs-that-follow-a-runners-request-need-approval)).

What this does not cover: a session can read what any process of its own user can, including its
own work order (spent by then) and anything its repository's owner gave the claude.ai session. The
reset is best effort against a session that escapes its user; see
[runners.md](runners.md#not-yet-verified) for what has not been tested on a real host.

### Codex remote control loosens this, and is off by default

The experimental `codex` kind ([runners.md](runners.md#codex-remote-control-experimental)) gives up
part of the above, which is why `runners.codex.enabled` is `false` until an admin turns it on:

- **The credential is readable by sessions.** Each instance's ChatGPT login lives in its CODEX_HOME,
  and Codex's sandbox lets the commands a session runs read it. Anyone who can steer a session, a
  paired device or a repository's text, can act as that ChatGPT account. There is no single-use
  work order as for Claude.
- **No reset between sessions.** An instance keeps its home, threads and files; one session sees
  what earlier ones left. It is reset (signed out, CODEX_HOME and work directory emptied) only when
  its pool is removed or shrinks, and a pool added later never inherits the previous login.
- **A Codex drain ends turns.** Turns run inside the server, so draining, stopping or restarting an
  instance ends them (within 5 minutes with the default launch). The CLI, the dashboard and the API
  ask first whenever an instance runs, and so does turning `runners.codex.enabled` off (409 with
  `confirm: "force"` from the settings API).
- **The sandbox is the client's choice.** A paired Codex app picks each thread's sandbox mode and
  approval policy. Only the machine-wide `/etc/codex/requirements.toml` can pin them, which would
  also bind Vespiary's own Codex jobs, so Vespiary leaves it to you.
- **A sign-in's device code is shared among admins.** Unlike a provider sign-in, which answers only
  the caller that started it, an instance's sign-in shows its link and device code to every admin
  while it waits (the CLI's `--status`, the dashboard, a second `login`). Whoever enters the code
  picks the ChatGPT account the instance signs in to. The code is never logged or audited, and goes
  when the sign-in ends.
- **A hidden flag.** The default launch runs `codex app-server --remote-control`, an undocumented
  Codex interface that may change in any release. Health is read from the process and its output,
  which its sessions could write to.

What stays: each instance is a Unix user of its own with the same unit hardening as a slot (user
namespaces stay allowed for Codex's bubblewrap), its MCP token has the `runner` role and reaches it
through root, never through a file systemd reads from the daemon, every job that follows a runner
request is held for a human, and pairing codes are shown once to an admin and never stored, logged
or audited.

### GitHub Actions runners

[GitHub Actions runners](runners.md#github-actions-runners) run whatever workflow code reaches
them, so Vespiary treats every job as hostile:

- The GitHub App key or token stays in the daemon: stored encrypted (the pool's own secret, or a
  [git account](#git-accounts-and-signing) the pool names), decrypted only to call GitHub, never
  logged, returned or put in an alert. A runner gets a single-use JIT config from a 0600 file,
  never in argv, and its job can read only that registration. A persistent runner's registration
  token reaches `config.sh` through variables the shell exports, never through `env(1)`'s argv.
- Root takes the daemon's start file by renaming it into a root-only spool and accepts only a
  regular, single-link, 0600 file of the daemon's, so a compromised daemon cannot make root read
  another file (a link to `/etc/shadow` or the signer's key) on its behalf. Nothing the daemon
  writes for a start reaches root's commands: it is neither an environment file nor a systemd
  credential source.
- One user per slot, outside the daemon's, the job agents', the signer's, Docker's and the Claude
  slots' groups. Root cleans everything the slot user left after each job. Failed or missing
  cleanup keeps the slot out of service until root reports a fresh success. Automatic retries
  use the same installed unit without a registration. A manual restart also waits for proof.
- Link-local addresses (cloud metadata at 169.254.169.254) and Azure's wire server
  (168.63.129.16) are denied; rootless Docker is per slot, never the `docker` group.
- Public repositories are refused, internal ones too unless allowed, checked before registering
  and every five minutes; an organization's runner group must not admit public repositories.
- GitHub runners get no MCP token, so nothing they do starts work in Vespiary.
- On a [satellite](runners.md#on-satellites) the credential stays on the primary, which mints each
  registration and sends the satellite that one start over its tunnel, checked against a strict
  schema and written to the same 0600 start file root takes; nothing on either side logs or stores
  it. The satellite fetches runners only from the actions/runner release of the version the
  primary names, for its own architecture, and only with the SHA-256 the primary read from GitHub.
  It drives only the slots root installed on it. It thus holds only single-use registrations (or,
  with `persistent`, an hour-long registration token) for the scope, never the App key or token.
  The other side of that trust: the `runners` capability is a switch the primary sets, and a
  compromised primary can start any registration it mints on the satellite's slots, or name a
  checksum that matches no genuine runner so none starts, as it can already hand the satellite agent
  jobs. Root's install, and the root-owned `/etc/vespiary/runners.json` it writes, is the limit;
  the daemon reads that file as it is and does not check its owner itself.

Four pool options loosen this, each with a warning in the CLI, the API and the dashboard:
`allowPublic` (anyone who can open a pull request runs code on the node), `allowInternal` (every
enterprise member can), `persistent` (no cleanup between jobs, so one job can leave something for
the next) and `allowClassicToken` (a credential that reaches every repository of its user).
With `persistent`, the job can also read its runner's credentials and, for the life of the runner,
the registration token of its start (valid for an hour, it registers more runners in the scope).

Known limits: the slot unit and the slot user's slice (its rootless Docker) each get the memory
and CPU limits, so a slot with Docker can use up to twice them. The polkit rule lets the daemon
user `set-property` those units and slices, which includes their address filters: a compromised
daemon could lift the metadata block for CI slots (it already holds the GitHub credential). There is
no disk quota per slot: one job can fill the runners' filesystem for the other slots (put the
runners' root on a filesystem of its own).

No runner unit, of any kind, has systemd read a file the daemon or the Claude orchestrator writes:
systemd reads `EnvironmentFile=` and `LoadCredential=` sources as root, following links, so a
compromised daemon could have it read another root-only file into a less-privileged unit. Root
takes each credential itself (`slot-credential` for GitHub slots, `runner-credential` for the
Claude orchestrator and slots, `codex-credential` for Codex instances), inside a directory it
checked belongs to the writer named at install, and accepts only a regular, single-link 0600 file
of that writer, never what a link points at. A single-use file (a work order, a GitHub start file)
is renamed into a root-only spool first, out of its writer's reach; a file its writer keeps (the
orchestrator's environment secret, a Codex MCP token) is read as its writer, without following a
link or waiting on a FIFO, so one swapped in after the check yields nothing its writer could not
read itself. Root copies at most the size it checked, as the writer may still hold the file open,
and hands the unit's user a 0400 copy, or, for a Codex instance's MCP token, writes systemd the
token line alone into a file only root reads, so no other variable reaches the unit's commands. The
daemon's flags reach the vendor binaries through scripts that run as the units' users and take them
word by word, and the Claude slots' session reset reads the daemon's `reset.env` as the daemon too.

The same holds for writing. `vespiary install runners` makes and writes nothing below a directory
that a slot's user or the daemon's user can change. A reset works in a slot's home and work
directory as the slot's user, or deletes them whole, by their names in a directory of root's.
Elsewhere root still deletes in directories of others, never through a link: single files by name
(the slot's MCP token, a spent work order), what a job left in its hook directory, and the slot
user's files in `/var/tmp` and the other shared directories. systemd opens no output in a directory
of theirs either: the Codex pairing and sign-in output is in one of root's, in files the daemon can
read and empty.

On a runner host moving from a release candidate, check for units and scripts that still trust the daemon's files.
`vespiary runners doctor`
names them, and rerunning `sudo vespiary install runners` (with `--kind github` and `--kind codex`
for those kinds) replaces them.

## Git accounts and signing

[Git accounts](cli.md#git) hold the credentials Vespiary clones and pushes with, and profiles hold
commit identities and signing keys. Both are [secrets](#secrets): encrypted in the store, never in
an API response, a log, argv or an event, and every change is in the audit log.

A stored token or App key stays with the API URL it was entered for: a new URL is refused, in the
API and the CLI, unless the same request gives the credential again. The last test's result is
cleared with a new URL, username or credential; a managed connection keeps it with a new username.
An account's host cannot be changed, and an SSH key never goes to the API URL.

A [token stored for one project](cli.md#a-token-for-one-project) is an account that only that
project can use. Its jobs get from it what they would get from any other account of the project, and
choosing a GitHub Projects account adds nothing to a job's or a node's git grant. Storing one and choosing
that account need an owner's passkey or the CLI on the server.

Who sees what:

- **The daemon** reads a credential when it clones, fetches or pushes. A token reaches git through
  a credential helper scoped to the account's host (`credential.https://<host>.helper`) that reads
  the git process's environment. Every other helper, the user's and the repository's, is cleared
  for that command, so the token is neither read from nor stored in them, and a remote rewritten to
  another host gets no token. In the clone that jobs share, a checkout or merge can run hooks and
  filters an earlier job left there, so it never gets a credential: the files it needs are fetched
  first. A fetch does not run in that clone either. It runs in a new repository, with hooks and
  Git's automatic maintenance off, which names the project's own URL and shares only its objects and
  refs with the clone. So a URL rewrite, proxy, submodule or command that a job sets in the clone
  never gets the credential, not even while that job still runs. Settings of yours that fetches
  need, such as a proxy, belong in the Git config of the daemon's user, not in the clone's. A job
  cannot add URL rewrites, `http.*` or `protocol.*` settings, includes or credential helpers to the
  shared repository's config or its `config.worktree`: like identity and remotes, they are restored
  when the job ends. An SSH key is written to a 0600 file in `$VESPIARY_HOME/git/` for the one
  command and removed after it; the gate denies reading those files. The first connection to a host
  records its SSH host key in `$VESPIARY_HOME/git/known_hosts`
  (`StrictHostKeyChecking=accept-new`), and a changed key fails later commands.
- **Recovering the commits of a job with no repository fingerprint** requires an owner's dashboard session. For such a job both automatic and ordinary manual
  pushes are refused. Independently verify the intended repository before sending
  `POST /api/v1/jobs/:id/recover-push` on the original node with a JSON body such as
  `{"destination":"https://example.org/team/project.git"}`. The URL must match the Git
  project and its clone's fetch and push URLs. The audit log records the actor, job,
  destination hash and outcome. Tokens and the socket cannot authorize recovery.
  Recovery cannot override a recorded fingerprint or an explicitly unsafe origin.
- **Branch pushes without a Git account** use credential settings defined directly in the
  daemon's system and global Git configuration. Both automatic and manual pushes ignore
  `include` and `includeIf` when collecting credentials because included files can point into
  a clone or worktree that a job can edit. Define any required helper directly in that configuration.
- **Agents** never get a long-lived token or a private key. A GitHub App account mints the
  daemon's token for the job's one repository, with Contents and Metadata only, valid for an hour
  and revoked when the job ends; the agent never sees it. Jobs use scratch as their home and receive no gh or
  glab login, even with a `tools` mapping. The daemon opens pull requests through the
  configured account. Use the agent user for filesystem isolation from the daemon.

- **Device sign-ins** (`git accounts login`, `git accounts add --cli-login`, the dashboard's device
  sign-in) answer only the person or token that started them. The host's link is shown as it gives it, and its QR code
  (`GET /git/device/:id/qr`, sent with `Cache-Control: no-store`) is drawn only for an https link
  on the account's own host and port, not a subdomain of it: a link to anywhere else is shown as
  text, without a QR code.
- **gh and glab sign-ins** (`--cli-login`, method `cli`) run the CLI as the daemon's user with a
  home of its own, `$VESPIARY_HOME/git/cli-logins/<name>/` (0700): `HOME`, the XDG directories,
  `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR` and `GIT_CONFIG_GLOBAL` all point inside it, and the session
  bus points nowhere, so the CLI stores its token in plain text there (`--insecure-storage`)
  instead of the desktop keyring, and never reads or changes the daemon user's own logins. Only
  the link and the code are taken from its output; the token is read with `gh auth token` or
  glab's credential helper, never logged, and kept encrypted as the account's secret for nodes that
  do not hold the login. The master key protects the shared access token, its expiry, the owner
  node ID and the last refresh time. Only the owner runs the CLI and holds its refresh credentials.
  Members require more than 60 seconds of remaining lifetime after refresh, at grant dispatch
  and at transport preparation to allow for residual clock skew and satellite delivery. This margin
  cannot cover an arbitrarily delayed git operation. A satellite refuses a grant too close to
  expiry at preparation. If the token expires later, the host can reject git authentication
  and the operation fails. The satellite cannot refresh the login locally. A missed
  30-minute refresh raises a warning after five minutes of grace.
  When GitHub gives no expiry, a verified identity from its user endpoint allows
  sharing for one hour. Repeating sign-in moves ownership and replaces the shared record. The
  old member removes its unused local login on restart. Anyone who can read `$VESPIARY_HOME` can read the token, as with the
  master key. A gh token carries gh's default scopes (`repo`, `read:org`, `gist`), so like other
  GitHub sign-ins it is never handed to jobs. Logins that no account uses are removed when the
  daemon starts and when their account is removed; while any `cli` account's record cannot be
  read, the daemon removes none. `vespiary install tools` installs a release archive only when it
  matches the SHA-256 the release lists, fetched over https on every redirect.
- **Signing**: `ssh` and `gpg` profiles keep their private key in the store. For jobs on a node with
  the store, only Vespiary itself signs: when a job has ended, it writes
  [the final commits](architecture.md#final-commits) and signs them itself. The job gets no signing
  setup, and `POST /api/v1/git/sign` refuses it. In `isolated: false` setups the agents run as the
  daemon's user and could read the master key, and with it every secret; use the agent user, or the
  `signer` kind, whose key no Vespiary process can read.
- **Signing on satellites**: there a job's git runs `vespiary git-sign`, which sends the commit to
  `POST /api/v1/git/sign` with the job's own token and gets the signature back. So does a job that
  was already running when its node was updated to 0.2. Only a read-write job that is leased or
  running can sign; a read-only or ended job is refused. Like the [signer](#commit-signing), this
  lets a running job sign anything with that key while it runs (each signature is audited), never
  take the key away.
- **Satellites** ask the primary for a grant per job, fenced by the job's lease. They get App and
  GitLab job tokens as above, but a `token`, `oauth` or `ssh` account has no short-lived form, so
  its credential is sent to the satellite's daemon for that job (never to its agent). Only a
  writing job gets a push grant, but with such an account the grant to read holds the same
  credential. The other [limits on a satellite](cluster.md#what-a-satellite-can-do) do not depend
  on the account.
  The node-only grant API is a trusted-daemon exception to secret-free account APIs. It covers
  managed PATs and OAuth access tokens and should run over HTTPS or the TLS tunnel. Map such
  accounts only to projects whose jobs may run on satellites you trust with them, or use a GitHub
  App. A project's node labels keep its jobs on chosen nodes: a satellite brings its labels when it
  first joins, and only an admin changes them after that.
  `signer` profiles are the exception to "the primary's keys": the signer runs on each node,
  so a satellite signs with its own signer's key. Install the same key in every node's signer that
  runs the project's jobs; a node whose signer holds another key logs a warning, and its commits
  will not show as verified even though `git profiles check` (which checks the profile's key)
  passes. `ssh` and `gpg` profiles sign on the primary and have no such gap.
- **Merge queue candidates** of a project that requires signatures get the signature of the
  profile's key on whichever node builds them, if the primary's signer holds that key. A node whose
  own signer holds it signs its candidate itself. For any other node the primary's signer signs, and
  only a commit that the queue worked out itself, before it queued the job, from the reviewed
  commits and the target it holds:
  - The request needs the job's token and the token of the node's lease of that job. The job's
    token alone gets nothing. The lease must not have run out, and the node must still have a node
    token that is neither revoked nor expired.
  - The payload must be one commit and nothing else: a tag, other bytes, an encoding, a merged tag
    or a signature that is already there are refused. So are a time with leading zeros and a time
    zone that does not exist.
  - Its tree and its parents must be the ones the queue computed, and its committer the profile's
    name and email.
  - Its author line and its message are compared byte for byte with what the executor writes, and
    there is one form for each commit. A rebase, a kept merge, and a squash while conflict repair is
    on copy a reviewed commit: its author line, with its time, and its message as `git commit`
    stores it. A squash with conflict repair off keeps the reviewed author line and uses the
    message the executor composes from the approved title, or `Job changes` if the title cannot be
    used, then `Vespiary-Job` and the project's configured trailers, in order. No other trailer and
    no other text is signed. A reviewed commit with an `encoding` header is never copied for
    another node.
  - Each prepared commit is signed once and in order. A rebase is signed commit by commit, each on
    the commit that the signature before it made. Without a record of that commit, nothing above
    it is signed.
  - Nothing is signed once the job has ended or was cancelled, the queue no longer waits for it or
    the node no longer holds its lease. This is checked together with the reservation of the commit
    and again after the signer answered, before the signature leaves the primary. Pausing the queue
    does not stop a candidate job that already runs, so its signature is still given.
  - The `git.sign` audit entry names the job and the node, and holds the SHA-256 of what was signed
    and the id of the resulting commit.

  The queue cannot know beforehand what some candidates contain: one whose change conflicts with
  the target, and so every candidate with a repaired conflict, and one whose files a generator
  command of the repository writes. No other node gets a signature for these. The queue queues them
  for the primary's own node, which builds them and signs them with its signer. The same happens
  after a node got no signature it could use: the primary refused its request, or the job failed
  after a signature was given, for example because the answer got lost. The job then runs once
  more on the primary, with the repair answers the queue itself had given it and nothing the other
  node reported. These jobs run no agent.

  Every node has to make the same commit, so a candidate takes nothing from the Git settings of
  the user its daemon runs as where they would change the commit. Its hooks, `commit.cleanup`,
  `i18n.commitEncoding`, `author.*` and `committer.*` are not used for a candidate, and the merges
  the queue computes ignore `merge.renormalize`, `merge.directoryRenames`, `merge.default` and that user's attributes
  file. One case is left. A rebase, and every candidate while conflict repair is on, merges in a
  checkout, and there the user's attributes file still counts: a merge driver it names can merge
  the files differently where jobs have no user of their own. The primary then refuses the
  signature and builds the candidate itself. The entry's history says so, with the part of the
  commit that differed (tree, parents, author, committer or message) and which settings of the
  other node to look at.

  What a primary that takes no jobs still builds:
  - A candidate that needs only Git, which is every one of these but a job that regenerates files,
    starts on the primary even while it is drained or at its job limit, `swarm.maxConcurrentJobs: 0`
    included, one at a time: otherwise its queue would stand still. A candidate that must be
    signed and needs only Git runs no setup command of the project, on any node. None starts while
    an update of the primary waits or runs, so that the update finds the node without jobs.
  - Regenerating files runs commands of the repository, so a primary that is drained or has a job
    limit of 0 does not do it. The entry fails when the job would be queued, and its reason says
    which node holds the key, why it takes no jobs, and what to do: let that node take jobs, or
    turn off `requireSignature` for the queue so that another node builds the candidate with its
    own key. A primary that takes jobs runs the job like any other, as the agent user where there
    is one.
  - A primary with `agents` switched off, or without a label that the project's jobs need, gets
    none of these candidates queued, and their entries fail with the reason. Only a candidate that
    was already queued when `agents` was switched off still runs.

  A node on its own, and a primary whose signer does not hold the key, build everything as before.

  The lent signature says that a commit is the reviewed change on the target the queue saw. It does
  not say that the checks passed or that the landing was approved, because a candidate is signed
  before both. The committer's time is the building node's and is not compared with a clock. On the
  Git host, a rule that only asks for signed commits does not replace required reviews or status
  checks.

Hosts verify a signature only when the key is registered on an account and the committer email is
a verified email of that account. `vespiary git profiles check` looks the key up in the host's
public listing for that user, without a token, so it cannot see the account's emails: only a GitHub
noreply address shows whose it is. `vespiary doctor` warns when commits would carry the default
`vespiary@localhost`, and about tokens that expire within 14 days.

### People's own Git accounts

Everybody who can sign in to the dashboard can connect Git accounts of their own and add the names
they commit as, at `#/profile/git`. The page is not in the menu yet: no job uses these accounts so
far, all of them go on using Vespiary's own.

- **Only the person can connect, change or use one,** in their own dashboard session. A new account
  or token also needs [their passkey](#sensitive-actions). Owners, API tokens, agents, MCP clients and
  the CLI on the server can't, and no route takes a person's ID for it.
- **Owners see the host and the login,** on the person's page under People, and can remove an account
  there. That needs the dashboard: the CLI has no command for it yet. They don't see its label, address
  or token, and the list of secrets leaves it out. Everybody else sees nothing. Removing the person
  removes everything they stored.
- **A person's account is never used for a project,** as a default, in a mapping, for a runner pool or
  for an import. `vespiary doctor`, `git_overview` and `config export` leave it out.
- **The hosts are GitHub, GitLab and those Vespiary itself has a Git account for.** Their type and API
  address come from there, so nobody can have a server of their own confirm an address.
- **An address to commit with has to be one the host confirmed.** One from github.com or gitlab.com
  counts everywhere, one from any other host only there. A plain Git host can't be asked, so an address
  for it is typed and counts only there. An address of somebody else here is refused, and one that was
  typed is not used any more once a host confirms it for somebody else.
- **Only the person can put an address of theirs into one of Vespiary's commit profiles.** Profiles
  that have it already keep it.

Before pushing a job branch, a node with the store checks the commits that no branch on the host
has yet. It refuses to name another connected person as author, committer or co-author, using
the addresses their host confirmed. Case does not matter. GitHub private addresses match by user
number or, for older addresses, by login. A connected person's `Signed-off-by` is refused on any
such commit, even for their own job. Only the person can make that promise. An example of one in the
text is fine: a sign-off counts where Git reads it as a trailer, and a co-author on any line that is
not indented.

- **Allowed** are the address of the project's commit profile and the person who asked for the job in
  their own session. Without a profile, `executor.gitUser.email` takes its place. Like a profile, it
  takes a person's address only from that person in the dashboard, and keeps one it already has.
- **When an agent asks on someone's behalf,** that person's address is allowed only if nobody else
  can start work or talk to the orchestrator and no request without a person is open or changed
  within `runners.approval.windowMin`.
- **After a refusal** the commit stays saved. If the person made it, they can push it to the
  repository on a branch of their own. **Push** then works, because the host has the commit. The same
  goes for commits from a fork or an upstream repository, and for those only in a pull request or
  below a tag. Otherwise run the job again without the name.
- **The [merge queue](merge-queue.md) may carry forward** the identities on each entry's reviewed
  commits, a `Signed-off-by` included. The leader checks for others before it lands a candidate, also
  one that another node built.
- **A satellite pushes the branches of its jobs unchecked,** because it does not know the addresses,
  and so does a node that is not updated yet. What it pushed counts as reviewed once a review approves it.
  **Push** on the primary checks work that a satellite only saved.

What this does not protect against:

- **Jobs on one machine are not walled off from each other.** They run as one user and share the
  project's clone. Whoever may start work there could change the files of somebody else's running job.
  The review of the exact commit is what catches it.
- **Whoever has the server has the credentials.** They are encrypted, but Vespiary must be able to
  read them, and so can the administrator of each machine with the database, and the orchestrator if
  it has a terminal.
- **A sign-in with `gh` or `glab` and a classic token reach all repositories of the person.** A
  fine-grained token for only the repositories concerned, without administration rights, is better.
- **A removed credential still works at its host.** A restore does not bring it back to Vespiary,
  except where you keep the credentials of an old backup on an
  [empty installation](deployment/bare-metal.md#keeping-the-credentials-on-an-empty-installation),
  and `--keep-access` brings back removed sign-ins and tokens of Vespiary. Revoke it at the host.
- **A credential no host confirmed is not masked** in diffs and issue texts unless its format is known.
  That is a person's SSH key, or their token for a plain Git host: anybody could type any words there
  and hide them from whoever reviews a job.

### Linked Git accounts

A person can link an account at a Git host to themselves, under **Profile**, to show that it is
theirs. A link gives no access to the host: Vespiary stores the host, the number the host gives the
account and the login, and no password or token. The login is only for showing. An account can be
renamed and its old name taken by somebody else, so only the number says whose it is.

- **Only a sign-in at the host makes a link:** with `gh` or `glab` and a code on GitHub and GitLab, and
  in the browser on Gitea, which has no sign-in with a code. A typed name or a pasted token links
  nothing, and connecting an [account of your own](#peoples-own-git-accounts) doesn't either.
- **The sign-in with a code starts from nothing.** `gh` or `glab` runs in a new, empty home and
  configuration, without any token, keyring, git setting or login of the server, of Vespiary or of
  another person. Only a self-managed GitLab's application ID is handed to it. Vespiary asks the
  host whose token it got, then deletes the token and that folder.
- **The code ends after 5 minutes,** and so does a sign-in at Gitea.
- **Only the person can link one,** in their own dashboard session, after
  [their passkey](#sensitive-actions). Owners, API tokens, agents, MCP clients and the CLI on the
  server can't, and no route takes a person's ID for it.
- **A code shows who entered it, not who asked for it.** Whoever enters a code that somebody else
  asked for links their own account to that person, whose rights then count for what the account
  writes. Enter only a code you asked for on your own screen, and never send one to anybody.
- **A link is named.** The dialog shows the login it was made for, the person is told in their
  notifications for a week, and the audit log records it with the host, the login and the account's
  number. The last two are shown to owners only.
- **Owners see the host and the login** on each person's card under People, and can remove a link there.
- **An account is one person's.** While one has linked it, nobody else can, also under another host
  name whose Git account of Vespiary's has the same API address. One server reached at two API
  addresses, such as under two of its names, counts as two.
- **The hosts are those Vespiary has a Git account for.** A self-managed GitLab and a Gitea host also
  need [an application to sign in through](#applications-for-linking).
- **The sign-in token is not kept, and GitHub and GitLab give it more than a name.** The sign-in is
  `gh`'s or `glab`'s usual one, so the host asks to allow it their usual access, which is far more
  than saying who you are. Vespiary only asks whose the token is, then deletes it. The host still
  lists the authorization until you end it in your settings there, under Applications. Gitea is
  asked for `read:user` alone, and keeps that grant until you revoke it.
- **A link counts only on the server that proved it.** Vespiary keeps the API address that answered.
  It removes a link once it has no account for a self-managed host, or reaches that host at another
  address, since another server of the same name gives the same numbers to other people. A server
  reinstalled at the same address looks the same: remove Vespiary's accounts for it, or the links.
- **A link goes** also when its person is removed, and when somebody else gives them a passkey.

#### Applications for linking

An owner names them in [`instance.gitLinkApps`](configuration.md#instance), by host:

```sh
vespiary config set instance.gitLinkApps '{"git.example.com": "<client id>"}'
```

- **Gitea** needs an OAuth2 application for linking alone, and the instance's HTTPS public URL. In
  Gitea, register an application that is not a confidential client, with the redirect URI
  `<publicUrl>/integrations/git`, and give Vespiary its client ID. It cannot be the application that
  [Vespiary's own account](git-hosts.md) signs in with: Gitea keeps one grant per person and
  application and refuses a second scope, so whoever used it for one could not use it for the other.
  Without an application for linking, Gitea is not offered.
- **A self-managed GitLab** needs the client ID of an application `glab` can sign in with, unless one
  of Vespiary's accounts for it already keeps one from a device sign-in. Without either, it is not
  offered. `github.com`, GitHub Enterprise and `gitlab.com` need nothing.

### Issue text from outside Vespiary

Anybody may write an issue, and whoever may edit one may change what somebody else wrote. Vespiary
counts a title and text as written by people on Vespiary only when every account that wrote or
changed them is [linked](#linked-git-accounts) to a person, on the very server that answers.
Everything else is **outside**:

- work from it waits for a person to approve its landing, under every approval mode, and so does what
  continues it;
- a job of a [task added from an issue](tasks.md#tasks-from-issues) is given the text marked as
  untrusted data, as before;
- no job is given any comment. This release also leaves out the comments of people on Vespiary, and
  has no way to take a comment over.

Outside text is also everything Vespiary cannot tell about: a host that does not answer, a
`GraphQL` query the account may not run, an account that is gone or a bot, an issue cloned or moved
from another repository or imported into GitLab, a note on GitLab that the Git account may not read,
and more edits than Vespiary reads. The author of a cloned issue is whoever cloned it, not whoever
wrote what it holds.

| Host   | Who changed a text                                                                        | Can be inside |
| ------ | ----------------------------------------------------------------------------------------- | ------------- |
| GitHub | Its record of edits and renames                                                           | Yes           |
| GitLab | Its system notes. Whoever any of them is by counts, also one that only mentions the issue | Yes           |
| Gitea  | Not said, nor whether a text was changed at all, so every text is outside                 | No            |

So on Gitea every issue's text is outside, whoever linked their account.

Text by people on Vespiary is not held. Its writers count like the writers of a task: their rights
decide [what the orchestrator may approve](merge-queue.md#standing-approvals) and who may approve it
as their own. A standing or automatic approval does not look at who wrote a text or a task.

Vespiary notes all this when the job is queued and again when it is given the text, so an edit in
between counts.

An orchestrator that looked up outside text (`issue_lookup`), or was shown the title of an outside
issue it linked (`job_link_issue`), may still have it in mind after it answered. So two holds apply
to new jobs:

- **Its conversation.** Every job it queues is held for as long as that conversation lasts, whether
  it queues it with `queue_enqueue`, `job_create_followup`, `job_split`, `followups_clean_up`,
  `job_rerun`, `job_run_again` or the API. A bug it files (`followups_add`) waits for a person, as
  the daemon would otherwise queue a fix by itself.
- **The request.** While the request it looked the text up for is open, every job that any
  orchestrator queues is held, whichever request the job names, if any.

The conversation's hold survives a daemon restart that adopts the running terminal session. A
compaction does not end it, since a summary can carry the text on, and Vespiary does not see one.
It ends with the conversation: whenever Vespiary would start the session again after a read (a
restart by hand or by the guard, a session that ended, a headless orchestrator after a daemon
restart), it begins a new conversation instead of continuing the old one. Until the new one of a
terminal session is seen working, the next start begins another, since the CLI's last conversation
may still be an older one.

Some things this does not cover:

- Vespiary does not see what is typed into the terminal. After a `/clear` there the hold stays until
  a restart; an older conversation brought back there with `/resume` is not held.
- It follows the text it hands out through those two tools, not text that gets into a job another
  way: one the orchestrator wrote into a memory or its board and reads again in a new conversation,
  one it reads in the output of a held job, or a memory that a later job is given.
- `job_retry`, `queue_resume` and a `job_run_again` that resumes or retries in place queue a job
  that was there before, with its own prompt, so they add no hold.

## Commit signing

With `executor.signing.enabled`, Vespiary signs the commits it makes for jobs. Use the signer to
keep the key away from the agents: a separate system user holds the SSH key and serves signatures
over a socket, and the gate denies reading its folder. On a node with the store, Vespiary has the
signer sign the job's [final commits](architecture.md#final-commits), and the job gets no signing
configuration. The socket still answers every member of the daemon's group, and the agent user is
one, so a running job can still ask it for a signature, a read-only one too, and Vespiary keeps no
record of what it signs for them. Use it only where you trust the jobs. Read-write jobs on
satellites get the signing configuration for their own commits.

`vespiary signer status` shows whether the daemon reaches the signer, as does the dashboard under
Integrations → Git → Commit signing, beside the commit profiles that use it.
[deployment/bare-metal.md](deployment/bare-metal.md#commit-signing) has the setup.

### The ACP adapter

[Jobs through the ACP adapter](providers.md#jobs-through-the-acp-adapter) is off until an owner
turns it on, which takes a passkey, and installed only by `vespiary install acp claude`. Its live
checks (`vespiary providers conform claude --acp`) hand it an account's login too, and take a
passkey as well. Every job keeps the version it was handed to, so you can list the jobs that a
release ran in if it turns out to be bad.

**What you trust.** The adapter and Anthropic's Agent SDK, which it uses, are outside code. They
run as the job's user, with the job's environment: they see the account's login and the job's
token, and can do what the job can do. The releases are frequent and Vespiary moves only with its
own. The [lockfile](../src/providers/acp/claude-adapter/package-lock.json) names each package and
its hash, and no install script runs. With an [agent user](#agent-user), jobs can only read the
installed files. Without one, they run as the daemon's user and can change them, as they can change
anything of that user.

**What keeps a job as isolated as with the CLI.** The adapter is built for an editor whose user
trusts the folder, and builds Claude Code's command line itself. So Vespiary gives it a program of
its own as Claude Code, which starts the real CLI only for a session with the user's settings
alone, strict MCP, Vespiary's settings file with the gate and its MCP file, no folder the run does
not have and no permission bypass the run does not have. It sets the permission mode to the run's,
and refuses the CLI's other commands, such as `auth status`, which the adapter runs in the
checkout. The MCP token stays in its file. A mode the agent widens during a run ends the run, and a
request for permission is always refused. The live checks `planted` and `plan-mode` try both with the
real adapter. None of this protects against an adapter that means
harm, which needs no command line to read what the job can read.

## Supply chain

What CI enforces on every change, from the workflows in `.github/workflows` (their test,
`.github/__tests__/workflows.test.mjs`, fails when a workflow drops one of these):

- **Harden-Runner.** StepSecurity's Harden-Runner is the first step of every job. On Linux it
  blocks egress to anything but the endpoints that job needs (the npm registry, GitHub, GHCR,
  Docker Hub, Debian's mirrors, Sigstore, HashiCorp and Helm's downloads) and takes sudo away from
  jobs that do not use it. The macOS and Windows file sharing jobs can only audit.
- **Pinned actions and images.** Every action is pinned by its full commit SHA with the version
  in a comment, the Dockerfile's and the Compose files' base images by digest, and Dependabot
  moves them (npm, actions, Docker, Compose and Terraform, grouped, after a three day cooldown).
- **Least privilege.** Every workflow starts from read-only or no permissions and each job asks
  for what it uses; no checkout keeps the token, no `run:` step interpolates an expression, and
  nothing runs on `pull_request_target`.
- **CodeQL.** JavaScript and TypeScript, and the workflows themselves, with the
  `security-extended` queries, on every push to `main`, every pull request and weekly. Tests and
  their fixtures, which the tarball never ships, are left out
  ([`.github/codeql/codeql-config.yml`](../.github/codeql/codeql-config.yml)).
- **zizmor.** The workflows are audited with the pedantic persona on every change to them and
  weekly, and the results go to code scanning.
- **OpenSSF Scorecard.** Runs weekly and on every push to `main`, publishes its results and
  uploads them to code scanning.
- **Property-based tests.** [fast-check](https://fast-check.dev) feeds the gate's command splitter,
  its deny and ask rules and its token masking generated input on every test run
  (`src/security/__tests__/gate-properties.test.mjs`), which Scorecard counts as fuzzing.
- **Dependency review.** A pull request that adds a dependency with a known vulnerability of
  moderate severity or worse, or with a license outside the permissive ones the project already
  uses, fails.
- **Signed commits and tags.** Repository rulesets require signed commits on `main` and signed
  release tags, and protect both from deletion and force pushes.
- **Attested releases.** The release tarball and the image are built only after the whole of CI
  passed on the tag, and carry a Sigstore build provenance attestation, which
  `gh attestation verify` checks. The image carries an SBOM. The tarball's is the release asset
  `vespiary-<version>.spdx.json` (SPDX 2.3, the runtime dependencies as `package-lock.json`
  resolves them), listed in `SHA256SUMS` and attested against the tarball. Use an authenticated
  GitHub CLI to check the SBOM attestation for the release workflow and tag:

  ```sh
  gh attestation verify "vespiary-$version.tgz" --repo ovflowd/vespiary \
    --signer-workflow ovflowd/vespiary/.github/workflows/release.yml \
    --source-ref "refs/tags/v$version" \
    --predicate-type https://spdx.dev/Document/v2.3
  ```

  An install from the tarball resolves the transitive dependencies within their ranges, since
  `npm pack` ships no lock file, so the SBOM is what the release was tested with, not a promise
  about a later install.

Secret scanning with push protection, Dependabot alerts and private vulnerability reporting are on
for the repository ([SECURITY.md](../SECURITY.md)).

### Release verification

A release's files and its `SHA256SUMS` can be changed by whoever may edit the release. So these
install a release only with proof that `release.yml`, run for that release's tag, built the exact
tarball:

- [Cluster updates](updates.md#cluster-update), through the system update helper or the Docker
  image's supervisor;
- `scripts/install.sh` and `scripts/install.ps1`;
- the setup script of `vespiary nodes add --script`;
- the Coder template for Azure VMs.

The proof is the build provenance attestation of the release. They ask `api.github.com` for it
without a login and check it themselves, with no GitHub CLI: Sigstore issued the certificate, it
names the workflow and the tag, its key signed the tarball's SHA-256, and Sigstore's transparency
log recorded that signature while the certificate was valid. Should GitHub's answer give only the
address of the proof, as its REST API does from version `2026-03-10` on, they fetch it from there,
today a host under `blob.core.windows.net`.

Where that cannot be checked, nothing is installed and the version that runs stays:

- **`api.github.com` is unreachable or refuses.** Open it next to `github.com` in an egress
  firewall, and the host of the proof's address. GitHub allows 60 anonymous requests an hour from
  one address, which machines behind one NAT share: try again later. A workspace of the Azure VM
  template starts on a new OS disk, so there Vespiary is then missing until a later start. It keeps
  the proof on its `/home` disk, checks it on each start, and asks GitHub only for a new release.
- **A release without provenance** is refused, however old. Every release up to now has one.
- **A fork.** The check names `ovflowd/vespiary`. A public fork that changes where releases come
  from has to change it in `src/updates/release-provenance.mjs` too. A private repository's
  releases cannot be checked this way.
- **Sigstore or GitHub moves to other keys or another log.** Every check fails until Vespiary
  carries the new ones. Then update by hand, after checking with `gh attestation verify`.

Not checked this way: the container images you pull, `install.sh --package`, a build of `main`,
the commands you run by hand unless you add `gh attestation verify`, and the dependencies npm
fetches from the registry. The proof says where a tarball was built, not that it is the newest
release, and it does not protect against someone who can push a version tag.

An update changes neither the installed update helper nor a container's image. A node with one from
before this check takes no cluster update until you run `sudo vespiary install system-updates`
again, or pull a newer image. Doctor's `system updates` check warns about such a helper.

What Scorecard's Pinned-Dependencies check still flags, on purpose:

- **`scripts/install.sh` runs `npm install --global` on the release tarball.** The script checks
  the tarball it downloads against the release's `SHA256SUMS` and its
  [build provenance](#release-verification) before npm sees it, and npm installs that local file.
  `--package <spec>` installs what the user names instead, unchecked. Its dependencies come from the
  registry, the direct ones at the exact versions `package.json` pins and the rest within their
  ranges, since a tarball from `npm pack` carries no lock file.
- **The Dockerfile's optional agent CLIs** are installed with `npm install --global` at the exact
  versions passed as build arguments. Left empty, as in the published image, nothing is installed.
- **`vespiary install agents --method native` and `vespiary install runtime ollama`** run the
  vendor's install script. Vendors publish no checksum for these scripts, which change with every
  release, so Vespiary checks the transport instead: redirects are followed one at a time and the
  URL and every hop must be https, and the script is saved to a private temporary file and run
  with bash, never piped. The default agent install, npm, needs no script at all.

## Job tools and skills

Treat [server declarations](mcp-servers.md), tool schemas, results and
[skill files](skills.md) as untrusted prompt input. Check for instructions to
ignore rules or disclose data even when the dashboard shows no warning.
Only add HTTPS indexes the daemon should contact. Refresh runs from the
daemon and rejects redirects. Skills require a trusted signing key by default. An owner
with a passkey session can [allow unsigned skills](skills.md#trusting-a-skill)
per hub. This is audited and requires owner approval for each unsigned pin.

The tool filter controls discovery and calls through the bridge. Sandbox
policy still governs direct commands and network requests. Call reports
come from job-writable files and are advisory. A compromised job can alter
them. Skill scripts are text files and can run through an interpreter in
the sandbox. No server executable is installed or verified by Vespiary.

## Git policy

[Custom job branch names](git.md#job-branch-names) let a project's jobs create remote
branches outside the usual namespace. Only admins can enable them. The executor checks the
recorded name against a fresh push grant. Default, landing and protected branches remain
off limits. The executing daemon records the project, repository fingerprint, branch, job and tip
after Git confirms creation and the protected refs pass verification. An existing custom
branch requires that job's receipt at the exact advertised tip and a fast-forward.
An interrupted push can leave a branch without proof. A satellite keeps its receipts locally,
so another node cannot use them. Use fresh names and keep host rules
in place, since Git cannot distinguish deletion and recreation at the same commit.

Only admins may change [Git policy](git.md) or confirm manual cleanup. Keep host-side
branch protection enabled and deny bypass to the project account. Cleanup checks live
protection and uses a lease on the exact tip. A lease cannot lock host settings or
detect a branch recreated at the identical commit. Avoid reusing job branch names.
Automated cleanup also rechecks the GitHub creation activity recorded during the
push. A same-tip replacement after that final check can still race deletion. Review policy before
enabling PR delivery because job titles and configured public URLs can leave the
instance. Pre-push commands run in Bubblewrap with the worktree, read-only Git data,
a fresh home and scratch space. They and the repository's hook have no network unless
[`hookNetwork`](git.md#network-for-hooks) or a command's own `network` gives it. The hook runs code
of the branch: give it `all` only if you trust that code, and prefer `allowlist`. A listed host that
takes uploads is a way out for what the job can read. A hook result is advisory for human review and
cannot authorize landing.

## Bugs filed as follow-ups

`followups_add` lets agents record a bug, and a follow-up can lead to a job that
fixes it, so its text is treated like any other request for work. A job can have
read anything: what it files waits for the orchestrator or a person, unless the
project lets its spawns run without approval and the job may write. What somebody
reports who may not request jobs in the project, or what is filed while a remote
runner's request is open, waits for a person. Reviews cannot file, as they read
what strangers wrote.

A fix job quotes the report as untrusted data, every line of it starting with
`> `. The orchestrator takes what a job filed only by id, after `followups_list`
showed it whole, and the people of the filing job count as contributors of the
fix. See
[bugs noticed outside a review](review-convergence.md#bugs-noticed-outside-a-review).

## Memory privacy

Only a person's passkey session can directly manage their personal memories.
There is no administrator support override. Authorized readers see shared and
permitted project memories. Owners and admins manage them. Job workers and
the daemon's orchestrator can receive personal context for the requester.
The orchestrator uses a shared session, so only save information suitable for
the relevant provider and worker. Agents may repeat context in output or logs.
An administrator who controls the host and master key can read stored data.
A review of work that read personal notes files private follow-ups, which only
an administrator of every project sees. A job queued for one carries the same
personal marker as that review, and it cannot be exported as an issue. After
the reviewed work and its review are deleted from the history, no job can be
queued for it. If a shared review reports the same defect later, its text
replaces the private one, and the answers of private jobs are removed.

Titles, tags and bodies use authenticated encryption under the master key.
Audit entries carry actions, identifiers and why the janitor archived a note.
Known credential patterns are rejected, but detection is incomplete. Never save
secrets. Context is untrusted reference data. All agent and orchestrator
proposals require human approval.
Accepting one names the revision that was read, so a job cannot swap the text
under review, and the review shows the exact text instead of rendered Markdown.

Suggestions of a job that read personal notes may repeat them. Only the person
who owns those notes sees such a suggestion, and only an owner can share it by
accepting it. The rule outlives the job. For other people, the job can only
suggest notes for their own Mine. A job that read notes of several people
cannot suggest any.

Vespiary keeps the last 20 texts an edit replaced, encrypted the same way.
Only people who can edit the memory read them. Delete the memory to remove
its history. Text flagged as a possible credential, or waiting for one person's
review because it may repeat their notes, is never copied there.

Embedding and suggestion requests require a loopback Ollama origin, local model
weights and no redirects. They also require a server run by `root`, `ollama`,
the daemon's own user or the user an administrator names in
`providers.ollama.serverUser`. Vespiary checks who accepted each connection
before it sends anything on it, so another user of the machine, a job of the
[agent user](#agent-user) or a runner that listens on the port receives nothing.
Notes are then ranked by words, and the log says why. Set up the agent user, so
that Vespiary can tell the servers of jobs from its own. The value `*` turns the
check off.

Listing, installing and removing models use the same check. Before a job or an
orchestrator runs on a local model, Vespiary [checks the server
too](providers.md#whose-server-is-used), and OpenCode then connects by itself.
On a machine where jobs or runners of others work, prefer a hosted model for the
orchestrator. A satellite's daemon asks its local server only for models.
Memories and messages stay on the primary, which sends each job the notes it
needs.

Vectors are encrypted with the memory and excluded from exports. File imports and
automatic job suggestions always require review. Check files before uploading
and keep plaintext exports private.
