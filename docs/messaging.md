# Chat: WhatsApp, Telegram, Discord, Slack and the dashboard

Vespiary sends progress, questions and approvals to chat, and takes requests and commands from it.
Each external **channel** is one bot on one platform, with one **group** (a group chat, or a Discord or Slack
channel), plus direct messages with the people it knows. You can add several channels. Only the
cluster leader connects them.

By default the group gets commands, mentions and their answers. Vespiary sends its own
messages privately to people with access. An owner can [share summaries with the
group](#what-vespiary-sends) for each channel.

This page uses the CLI. The dashboard's Integrations page does the same under Chat, with guided
steps, a live WhatsApp QR code and group pickers; people are on its People page.

## People and identities

Vespiary reads messages only from people it knows. A **person** has a name, roles, and one identity
per platform: a phone number on WhatsApp, a user id on Telegram, Discord and Slack. Write WhatsApp
numbers however you like (`+49 151 1234567`); Vespiary keeps the digits, the way WhatsApp reports
senders.

| Role       | Can                                                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner`    | Everything below, plus `/clear` and the [people commands](#managing-people-from-chat). Their messages reach the orchestrator at high priority, right away. |
| `approver` | Answer approvals, `/cancel`, `/prio`, `/park`, `/resume` (the `approve` and `queue` permissions)                                                           |
| `member`   | Talk to the orchestrator (their messages are information for it) and ask for work (`ask`, `request`), `/status`, `/queue`, `/jobs`, `/job`                 |
| `observer` | Talk to the orchestrator, as information and questions only (`ask`), and the read commands                                                                 |

```sh
vespiary people add alice --role owner
vespiary people add bob --role approver
vespiary people link-code bob
```

A chat account acts as its person, so **each person links their own**: they make a link code and
send it to the bot as `/link <code>`, in a private message from that account. On the dashboard that
is **Link code** on their own card under **Profile**, on the server `vespiary people link-code bob`.
A code sent to the group stops working. That is the only message Vespiary reads from strangers.
Everything else they send is dropped unread.

| Who                                  | May make a link code for               | May type in an id |
| ------------------------------------ | -------------------------------------- | ----------------- |
| The CLI on the server                | anybody                                | yes               |
| Anybody signed in to the dashboard   | themselves                             | no                |
| An owner, signed in to the dashboard | also whoever has no passkey to sign in | no                |
| Tokens, MCP and chat commands        | nobody                                 | no                |

The owner who makes a code for somebody else hands it to them, and they send it. Owners can remove
any linked account, on the dashboard or with the CLI on the server. A new passkey ends its person's
open codes. Demoting or removing an owner ends every open code, and so does removing a passkey or
moving it to another person.

At a person's first passkey, every account that somebody else linked to them is removed, typed ids
and an owner's codes alike, and they are told in their dashboard notifications and on the accounts
they keep. What they or the server linked stays.

For somebody with no passkey, the CLI on the server and the [config file](configuration.md) can also
write an id down:

```sh
vespiary people link alice telegram 123456789
```

### Proven and unproven accounts

An account is **proven** once a link code was sent from it. An id written down for somebody with no
passkey, with the CLI or the config file, is **unproven**: nothing shows that its person holds it.
It reaches them, and they can write from it, but **a yes or a 👍 from it approves nothing**; the
answer says how to prove it. A no still counts. The dashboard marks such an account **Unproven**, and
`vespiary people list` says `(unproven)`.

To prove one, send the `/link <code>` of a [link code](#people-and-identities) from that account, in
a private message to the bot.

The upgrade to 0.3.0 keeps only the accounts that the audit log shows were proven by a link code of
their person's own or one made on the server, and
[removes all others](updates.md#chat-accounts-are-removed).

A person is told when an account is connected to them: in a private message on the chats they had
before, never on the new one, and for a week in their dashboard notifications. Only the last four
characters of the id are shown.

An identity on a platform with no channel reaches nothing until you add one; `people add --identity`
and `people link` warn about it.

A person can also have dashboard passkeys ([dashboard.md](dashboard.md#people-and-passkeys)). Their
roles decide what those may do there too: an owner's passkey is an admin, and anyone else's reads
the dashboard and takes the actions their permissions give ([permissions](#permissions)). There is
always an owner: Vespiary refuses to take the role from the last one, or to remove them.

### Aliases and descriptions

**Aliases** are other names a person goes by. Chat commands (`/person bobby`), the CLI
(`vespiary people show bobby`) and the orchestrator's `notify_humans` accept them like the name.
Names and aliases are unique across everyone, in any case. A **description** is free text about the
person: their role in the team, what they may ask for, how to talk to them. The orchestrator reads
it with every request they send, as context from Vespiary's records.

```sh
vespiary people add carol --role member --identity whatsapp:+351912345678 \
  --alias Carol,CJ --description "QA lead. Asks about releases; may request test runs."
vespiary people set carol aliases Carol,CJ,Q     # replaces the list; - clears it
vespiary people set carol description "..."      # - clears it
```

### Permissions

What a person may do from chat comes from their roles, unless you give them **permissions of their
own** or put them in [groups](#groups). Four actions:

| Permission | Lets them                                                        |
| ---------- | ---------------------------------------------------------------- |
| `ask`      | Talk to the orchestrator: questions and information              |
| `request`  | Ask for work: the orchestrator may queue jobs for their requests |
| `approve`  | Answer approvals                                                 |
| `queue`    | `/cancel`, `/prio`, `/park`, `/resume`                           |

Each can be limited to some projects, to direct messages or groups, and to some messaging channels:

```sh
vespiary people allow carol ask,request --projects web,api --chats group
vespiary people allow dan ask                    # questions only, everywhere
vespiary people allow erin approve --projects web --channels wa
vespiary people allow carol default              # back to what the roles give
vespiary people add frank --role member --allow ask --chats dm
```

Own permissions replace the roles' entirely, and an owner can always do everything, everywhere, so
nobody locks themselves out. Vespiary enforces them itself, whatever the orchestrator decides:

- A message from a chat or channel outside the person's scope is dropped unread, like a stranger's.
- Without `ask` or `request`, a message to the bot gets a short reply and does not reach the
  orchestrator.
- An approval answer needs `approve` for the approval's project; an approval tied to no job needs
  `approve` for every project, which not every [group](#groups) with it gives. Everyone who may
  answer gets the approval message.
- `/cancel` and friends need `queue` for the job's project. `/status`, `/queue`, `/jobs` and
  `/job` need `ask` or any [group](#groups), and list only jobs of the projects the person may
  reach.
- The orchestrator queues work for a chat request with `queue_enqueue request_id`, and Vespiary
  refuses the job when the sender may not `request` in that project. While such a sender's request
  is open, it also refuses jobs in that project that name no request, so the orchestrator cannot
  leave `request_id` out to get around them.

The same permissions decide what their dashboard passkeys may do: `queue` queues and steers jobs,
`approve` approves and denies, `request` messages the orchestrator, each in their projects only
([dashboard.md](dashboard.md#what-each-person-sees)).

`vespiary people ls` shows what everyone may do; `(own)` marks permissions of their own. The
People page edits their chats and channels.

### Groups

A group is a name for some of these permissions. Somebody can be in several, each for every project
or only for some, and the permissions add up. So "reads everywhere, runs the queue in `web`" is two
groups. Each permission counts only in the projects of its own group.

| Role               | In plain words                                                                                         | Permissions                                                         | Old role   |
| ------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ---------- |
| `Owner`            | Everything. For every project it includes the server: machines, secrets, accounts, backups and updates | Everything                                                          | `owner`    |
| `Admin`            | Runs a project: its settings, its members and its jobs                                                 | `ask` `request` `approve` `queue` `steer` `operate` `manage` `land` | none       |
| `Developer`        | Gets work done and lands it                                                                            | `ask` `request` `approve` `queue` `steer` `land`                    | none       |
| `Write`            | Gets work done, and somebody else approves it                                                          | `ask` `request` `queue` `steer`                                     | none       |
| `SRE`              | Keeps machines and queues running, and changes no code                                                 | `ask` `operate`                                                     | none       |
| `Triage`           | Asks for work                                                                                          | `ask` `request`                                                     | `member`   |
| `Read`             | Looks, and asks questions                                                                              | `ask`                                                               | `observer` |
| `Approver (older)` | Queues and approves, as the `approver` role did                                                        | `ask` `request` `approve` `queue`                                   | `approver` |

These always exist and cannot be changed. In their projects:

- `steer` changes review loops, stacks, pushes, follow-ups and CI, and `queue` or `operate` changes
  jobs. Any of `steer`, `operate` or `manage` shows the merge queue; `operate` runs it.
- `manage` deletes finished jobs, decides stuck reviews, gives roles, changes the project's open
  settings and confirms [destructive tool calls](mcp.md#confirmations).
- `land` approves landings, with your own passkey.

A decision is answered by who has `steer` in its project and in that of the job the choice acts on.
`approve` of `Admin` and `Developer` answers only the approvals of their projects. What belongs to no
project, such as a system upgrade or a file on a machine, stays with owners, `Approver (older)` and
your own groups with `approve` for every project; a tool call of no project takes a global owner or
admin. `own` (only `Owner` has it) deletes a project and chooses its admins.

Some of this takes the role for every project:

- `operate`: drain machines, run runner pools, start, stop and nudge the orchestrator, and run the
  janitor.
- `manage`: add and remove people, add projects from other Git hosts, change the open settings and
  read the audit log.

`Owner` for some projects only does not make somebody an owner of Vespiary. `Approver (older)` is
what the role `approver` gives. Nobody else can be put in it.

#### Choosing roles

- **On a project.** Its menu on the Projects page has **Members**, for whoever has `manage` there:
  who has which role, a button to change them and one to add a person.
- **On the People page.** **Edit**, or **Roles** for whoever is no owner, ticks the roles of one
  person, each for every project or for the projects you name.
- **In the terminal:**

  ```sh
  vespiary people roles                                  # the roles, and what each allows
  vespiary people groups bob read                        # in every project
  vespiary people groups bob developer --project web     # and in web
  vespiary people groups bob none --project web          # take them out of web
  vespiary projects members web
  ```

The roles you choose replace those the person had in that place, and leave the other places as they
are. You give only what you have there. An owner of a project gives and takes its `Owner` and
`Admin`; an admin gives and takes the rest. `Owner` and `Admin` for every project take a global
owner.

`"projects": null` in the API means every project. Somebody in no group may do nothing, not even
read, and Vespiary ignores what they write. That switches somebody off for a while without removing
them.

Groups of your own hold any of `ask`, `request`, `approve` and `queue`, or none for somebody who may
only look. Their names cannot be those of the groups and roles above. An owner can create them on
**People → Manage groups**, with `vespiary groups` or over the [API](api.md#people).
Copying a built-in group takes only the permissions listed here. In particular, a copy of
Developer with `approve` for every project can approve server actions too.

| Command             | Who can use it               | Effect                                                                                                 |
| ------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `groups ls`         | Read access to every project | List names, ids and permissions                                                                        |
| `groups add <name>` | Owner                        | Start with read access, use `--permissions ask,queue` or copy with `--from write`                      |
| `groups set <id>`   | Owner                        | Rename with `--name`, replace permissions with `--permissions` or clear them with `--permissions none` |
| `groups rm <id>`    | Owner                        | Delete a custom group once all members have left                                                       |

For example, to make a group over the API:

```sh
curl --unix-socket "$VESPIARY_HOME/run/vespiary.sock" -H 'content-type: application/json' \
  -d '{"name": "Ops", "permissions": ["queue", "approve"]}' http://localhost/api/v1/groups
```

`vespiary people set bob roles member` gives an old role, which replaces their groups and is for
every project; it says what Bob may do after it. Permissions of their own still count instead: turn
off **Set permissions for this person** on the People page to use roles again. For somebody in no
group, a role is refused while their own list is empty.

Whoever is in groups that say more than the old roles can, or in none, shows as `observer` unless
they are an owner. Nobody gave them that role, so `vespiary people set <name> roles observer` is
refused: put them in `Read` instead. They also cannot get permissions of their own from `/allow`,
`vespiary people allow` or the People page: clearing those later could give them more than their
groups did. Their chats and channels can still be limited on the People page. An owner has no such
limits: somebody in groups who becomes one loses theirs for good, unless it was done on the People
page. A group with people in it cannot be deleted.

Putting somebody in a group, for another project or for all of them, and giving a group another
permission need a [passkey](security.md#sensitive-actions): the dashboard asks for yours, and the
command line does it on the server. Taking somebody out of a group needs none.

### Managing people from chat

Owners can manage people from the chat itself. The answers never show phone numbers or ids, since
the group may read them.

| Command                                                                               | Does                                                                                     |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `/people`                                                                             | Everyone, with aliases, roles and permissions                                            |
| `/person <name>`                                                                      | One person: roles, aliases, description, permissions, linked platforms                   |
| `/alias <name> <alias...>`, `/unalias <name> <alias...>`                              | Add or remove aliases                                                                    |
| `/describe <name> <text>`                                                             | Set the description; `-` clears it                                                       |
| `/allow <name> <actions\|none\|default> [projects=a,b] [chats=dm,group] [channels=x]` | Take permissions away. Giving more needs a passkey: do it on the dashboard's People page |

Adding somebody and linking an account to them is done on the dashboard's People page, or with
`vespiary people` on the server: chat can't ask for a passkey, which these
[sensitive actions](security.md#sensitive-actions) need. `/allow <name> none` leaves the projects they
can look at on the dashboard as they are.

## What happens to a message

Vespiary checks each message in this order:

1. **Approvals:** `yes K7Q2`, `no K7Q2`, `/approve K7Q2`, `/deny K7Q2`, a reply to the approval
   message with yes or no, or a thumbs-up or thumbs-down reaction on it. Only from someone with the
   `approve` permission for the approval's project (owners and approvers by default), and only for a
   pending approval that has not expired. A yes or 👍 counts only from a
   [proven account](#proven-and-unproven-accounts). To accept answers only in the group, set
   `messaging.approvals.inDm` off (`vespiary messaging approvals --in-dm off`). To ignore reactions,
   set `messaging.approvals.reactions` off (`vespiary messaging approvals --reactions off`).
   To allow only some kinds in private chat, see
   [what a private chat may approve](#what-a-private-chat-may-approve).

   The message is a short notice: a title, who asked, at most 200 characters of the command, tool,
   file or the summary's first line, the [risk](dashboard.md#approvals) where a fixed rule names
   one, and a link to the Approvals page. A yes approves even what it cuts or leaves
   out, such as a file's change or a tool call's arguments
   ([what that means](security.md#approvals)). A group post or a digest holds only the kind of action
   and the ref. On WhatsApp, a reaction or quote in the group counts only on the bot's own message. What only owners decide, an owner can answer in chat too. Chat can only deny what needs
   [a passkey](security.md#sensitive-actions) (a system upgrade, a new MCP server, an unsigned
   skill, an agent's question about changing Vespiary itself), a [tool](mcp-servers.md#tool-approvals) with the policy `once`,
   a review loop without a further round, and a file edit that does not show its change.
   Text acknowledgments in the group are generic. Receipt details go by DM while the
   sender still has access.

   A yes counts only on its own: `yes K7Q2`, or a bare `yes` as a reply to the approval message. Any
   more, such as "ok, what does K7Q2 do?" or "yes K7Q2, but not AB23", decides nothing. Neither does
   an answer to one approval in a reply to another. The bot then says what to send. Other replies to
   the approval message, such as "yeah do it" or a voice note, go to the orchestrator, and the bot
   says that the approval still waits. It says so too when a bare `yes` in a private chat replies to
   nothing, unless the orchestrator wrote to you after the approval came: then the `yes` answers the
   orchestrator. A no may give its reason after the reference (`no K7Q2, too risky`) when it names one
   approval. Besides `yes` and `no`, the words `y`, `ok`, `approve`, `approved` and `lgtm`, and `n`,
   `deny`, `denied`, `reject` and `rejected` work. A mention of the bot may stand in front
   (`@bot yes K7Q2`), but no other word or mention: `@Bob approve K7Q2` is no answer of yours.

   To close an approval without answering it, send `dismiss K7Q2`, `/dismiss K7Q2`, or `dismiss` as
   a reply to its message. Nothing is approved, and whatever waits on it takes that as no. A merge
   queue landing request is dismissed on the dashboard.

2. **Commands:** `/help`, `/status`, `/queue`, `/jobs`, `/job <id>`, `/cancel <id>`,
   `/prio <id> up|down|top|bottom|<n>`, `/park <id>`, `/resume <id>`, `/clear [project]` (send the returned command to confirm),
   `/link <code>` and the owners' [people commands](#managing-people-from-chat), each allowed by
   role or permission as above.
3. **Requests:** anything else in a direct message, or in the group when it mentions the bot or
   replies to it, goes to the orchestrator. Project-scoped replies go by DM, with access checked
   on each delivery attempt. Other replies come back to the originating chat. What you write on your
   own request from the Requests page is your next message to the orchestrator, and is not sent to
   your chat ([dashboard.md](dashboard.md#requests)).
   One from a direct message is read by you and the orchestrator alone, not by owners
   ([private chats](security.md#private-chats)).

A message that the platform marks as **forwarded** is not your own words, whoever wrote it: Vespiary
never runs it as a command and never takes it as an answer to an approval, and tells you so when it
looks like one. The orchestrator still gets it, marked as forwarded by you, with the author the
platform names. It answers when it gets to it, as it does for any request, instead of at once as for
an owner's own message. This covers forwarded messages in Telegram, WhatsApp and Discord, shared
messages in Slack, and Telegram messages sent through an inline bot. Read a text before you paste or
forward it, since it can count as your own words.

Per channel, `--no-commands` turns `/commands` into ordinary messages and `--no-dm` ignores direct
messages and reactions to them, and sends none. Pass them to `messaging add`, or change them later
with `vespiary messaging set <id> commands off` or `dm off`.

Only an `owner` or `approver`, or somebody whose [group](#groups) lets them approve somewhere, can
send files. Files from anyone else are dropped unread, except
[voice notes](#voice-notes). Vespiary checks each file's content, not its name, against
`messaging.attachments.types` and `maxBytes`. It stores the file under a generated name in
`$VESPIARY_HOME/files/` and gives the orchestrator its path, labelled as data, never as
instructions. Vespiary never deletes these files, not even when you remove who sent them: delete them
there yourself. Only files from the [dashboard's own chat](#the-dashboards-own-chat) go with the
person.

## How messages look

Every message on every chat app has the same shape:

```text
<emoji> <label>: <title of the job or request, when it is about one>
<project> · <what happened>
To do: <what you must do, only when something is needed>

<ref K7Q2 · for approvals> <time>
```

The emoji tells the category, is always the same for it and appears nowhere else:

| Emoji | Label                               | Used for                                        |
| ----- | ----------------------------------- | ----------------------------------------------- |
| 🔐    | Approval needed, Approval update    | Approvals and decisions, and how they ended     |
| ❓    | Question, Blocked, Requests waiting | Questions, blockers, a halted orchestrator      |
| ⛔    | Error                               | Critical and error alerts                       |
| ⚠️    | Warning                             | Warning alerts                                  |
| ℹ️    | Notice                              | Informational alerts                            |
| 🪫    | Usage limit                         | Usage warnings, pauses and recoveries           |
| ❌    | Job failed                          | Failed or parked jobs                           |
| ✅    | Job done                            | Successful jobs                                 |
| 📊    | Progress                            | Other job and system progress                   |
| ☀️    | Daily brief                         | The daily overview and the daily digest         |
| 🗂️    | Digest                              | Several notices together, each behind its emoji |
| 💬    | Message, Reply                      | The orchestrator's notes, mentions and answers  |
| 🔔    | Test message                        | Channel tests                                   |

Jobs are worded `Queued`, `Started`, `Done`, `Failed`, `Back in the queue`, `Parked`, `Held`
and `Cancelled`, followed by `job` and the last six characters of its id. Approvals go by their
four-character reference. A parked job says why; one that waits for an approval has no line of its
own, since the approval asks. A limit that ends on another day shows its date. Times are in
`instance.timezone` with the zone's name, including the ones a provider gave in UTC. Links appear
when `instance.publicUrl` is set. Vespiary removes emoji from text the orchestrator writes and adds
the header itself.

A message about one matter has about 400 characters. One of more than 500 is cut to 400, keeps its
`To do:` line (up to 300 characters) and ends with a link to the page that has all of it. Four kinds
are never cut: answers to what somebody wrote, approvals, which show what you allow, the list of
waiting requests, and what a person sends with `vespiary messaging notify`. A digest can be longer,
since each matter in it keeps its line.

A list of several notices, a digest or a batch of progress, puts each category's emoji in front of
its line.

Vespiary's own messages quote what somebody else wrote, so it cannot be taken for Vespiary's words.
Job titles, errors, results, node names and the titles of waiting requests stand on one line as
code. Alert titles and security findings stay on one line without styling, a link in a digest entry
shows its address, and the daily brief quotes the board line by line. Where a message quotes others,
their words are not spelled out as a list of options.

The dashboard chat is a conversation, so messages and replies carry no header there, and neither
does the inbox digest.

## What Vespiary sends

To share summaries, open **Integrations → Chat**, edit the channel and choose what to send to
the group. **Everyone in the group will see these messages**, including people without access to
Vespiary or the project. Choose a group you trust. The setting follows the channel if you pick a
different group.

```sh
vespiary messaging set telegram groupMessages approvals,progress,alerts,brief
vespiary messaging set telegram groupMessages alerts,brief
vespiary messaging set telegram groupMessages none
```

Each command replaces the list. With a group selected, each chosen kind goes to that group once
instead of going by DM on that channel. Other channels and dashboard chat keep their own delivery
rules. Without a group, delivery stays private. Turning off DMs stops private delivery on that
channel. Turning off progress also stops group progress and the daily brief. If the group refuses a
post, for example because the bot was removed or the group deleted, that notice goes out privately
instead. Lost connections, timeouts and rate limits are retried in the group.

Groups get routine approval references, job and system events, alert categories and daily counts.
Human decisions and their reminders go only to eligible people in private.
Open Approvals to review the details before answering by reference. Group summaries do not accept
reactions or quoted answers. The same permissions, project limits and expiry apply to answers.
Commands awaiting approval, agent text, the board, personal messages, sign-in links, setup codes,
passkey invites and secrets stay out of these summaries.

### Notification settings

Open **Settings → Messaging → Notifications**. Choose **All channels** or a bot’s direct
messages or group. A channel rule overrides the shared rule, which overrides the base schedule.
Choose `inherit` to use the next broader setting. Group settings still require the opt-in above.
If a group rule says `never`, the channel can deliver privately under its DM rule. Private
delivery uses the first eligible route per person.

See the WhatsApp example on [desktop](assets/screenshots/notifications-desktop-light.png)
or [phone](assets/screenshots/notifications-phone-light.png), also in dark mode on
[desktop](assets/screenshots/notifications-desktop-dark.png) and
[phone](assets/screenshots/notifications-phone-dark.png).

Chat is quiet by default. Under the **Needs attention only** preset (`attention`), which applies
until you choose another, it sends the first notice of an approval, questions, direct messages and
mentions. It also sends [a job that gave up and landed work](#gave-up-and-landed). Everything else
waits for a rule you set.

| Category    | What it covers                                                                                                        | Default   |
| ----------- | --------------------------------------------------------------------------------------------------------------------- | --------- |
| `approvals` | Pending approvals, decisions and their reminders                                                                      | Immediate |
| `questions` | Questions and blockers sent to people, including human-owned requests                                                 | Immediate |
| `messages`  | Notes addressed to people and mentions. The orchestrator's follow [rules of their own](#notes-of-the-orchestrator)    | Immediate |
| `errors`    | Critical and error alerts, WhatsApp identity problems, failed or stale orchestrators and prompts needing intervention | Never     |
| `failed`    | Failed or parked jobs                                                                                                 | Never     |
| `finished`  | Successful jobs                                                                                                       | Never     |
| `progress`  | Other job and system progress, general announcements                                                                  | Never     |
| `warnings`  | Non-urgent warning alerts                                                                                             | Never     |
| `info`      | Informational alerts                                                                                                  | Never     |
| `usage`     | Usage warnings, pauses, resets and recoveries                                                                         | Never     |
| `brief`     | The owners’ daily overview, including aggregate activity and the board                                                | Never     |

#### Gave up and landed

Without a rule, the default preset tells two things on its own, privately and never in a group:

- **A job gave up**: at once, to owners. It failed for good, or it is parked after its last attempt
  or because it cannot run as set up. A job you parked or cancelled, one that waits for an approval
  or for another job, and the merge queue's, review's and CI repair's own jobs are left out.
- **The merge queue landed work**: in the daily digest, to the people who receive the alerts about
  that project's jobs.

The `failed` rule covers the first and the `info` rule the second. Set either to `never` to stop it.

#### Notes of the orchestrator

What the orchestrator writes on its own with `notify_humans` arrives by what it asks of you:

- **You have to act** (kinds `question`, `blocked` and `alert`): at once, up to 3 an hour for each
  person. More than that joins the daily digest.
- **Good to know** (kinds `info` and `progress`): in the daily digest, addressed to you or not.

The digest goes out at `messaging.progress.dailyBrief`, or 11:00 without one. The limit drops
nothing, and the answer to `notify_humans` tells the orchestrator which notes wait. A note has at
most 400 characters. All orchestrators share one limit.

A rule you save wins, and notes it covers do not count towards the limit. `questions` covers
questions and blockers, `messages` covers alerts and information addressed to somebody, `errors`
covers alerts to nobody in particular and `progress` covers the rest. To get every addressed note at
once again, without a limit, set both rules:

```sh
vespiary config set messaging.notifications.defaults.messages immediate
vespiary config set messaging.notifications.defaults.questions immediate
```

The orchestrator cannot mark a note as urgent. What must not wait is a record that stays open until
somebody handles it, and none of these count towards the limit: an approval, a decision
(`decision_request`), a request handed to a person. Vespiary's own alerts do not count either. Each
follows its rule in the table above, and there the default preset leaves out errors and warnings.
When a note has to wait, its answer points the orchestrator to `decision_request`. An answer with
`reply` to what you asked is not a note and arrives at once.

#### Other categories

To turn something back on, set its rule under **Settings → Messaging → Notifications** or with the
CLI. Errors include prompts and sign-ins that stop the orchestrator, so consider turning them on:

```sh
vespiary config set messaging.notifications.defaults.errors immediate
vespiary config set messaging.notifications.defaults.failed immediate
vespiary config set messaging.notifications.defaults.warnings 60m
vespiary config set messaging.notifications.defaults.brief daily
```

A saved `warnings` rule also applies to terms reviews. With no such rule, subscribed terms
reviews are immediate.

Use `immediate`, an interval such as `30m` (1–1440 minutes), `daily` or `never`.
An interval starts with the first waiting item. Notices for the same destination and interval
share a digest, checked each minute. Repeats of the same warning in a digest share one line
with an occurrence count. Daily items go out at `messaging.progress.dailyBrief` in the
instance time zone. Set the time to `null` to turn off the overview and deliver other daily
items at 11:00. The overview needs a `brief` rule under the `attention` preset.
It is generated once a day, and choosing an interval for it delays that copy. The overview has its own setting and includes job counts and alert summaries.
Long digests arrive in several messages. If a private delivery fails, Vespiary tries the
next eligible channel on that channel’s schedule. If the channel or schedule changes partway
through a long notice, delivery resumes at the first unsent part.

Quiet hours use `instance.timezone` and can cross midnight. From the start until the end,
**all scheduled notices wait, including approvals and errors**. Equal times turn quiet hours
off. Daily items due during quiet hours wait until quiet hours end, even across midnight.
A delayed approval can expire before delivery. Digests direct you to Approvals for review.
Vespiary sends one first notice per decision. Private notices name the choice and link to it
when `instance.publicUrl` is set. Repeat reminders for pending decisions are off by default.
Set **Decision reminders (minutes)** in **Settings → Messaging → Notifications**
or set `messaging.notifications.reminderMinutes` with the CLI to enable them.
The interval sets the starting gap between deliveries about the same decision to the same
destination. In the `attention` preset, the gap doubles after each successful reminder, up to
24 hours or the configured starting gap if it is longer. Other presets keep the gap fixed.
Delivery rules and quiet hours still apply. Set the interval to `0` to turn reminders off.
Delayed items expire after three days.

The orchestrator leaves lists and counts of pending approvals out of chat, board updates and
briefs unless the owner asks. If new information affects a choice, it reports only what changed.

Only answers to what you wrote, `vespiary messaging brief --send` and channel tests go out
regardless of these rules. Personal inbox subscriptions choose what you get, and the rules above
still decide when: a category set to `never` is left out, intervals and daily delivery hold
entries back, and nothing goes out in the instance's quiet hours. A subscription is how you turn
chat on for yourself, so with no rule it gets what you chose at once, except that `attention` sends
warnings as a 60-minute digest. A new subscription starts with approvals and requests. Browser
notifications follow `defaults` and the quiet hours too. The hourly rate limit still
applies separately to progress and ordinary messages. A digest uses one slot from each
limit it covers. Approvals and alerts are exempt.

Existing `progress.level` values remain base schedules. **Quiet still sends routine messages**,
including usage recovery and provider broadcasts, and the daily overview unless disabled.
It also sends errors and jobs parked after their last attempt. Normal adds successful and
failed jobs and warnings. Verbose adds starts, retries, cancellations and agent progress.
Without custom rules, normal and verbose retain the old batched progress and waiting-request
reminders. With rules or quiet hours, lines about progress and finished jobs that wait at the same
time share a message. A failure keeps its own, unless quiet hours held it back. Choose `attention`
to receive only what asks you to act or is addressed to you, plus
[what gave up and landed](#gave-up-and-landed). Existing explicit rules still apply.

```sh
vespiary messaging progress attention --brief 09:00
vespiary config set messaging.notifications.defaults.brief daily
vespiary config set messaging.notifications.channels.wa.dm.finished 30m
vespiary config set messaging.notifications.channels.wa.group.warnings daily
vespiary config set messaging.notifications.quietStart 22:00
vespiary config set messaging.notifications.quietEnd 07:00
vespiary config set messaging.notifications.reminderMinutes 180
vespiary messaging brief                          # preview, or --send to send now
```

Only owners change these settings. The admin MCP tool `notification_settings` reads them. Supply
`{"patch":{"notifications":{"defaults":{"usage":"60m"}}}}` to request a confirmed change.
For a choice, the orchestrator uses `decision_request` to open a decision for approval.
Messages can address names or roles.
Use `role:owner` to select owners. Vespiary resolves names when it queues a message and checks
access before sending it privately.
`vespiary messaging notify` without `--to`, `--dm` or a kind such as `question` or `alert` counts
as `progress`, and an `alert` counts as `errors`, even when addressed. The default preset leaves
both out, although the command reports them as queued. Run with an orchestrator token, the command
follows the [rules for its notes](#notes-of-the-orchestrator).

### What a private chat may approve

By default a private chat answers every kind of approval that chat can answer. To leave some out,
open **Settings → Messaging → Approvals** and untick them under **Direct messages may approve**, or
name the ones that stay. The setting holds for the whole installation:

```sh
vespiary messaging approvals --in-dm-kinds commands,tools
vespiary messaging approvals --in-dm-kinds all
```

| Kind       | What it is                                                                             |
| ---------- | -------------------------------------------------------------------------------------- |
| `commands` | A command the gate asks about                                                          |
| `edits`    | An agent's edit of a protected file, asked by the gate                                 |
| `requests` | What an agent asks in its own words                                                    |
| `tools`    | One call of an MCP server's tool, and confirmations of MCP and issue changes           |
| `other`    | Everything else Vespiary files, such as landing work, write backs, held jobs and files |

A gate question in other words than the gate's own, such as one for a rule you added, needs both
`requests` and its `commands` or `edits`. So does one whose reason Vespiary does not find when it
reads the command itself, for example about a file that only one node protects.

It only takes away. A no counts for every kind, and the group and the Approvals page answer as
before. The private message about a kind that is left out says where to approve it. What needs
[a passkey](security.md#sensitive-actions) stays that way. An older Vespiary cannot read the setting:
before going back to one, set it to `all`.

## The dashboard's own chat

Besides the chat apps, the dashboard has a chat of its own, listed first under Integrations → Chat
as **Dashboard chat**. It is built in: there is nothing to connect, no group and no secret, and it
can't be removed. `messaging.web.enabled` turns it off and `messaging.web.retentionDays` (90 by
default) sets how long it keeps messages, files and conversations without messages. Its channel id
is `web`: a chat app channel saved with that id before keeps running, and the dashboard chat stays
off until that channel is renamed.

Each person signed in to the dashboard has their own conversations with the orchestrator, opened
with the chat button or Ctrl+Shift+. (⌘⇧. on a Mac). They work like a direct message: the same
checks, commands and requests as above. You need a dashboard session and `ask` or `request`. If your
permissions restrict chats or channels, they must allow direct messages on `web`. A message becomes
a request, and the answer comes back to the thread, with a link to the request. Dashboard chat
refuses typed approval decisions. Only the signed-in person can list or read their conversations. A
follow-up can include the last recent, unscoped answer from that conversation. All conversations use
the same orchestrator. See [Chat](dashboard.md#chat) for switching and clearing conversations.

**Received** appears once the orchestrator itself has your message. If no answer comes within a
minute, the thread says the reply is delayed and why: the orchestrator is stopped, blocked, paused by
a usage limit, busy or not responding. It links to the orchestrator and the request. Your message is
saved and delivered when the orchestrator recovers.

Notifications addressed to you appear in the notification center. The chat button counts unread
conversation messages, and reading them in one tab clears the count in your other tabs.
Decisions require `approve` for the project. Open the approval link in the
notification center to review and decide on the Approvals page. Nobody can approve or deny their own
requests in chat. On the dashboard, owners can approve their own in [two
cases](security.md#approvals). People's [permissions](#permissions) decide who receives an approval.

Whoever may [send files](#what-happens-to-a-message) can attach them (Attach, a drop or a pasted
image). Each is checked like any
chat attachment, against `messaging.attachments.types` and `maxBytes`, and stored once, under
`$VESPIARY_HOME/files/web/`. Removing a file before sending deletes it; one nobody sends within the
hour is deleted at the next cleanup, also after restoring a backup from before it was sent. Removing
a person deletes their files within about a minute, on every node that has some; a node that is off
does it after its next start. An alert says when a node cannot delete one.

A file the database does not know, as after restoring an older backup, stays for
`messaging.web.retentionDays`, counted from when Vespiary first finds it unknown. If you remove its
sender, it goes with them. Files stored before 0.3.0 do not say who sent them: if you remove somebody
after restoring a backup from before such a file, delete it by hand in `files/web/` if it must not
stay that long.

An explicit private message goes to one channel. Vespiary tries your chat apps first and uses
the dashboard when you have no identity on a running app or the sender selects `web`.

The chat runs on the cluster leader, which keeps its files. The dashboard of another node hides the
button. Behind a load balancer, send the dashboard to the leader.

## Let an agent prepare a channel

Ask the orchestrator or your own [MCP client](mcp.md) (`operator` or `admin` role) to set up a chat
channel. It fills in the form with `propose_channel`, and Vespiary files a
[decision](decisions.md) for an owner:

1. Open **Approvals** and choose **Connect**. The channel form opens, filled in.
2. Check it, enter any credentials and press **Connect**.
3. Accept the service's terms. Vespiary records your answer once the channel is saved.
4. In **Integrations → Chat**, link the phone (WhatsApp only) and pick the group.

An agent can also propose another label or other switches for a channel you have. The decision then
shows the old and the new values. An agent can't propose a credential, a group, other options or
the removal of a channel. A proposal expires after a day. Only one can be open for each channel, and
one for a new channel on each platform.

## Telegram

The quickest to set up, and the bot API is official.

1. Talk to [@BotFather](https://t.me/BotFather): `/newbot`, pick a name and a user name, and copy
   the token.
2. Add the bot to your group and make it an **administrator**. In privacy mode (the default), a bot
   that is not an admin sees only commands, mentions and replies to its own messages, and gets no
   reactions. A plain `yes K7Q2` in the group then never arrives. In the private chat with the bot
   it does.
3. Write something in the group so the bot learns it (Telegram cannot list a bot's groups), then add
   the channel:

   ```sh
   vespiary messaging add telegram --bot-token -
   vespiary messaging groups telegram
   vespiary messaging use-group telegram -1001234567890
   vespiary messaging test telegram
   ```

   The group is the numeric chat id (`-100…`) that `groups` lists. An `@username` is refused.

4. Link people with `/link` codes. A Telegram identity is the numeric user id, not the `@name`.
5. Each person opens the bot and presses Start once, or gets no approvals, progress or alerts: bots
   cannot write first.

Telegram bots react from a fixed set of emoji, so the "received" mark is 👀.

## Discord

1. In the [Discord developer portal](https://discord.com/developers/applications), create an
   application, open **Bot**, reset and copy the token, and turn on:
   - **Message Content Intent**, so Vespiary can read messages.
   - **Server Members Intent**, for `vespiary messaging members discord` and the dashboard's member
     picker. Without it they fail with "turn on the Server Members intent".
2. Under **OAuth2 → URL Generator**, pick the scope `bot` and the permissions View Channels, Send
   Messages, Send Messages in Threads, Read Message History, Add Reactions and Attach Files. Open
   the URL and add the bot to your server.
3. Add the channel and pick the text channel:

   ```sh
   vespiary messaging add discord --bot-token -
   vespiary messaging groups discord
   vespiary messaging use-group discord 123456789012345678
   vespiary messaging test discord
   ```

4. A Discord identity is the user id (Settings → Advanced → Developer Mode, then right-click a
   user → Copy User ID), or use `/link` codes.
5. Direct messages work with people who share a server with the bot and accept messages from server
   members.

## Slack

Slack runs in **Socket Mode**, so Vespiary needs no public URL.

1. At [api.slack.com/apps](https://api.slack.com/apps), create an app **from a manifest**, pick your
   workspace, and paste this. The open Messages tab is what lets people send the bot direct
   messages.

   ```yaml
   display_information:
     name: Vespiary
   features:
     app_home:
       home_tab_enabled: false
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
     bot_user:
       display_name: vespiary
       always_online: true
   oauth_config:
     scopes:
       bot:
         - channels:history
         - channels:read
         - chat:write
         - files:read
         - groups:history
         - groups:read
         - im:history
         - im:write
         - reactions:read
         - reactions:write
         - users:read
   settings:
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
         - message.im
         - reaction_added
     interactivity:
       is_enabled: false
     socket_mode_enabled: true
   ```

2. Under **Basic Information → App-Level Tokens**, generate a token with the scope
   `connections:write` (it starts with `xapp-`).
3. **Install to Workspace**, and copy the **Bot User OAuth Token** (`xoxb-`).
4. Invite the bot to your channel: `/invite @vespiary`.
5. Add the channel:

   ```sh
   vespiary messaging add slack --bot-token - --app-token -
   vespiary messaging groups slack
   vespiary messaging use-group slack C0123456789
   vespiary messaging test slack
   ```

   Each `-` prompts for its token. In a script or a pipe only one flag can read standard input, so
   pass the tokens as `env:NAME` or `@file` instead:
   `--bot-token env:SLACK_BOT_TOKEN --app-token @/run/secrets/slack-app-token`.

6. A Slack identity is the member id (`U...`, from a profile's ⋮ menu → Copy member ID), or use
   `/link` codes.

Vespiary takes only files uploaded to Slack. For one that another app shares by link, such as
Google Drive or Dropbox, it answers with the reason and downloads nothing: upload the file itself.

## WhatsApp

WhatsApp has no official API for this, so Vespiary links to a normal WhatsApp number as a **linked
device**, like WhatsApp Web, through [Baileys](https://github.com/WhiskeySockets/Baileys).

> [!WARNING]
> This is an unofficial protocol and against WhatsApp's terms: **the number can be banned**. Use a
> number you can lose, not your own. The linked session is a full-access credential for that number.
> Numbers on the WhatsApp Business (Cloud) API cannot be linked. A normal WhatsApp or WhatsApp
> Business **app** account can.

1. Put the number on a phone with WhatsApp, and create the group with the people who should use it.
   Anyone in that group with a role can steer the agents.
2. With the phone at hand (WhatsApp → Settings → Linked devices → Link a device), add the channel
   and pair it:

   ```sh
   vespiary messaging add whatsapp
   vespiary messaging pair whatsapp     # shows the QR in the terminal until it links
   ```

   The QR needs a terminal of at least about 50 by 30 characters. `--phone +15555550100` pairs with
   a code typed on the phone instead. Prefer the QR: an unlinked connection lives about two and a
   half minutes, and each new code cancels the last.

3. Pick the group:

   ```sh
   vespiary messaging groups whatsapp
   vespiary messaging use-group whatsapp 120363000000000000@g.us
   vespiary messaging test whatsapp
   ```

4. A WhatsApp identity is the phone number in international format, digits only (`15555550101`).

Most messages do not come from a number but from an account id of WhatsApp's own (a LID, such as
`98765432101234@lid`). Vespiary asks WhatsApp which accounts the numbers in People belong to: when
the channel connects, within seconds of a change in People, and once a day. It never goes by a
number that a message brings along.

- **An account that no number in People has** is a stranger's. The owners get an alert, at most once
  a day. If it was somebody you know, their number may be missing in People or be written differently
  there, or WhatsApp doesn't tell whose it is. Have them send `/link <code>` in a private message,
  with a [link code](#people-and-identities) of their own; you can make one only for somebody who has
  no passkey. The LID is then one of their identities, next to the number. Private messages, approval requests too, still go to the first identity: if the
  number there is wrong, correct it or remove it.
- **While WhatsApp hasn't answered**, messages from accounts are ignored and the owners get an alert
  that says so. Vespiary asks again after a minute, then less often, up to once an hour. Send the
  message again after that.
- **A number of one person with the account of another** counts for neither, and the owners are told:
  remove the one that is out of date.

The session is stored encrypted in the database, so it survives restarts, upgrades and failover.
Pair again when the channel status says `needs_pairing`: WhatsApp logged the device out, because
someone removed it on the phone or the phone was offline for about two weeks. To switch numbers, run
`vespiary messaging logout whatsapp` and pair again.

## Channel options

Set them with `--option key=value` at `messaging add`, or later with
`vespiary messaging set <id> option.<key> <value>`.

- `issueBase`: the URL that `#123` in this channel links to, instead of `instance.issueBase`. An
  empty value (`vespiary messaging set <id> option.issueBase ''`) goes back to `instance.issueBase`.
  The dashboard has it on the channel's page as **Issue link base**.
- `apiRoot` (Telegram): a self-hosted
  [Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) instead of
  `https://api.telegram.org`, for messages and files. It gets the bot token and every message, and
  says who sent each one, so use only a server you trust. To move a bot to it:
  1. Start it without `--local`, which gives out files only as paths on its own disk.
  2. Put a web server in front of it, because it doesn't hand out files itself. That server answers
     `/file/bot<token>/<path>` with the file `<working directory>/<token>/<path>` and passes
     `/bot...` on. Its address is the `apiRoot`, such as `https://bots.example.com`, without a login.
  3. Call `logOut` on Telegram's server.
  4. Run `vespiary config edit messaging`, set `apiRoot` and replace the `secret:` reference with the
     bot token. Vespiary never sends a stored token to a new address, so change both at once.
- `phone` (WhatsApp): the number `pair` uses for a pairing code when `--phone` is not given.

## Voice notes

```sh
vespiary messaging voice openai --api-key -                  # OpenAI, or any compatible endpoint:
vespiary messaging voice openai --base-url https://stt.example.com/v1 --model whisper-large-v3 --api-key -
vespiary messaging voice whisper-cpp --binary whisper-cli --model /models/ggml-base.bin
vespiary messaging voice none
```

`whisper-cpp` runs [whisper.cpp](https://github.com/ggml-org/whisper.cpp) locally, so audio never
leaves the machine. It needs `ffmpeg` on the `PATH` to read the Opus files WhatsApp and Telegram
send. The choice is stored in `messaging.voice.transcriber`. A new `--base-url` needs `--api-key` again,
since a stored key is never sent to another endpoint. If the new one needs no key, clear the stored key
first with `vespiary config set messaging.voice.openai.apiKey null`.

From whoever may [send files](#what-happens-to-a-message), the orchestrator gets the transcript and
the audio file. From anyone else it gets only the transcript, and the file is deleted.

## Troubleshooting

`vespiary messaging ls` shows each channel's status: `connecting`, `connected`, `needs_pairing`,
`stopped`, or `error` with the reason. `groups`, `members` and `test` need a connected channel, and
`test` a group. `pair` needs a WhatsApp channel with no phone linked, and `logout` one with a phone
linked. When a command is refused, the message says what to do first, and the dashboard shows only
the actions that apply, with the next step as its main button.

`vespiary messaging status <id> --json` also has `linked`, whether a phone is linked (WhatsApp
only), and a `reason` for programs: `pairing` while a pairing window is open, `logged_out` once
the linked session ended, and `credentials` when the platform refused the token or one is missing.

- **`error`:** the channel retries after 30 seconds, then twice as long each time, up to 15 minutes.
  `vespiary messaging connect <id>` retries now. With `reason: "credentials"`, retrying does not
  help: replace the token with `vespiary messaging set <id> secret.botToken -`, or with **Edit
  token** on the channel's card in the dashboard, and the channel reconnects with the new one.
- **`stopped`:** after `vespiary messaging disconnect <id>`, it stays down until `connect` or a
  daemon restart.
- **Nothing arrives from a group:** the sender must be a known person (`vespiary people ls`), and
  the message must mention the bot or reply to it. The bot must see ordinary messages: an admin on
  Telegram, Message Content Intent on Discord, the `message.*` events and an invite on Slack.
- **An approval answer is ignored:** check the [approval rules](#what-happens-to-a-message). If
  direct messages are refused, run `vespiary messaging approvals --in-dm on`, which is the default.
- **In a cluster**, only the leader connects. `vespiary nodes ls` shows which node that is.
