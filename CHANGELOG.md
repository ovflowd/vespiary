# Changelog

All notable changes to Vespiary are listed here.

## Unreleased

## 0.3.0 (2027-01-01)

### Upgrading

- Install Node.js 26.13 or later first. 0.2.2 runs on it.
- Back up the database, the master key and the configuration.
- A PostgreSQL password of `change-me` stops 0.3.0. Change it first.
- With a shared PostgreSQL, stop all members before starting the first one on 0.3.0. Update all members.
- Run `vespiary install service` again, and `vespiary install runners` on runner nodes.
- Everybody signs in again.
- Chat accounts that were not proved with a link code are removed. Link them again.
- Tokens with a role and no person stop working. Convert or replace them.
- Your own tokens with the right permissions can now approve landings.
- Save the backup key: `vespiary backup-key show`.
- Going back to 0.2.2: see docs/updates.md.

### Changes

- Jobs run as the agent user with the data directory in the daemon user's home, such as
  `~/.local/share/vespiary`. The agent unit now lets them write their job folders, worktrees and
  clones there, and reviews run where the folders above can only be passed through, not listed.
  `vespiary install service --systemd-system` stops, with the command to run, where the agent user
  cannot pass through a folder on the way to the data directory, Node.js or Vespiary. On a node with
  such a layout, run it again after updating.
- **The upgrade removes chat accounts.** Every account that nothing shows to be its person's own is
  deleted: ids typed on the dashboard, with the CLI or in the config file, accounts linked with another
  owner's code, and links older than the audit log keeps (365 days unless changed). **Chat notices and
  approvals from them stop until they are linked again.** To relink, press **Link code** under Profile
  and send `/link <code>` from the account, in a private message to the bot; for somebody with no
  passkey an owner makes the code under People. An account stays when the audit log shows a link code
  sent from it, made by its person on the dashboard or on the server. Link codes made before the
  upgrade end, and requests still open from a removed account are closed. People read which accounts
  went in their dashboard notifications and on any account they keep, and owners see who is affected.

  Chat accounts are linked only by their own person. Before, an owner could type any WhatsApp number
  or chat id onto anybody, another owner included, and be taken for them in chat, and a typo gave a
  stranger that person's rights. Now the dashboard, the HTTP API, MCP, chat commands and every token
  refuse a typed id, and no token removes an account. Whoever can sign in makes their own code, and an
  owner makes one only for somebody with no passkey. A person's first passkey ends their open codes
  and removes every account that somebody else linked to them. The CLI on the server
  (`vespiary people link`, `--identity`) and a seed still write ids, only for people with no passkey:
  such an account is unproven and **cannot approve from chat**. The CLI on the server still makes a
  link code for anybody, a passkey holder included, and that account is proven. Agents, the
  orchestrator asked in chat included, are denied `vespiary people link`, `link-code` and
  `--identity` by the confirmation gate, quoted or not. The gate matches command text and is no
  sandbox. People are told when a chat account is connected to them.

  Also for existing installations: with a token, as a CLI on another machine uses,
  `vespiary people link`, `unlink`, `people add --identity` and a `config import` that adds or removes
  ids are refused. A seeded person with a passkey keeps the accounts they have, and the import names
  them under `chatAccountsLeftOut`. The setup wizard no longer asks for your chat account,
  `POST /auth/register/options` refuses `identities`, and `POST /auth/setup/check` no longer answers
  with `platforms`.

- A job whose sandbox keeps Git metadata read-only, as Codex's does, can finish a merge conflict in a
  project whose checks need a merged index, such as lint-staged. Its prompt now says which commands
  and hooks such a sandbox rules out. Update every node that runs jobs.
- An owner can turn an old role token they made, or one whose maker is not recorded, into their own, so that its program works again with the value it already has: **Convert** under **System → API tokens**, confirmed with a passkey, or `vespiary tokens convert <id>` on the server. A token that a person made only becomes theirs, as they have its value. Nothing is converted by itself. An `observer` token stays read-only, an `operator` token gets at most `ask`, `request`, `queue`, `steer` and `operate`, and an `admin` token at most everything an owner can do. The token then acts as that person, reads their private chats and counts as their approval where its list allows, so convert only one whose whereabouts you know. It ends after 90 days unless you choose otherwise, never later than before. Join codes and file drops it left waiting end, and no token approves work it queued before.
- A machine that restarted without shutting down no longer leaves a project failing every job with
  `object file … is empty`. Vespiary's Git now flushes what it writes to the disk, and a node repairs
  a damaged clone by itself, without deleting anything or using up job attempts. `vespiary doctor`
  names broken files. A node that cannot repair a clone leaves that project's jobs for 30 minutes and
  says so in an alert.
- A node no longer fills its disk. Under disk pressure the janitor removes dependency and build
  folders, such as `node_modules`, `target` and `.venv`, from idle worktrees that it has to keep, for
  example those of failed jobs with uncommitted changes. Only folders that Git ignores whole and
  tracks nothing in go, so source and other files stay, and the next attempt installs again. A node
  with less than `janitor.minFreeGb` (5 GiB) free, or than what is left at `diskCriticalPct` if that
  is less, starts no jobs, raises one alert and goes on by itself once there is room. A job that ends
  on a full disk is reported as that, not as a crash, and does not use up an attempt.
- Backups are now encrypted with a key of their own, also the copies that a move or a restore keeps.
  Save that key: `vespiary backup` shows it the first time, and `vespiary backup-key show` shows it
  again. Without it a backup is lost when the machine is. A backup that was changed or cut short is
  refused. A backup made by 0.2.x is a plain file, and `vespiary restore` takes it only with `--plain`.
  The API can list, make, download and upload backups, show and change the key, and restore a backup:
  Vespiary then stops and applies it as it starts again. A restore no longer turns on anything that
  runs, reaches or approves: projects keep their setup commands and settings as they are now, and what
  only the backup has comes back switched off.
- Hooks have a network setting. The commands before a push and the repository's pre-push hook have no
  network by default. **Network for hooks** in the Git policy (`gitPolicy.hookNetwork`) lets them
  reach only the hosts you list (`allowlist`, `gitPolicy.hookHosts`) or everything (`all`). An upgrade
  changes nothing: the default is `none`, and a command with `network: true` keeps all traffic.

  A satellite applies its own setting as well, so allow the network there too. Update satellites: an
  older one gives hooks no network unless the command says `network: true`.

- Work of a task added from an issue now waits for a person before it lands, whatever it changes: no
  standing or automatic approval covers it. That also goes for retries, fix rounds, repairs, sub-jobs
  and follow-ups of such work, and for a job you link to such a task. The waiting entry says why.
- A node on which jobs cannot start now says so. `vespiary doctor` has the running daemon try what a
  job needs, as the agent user: read a launch file, write the job folder, run the review sandbox and
  find the agent CLIs. It also reports hook paths that Claude jobs would refuse. A job whose process
  ends at once carries the line that ended it. After three jobs in a row could not start, the node
  stops leasing, raises an alert, and leases again once its check passes. Jobs that the node's setup
  stopped keep their attempts.
- Looking for the next job no longer gets slower with each finished one. With SQLite and 20 waiting
  jobs, the daemon stopped for about 50 ms every time in a project with 30,000 finished jobs.
- Vespiary can now take its database from SQLite to PostgreSQL and back, and back up and restore both.
  `vespiary store move` copies everything into an empty database and switches to it, after a `--check`
  run that changes nothing; `vespiary store undo` goes back before the new one is used. `vespiary
  backup` now works with PostgreSQL too and writes one file, without extra programs. `vespiary
  restore <file>` puts a backup back, and does not bring back access that was taken away since: all
  sign-ins and tokens end, so sign in again, make new tokens and join other nodes again. Approvals
  that were open or not yet used expire, unfinished jobs and merge queues wait until you resume them,
  and runner pools are stopped until you start them. Settings in use that run programs, decide who
  signs in or protect something stay as they are; on an empty database the backup's are listed and you
  are asked. Restore only a backup that you made. `vespiary doctor` shows the database and how old the last backup is. All three run on the server while
  Vespiary is stopped, except `backup`. See [the guide](docs/deployment/bare-metal.md#backups).
- Vespiary now needs Node.js 26.13 or later. Docker, Compose and Helm bring it along. On every other
  machine, install Node.js 26 first, restart Vespiary, and then update it: the version you have runs on
  Node.js 26 too, and the **Update** button for Node.js does not go from 24 to 26. Drain the node before
  you do this by hand. [Move to Node.js 26](docs/updates.md#move-to-nodejs-26) has each step, also for
  nvm, the update helper and the signer. For Coder on Azure, push the new template before a workspace
  starts again, because the old one installs Node.js 24.

  On an older Node.js, a cluster update leaves that satellite as it is, and a machine that updates
  itself puts the previous version back. If the service starts an older Node.js after an update by hand,
  Vespiary does not start, says why in its log and leaves its data as it is. Commands typed where a
  project uses an older Node.js need the full path of a newer one in front.

  An update of Vespiary that stops before it replaced anything no longer leaves the node drained.

- Each node's card has a gear: set jobs at once, the memory for jobs, what stays for the host, memory
  and cores per job, and how busy the processor may be before the node takes no new job. This also
  works for satellites, without SSH or a restart. Clear a field to use the node's `config.yaml` again.
  What the installed service bounds still needs root, and the dialog says so. Update the satellites to
  use it. `vespiary nodes limits <node>` does the same on the command line.
- Old role tokens no longer work (breaking). These are the tokens with a role and no person: all made before 0.2, and those made with `vespiary tokens create --role admin`, `operator` or `observer` since. A program that sends one gets a 401 that says to convert it or make a new one, and join codes and file drops still waiting from one end with it. One made with an older version later, for example after a rollback, stops working when an updated one starts. Before or after you update, convert each one or make a token for its program with `vespiary tokens create --for <name> --allow <permissions>`, or let an MCP client sign in; `vespiary doctor` and **System → API tokens** name the ones to replace. A `/metrics` scraper can use a token made with `--allow none`. `--role` now makes `node` tokens only. Tokens of machines, jobs, the orchestrator, runners and MCP clients that signed in work as before. With a shared PostgreSQL database, stop all members before you start an upgraded one.
- One passkey confirmation now covers every sensitive action in that browser session, also for requests that arrive after it: accepting a review's open findings and approving your own system upgrade no longer ask again for each new request. How long it counts is the new setting `dashboard.confirmationMinutes`, ten minutes by default and at most 60, which only an owner may change and no API token can, those of jobs and agents included. Changing it takes a passkey used in the last ten minutes, however long the window is, and the audit log keeps the old and the new value. Owners set it under Settings → Dashboard, in a new Sign-in card that also holds how long an unused session lasts. Shortening it applies at once; lengthening it counts from the next confirmation. A longer window means that whoever uses that browser can act for longer without a passkey.
- A token can no longer replace the credential of a shared Git account or a signing key through the secrets API. Only an owner changes where a private chat may approve, and how long dashboard chat is kept.
- Owners can no longer read other people's private chats. What somebody writes to Vespiary in a direct chat or their dashboard chat, and gets back, is read by them and the orchestrator only: no longer by owners, full-access tokens or the CLI on the server, who still see that it waits. A question there that only a person may decide is asked to an owner as an approval in the orchestrator's words. The orchestrator's console and `vespiary orchestrator pane` are refused while a private chat of somebody else is open, or was written in since the conversation they show began. Shared folders no longer reach the Claude Code and Codex session folders. The database and its backups hold their text encrypted ([security.md](docs/security.md#private-chats) lists what stays plain, and the limits).
- A restore keeps your Git accounts, their tokens and your file servers as they are now, so an edited backup cannot
  send one of them somewhere else. Accounts only the backup has come back without their password or
  token: enter it again. A project that only the backup has uses none of your Git accounts or file
  servers by what the backup says: add such a file project again. The CI of such a project is not
  watched until you turn that on. It pushes and removes no branches, also when you accept what it
  runs. A restore no longer switches agents, providers or approvals in chat back on, keeps your
  projects' branches and labels, your review round limits and what you left out of merge queues, and
  pauses review loops. Every open request then waits for you, also after Vespiary starts again. It
  refuses an upload or a restore when the disk is too full, and shows afterwards what came back
  switched off. Jobs of an agent user on an Azure VM set up from the Coder template can no longer see
  the backup key or the backups; apply the template again to get this.

  Onto an empty installation, a restore can now keep the backup's credentials, on the server, on the
  Backups page and from the API: it first lists each with every address it can be sent to, and the
  answer is no unless you say yes (`vespiary restore --keep-credentials`). It also names the people of
  the backup who come back with it. What it keeps stays off until you turn it on.

- A satellite's own work is now also known as its own through a sub-job, a repeat, a check repair or
  a start at its branch or commit, so it is not the one to review it while another node can. A review
  no longer waits 5 minutes for a node that cannot take it.
- A satellite now acts only on what the primary gave it. A job keeps its own branch names, finished
  work goes to the branch it was queued for, only writing jobs get a push grant, a job's agent token
  ends with its lease, and a Mac gets local-model jobs only. A satellite leaves a review of its own
  work to another node where there is one; if it reviews it itself, a person decides the landing, so
  with a single satellite a standing or automatic approval asks you. A review starts at a commit the
  target or an earlier approval has. Update the satellites too: an older one still starts a review
  where the work said it started.
- A landing whose conflict repair a satellite integrated, wrote or reviewed now asks a person. Before,
  a satellite could get a file or its own repair landed under a standing or automatic approval.
- The Security page is now System, at `#/system`; old `#/security` links still open it. Owners get a
  Backups tab there: see the kept backups, make one, download it, upload one, show or change the
  backup key and restore. Restoring asks for your passkey, restarts Vespiary and signs everyone out.
  On an empty installation, restoring a backup you just uploaded can keep its passwords and tokens:
  the page lists each with every address it can be sent to, and keeps none unless you say so.
- Tasks can hold jobs you already have: link them from the task or from the job's page, and the task
  follows their state. Add open issues of a project's repository as tasks, where the agent reads the
  issue as untrusted data, and only a person approves the landing. Such tasks are marked "From
  issue", and characters that nobody would see are written out. See your tasks as a table or a board,
  remembered per person, filter and sort them, with done and left-out ones folded away. On the command
  line, `vespiary tasks` gained `show`, `candidates`, `link`, `unlink`, `issues` and `add-issue`.
- The Tasks page opens on a new **Planned** tab with the tasks you wrote down: add and edit them, move
  them, mark them done or leave them out, also on a phone.
- **Start** shows the title and text of a task, and for a task from an issue the issue's, and queues
  its job as you saw it; a script passes `vespiary tasks start <id> --revision <n>`. The task then
  shows how far its work is, up to **Done** once it landed, and says why when it needs you. Start is
  refused, with the reason, where nothing would land the work. The orchestrator approves a landing of
  such a job only when whoever started the task, and everybody who wrote it, may approve landings.
- You can write down what you want done. A task has a project, a title, a text, an issue and a person,
  and the open ones have an order. Add, change, order and close them over the API and with
  `vespiary tasks add`, `set`, `move` and `planned`.
- No API token changes people or how somebody signs in any more (breaking). This holds for every token, also one with **Everything an owner can do**, and for the CLI with `--token`: adding, changing and removing people, roles, groups, memberships, chat identities, link codes, invites and passkeys, the setup code and wizard, another person's Git account, and the settings `instance.publicUrl`, `dashboard.origins`, `dashboard.rpId`, `dashboard.sessionTtlHours` and the server or other unreviewed options of a chat bot. Those requests answer 403. Do them on the dashboard or with the CLI on the server; a linked owner also has the chat commands. So a script that ran `vespiary people`, `groups` or `auth` changes over `--url`, or imported new people with `config import`, has to run on the server. Reading them works as before, and a token can still revoke a token and end sessions.
- A job no longer commits conflict markers that its agent's own cherry-pick, revert, stash or merge
  left behind, or a commit out of an unfinished rebase. It fails with the reason and can run again in
  the same worktree.
- Admins of a project can now change all of its landing approval settings, stricter or looser, as owners can: **Approvals needed**, whether approvals of people who had a part count, and **Allow orchestrator to approve**. Whatever asks an owner for a passkey confirmation asks an admin for theirs. The settings of all projects, and deleting or moving a project, stay with owners. Tokens, the CLI and agents cannot loosen anything. The number of approvals needed may now be as high as the number of people who can approve in the project, admins and developers included, not only owners.
- See and sign in the agents of your other machines from the lead node’s dashboard: **Integrations**, then **Agents**, now lists each satellite under **Agent CLIs on other nodes**, those that need a sign-in first. Open one for its agent programs, their versions and whether they are signed in, then choose **Sign in** and follow the link; you no longer need a terminal on that machine. The login stays on that machine, and its jobs then use the account. Update the satellites to see their programs. Members of a PostgreSQL cluster are still signed in from their own dashboard.
- Keep dashboard badge labels aligned across job headers, tables and cards, including badges with icons and links.
- The lists of approvals and of notifications open faster when many approvals wait, most of all with PostgreSQL. They now read what they need once for the whole list instead of several times for each approval. Two things still take longer the more there are: requests of the review loop, since Vespiary looks at the work and its branch on the Git host for each, and landings in many merge queues, which take one more query for each queue. Who sees an approval and who may answer it has not changed.
- A pending approval now says what a yes risks where Vespiary knows: **Security risk** or **Can break
  things**, with one sentence why, on the dashboard and in the chat notice. The words come from fixed
  rules, and an approval without them is not known to be safe.
- Work that Vespiary starts by itself, such as a clean-up of follow-ups that you did not ask for, now needs your approval when it changes agent instructions, pipelines, hooks, ownership files, dependencies or what the checks run. The waiting entry names the file. A standing or automatic approval still lands its other changes.
- Review loops go on by themselves until they are stuck or reach `swarm.review.maxTotalRounds`, and then
  ask a person once. A round a person grants no longer turns this off, and neither the triage limit nor
  a triage recommendation asks mid-series. `autoExtend` (**Give more rounds without asking**) is now
  also a project setting; it is on by default, so existing installs ask less. Set it to off for the
  previous behaviour. The orchestrator hands a question to a person as a request instead of an
  approval, and notes of a review show as follow-ups as soon as the loop asks.
- Jobs and the orchestrator now file the bugs they notice as follow-ups, with the new `followups_add` MCP tool. A bug reported by somebody who may not request jobs waits for you, and the daily clean-up leaves what a job filed to the orchestrator unless jobs may spawn work without approval. The orchestrator names each of those it takes, fix jobs quote reports and review findings line by line, and whoever's job filed a bug counts as a contributor of its fix.
- A job that is stopped while Vespiary still prepares its folder is now recorded as cancelled. It could be recorded as a failed setup, so a job stopped by a restart was not queued again by itself.
- Cancel queued GitHub Actions push runs when Vespiary replaces or deletes a generated job
  or candidate branch. Select CI write on managed GitHub connections to enable cancellation.
  Update the primary first, then workers so satellites can report replaced commits.
- With **Queue a fix on failure** on, the merge queue now finds out why a required GitHub check is red
  before it starts a fix. Only broken code starts one. A bill or a broken machine is told to you, and a
  lost runner or an outage gets the checks run once more. Where GitHub does not say why, a small
  read-only job reads the log. The queue starts at most three such jobs a day in a project, and they
  count towards the 16 jobs a day of CI repairs.

  A required check that is not a GitHub Actions run of a push, such as an app or a commit status, no
  longer gets an automatic fix: the entry tells you, and you choose **Queue fix** or **Retry**.

- In chat, job titles, errors, results and node names now appear as quoted text on one line, and the
  daily brief quotes the board, so Vespiary's own words are easy to tell apart.
- Check queued-run cancellation permissions on the target GitHub App installation. Recognize explicit
  permission refusals with a final period and honor the shared account cooldown when GitHub throttles
  installation credential requests.
- Two jobs that ended at the same moment with results of the same checks could block each other on
  PostgreSQL, which then ended one of the two writes. The history now writes its rows in one order.
- For a project with a list of check steps, the merge queue shows which checks
  each change can do without and how sure that is, from the reviewer's estimate
  and the history of checks. It records which of these plans held, and keeps a
  check that was wrongly left out.
- A project can list its merge queue checks in `providerOverrides.checkSteps` with when each one is needed. Changing the list starts the checks and the approval of waiting work over, and only an owner can change it. A list that cannot be read is reported, and all checks run.
- What was checked before a wait is checked again after it. Settings that change while a file transfer or
  an issue comment waits for an approval count, and so do roles that change while somebody signs a
  shared account in with a code or answers many requests at once.
- On PostgreSQL, the page **Checks** of a project could fail for a while after many check results had
  been written or deleted, for example when a project was new beside an older one: the database took
  longer than its time limit. The notes beside a failed check, the results of a landed check and the
  cleanup of old results could be lost the same way. They now take about as long as at any other time.
- A project's **Checks** now show what runs before work lands and what can be left
  out, with a choice between checking everything and leaving out what a change does
  not need, and when each check runs. `vespiary projects checks <name>` takes
  `--everything`, `--leave-out` and `--set <check=when>`. Projects behave as before
  until an owner chooses otherwise.
- Contributors' test runs on GitHub are split into more parts, all of about the same length.
- A clean-up of follow-ups now needs your approval when it deletes or moves a test file, leaves fewer
  tests in one, or skips one, so no standing or automatic approval lands it. This also holds, together
  with the rule for protected files, for every clean-up the orchestrator queues, also one you asked it
  for. A bug that the orchestrator files from a message now keeps who sent it: they count as a
  contributor of the fix, and the orchestrator does not approve it if they may not approve landings.
- Show each merge queue's state, landing grant, rules and blockers together. Standing approval
  renewals show the estimated new expiry, and saving waiting work confirms how many additional
  reviews the grant covers while showing any remaining landing blockers.
- Let Codex write jobs start on a node with an agent user. Codex's own sandbox failed there with "Can't mkdir parents ... Permission denied". These jobs now run Codex with `danger-full-access` inside Vespiary's own bubblewrap, which shows them only their own job folder, worktree and clone of Vespiary's home. With `providers.codex.networkAccess` off they fail with an error that says so.
- Keep queued GitHub Actions runs when their push could have come from a tag. Accept workflow
  paths qualified with the displaced branch and retry cancellation on later branch moves after
  ambiguous GitHub App token errors.
- The dashboard's session now needs a key that the page keeps for its own address, beside its cookie,
  so another port of the same host name cannot use it. **Everybody signs in once more on each browser
  and installed app after the update; reload tabs left open.** A script or CLI call that acts as a
  passkey session gives `--session` as `<cookie>~<key>`, and sends the `x-vespiary-key` header. Update
  every member of a cluster together: one still on the old version does not hand out the key.
- Under the default chat preset, you now hear of a job that gave up and of landed work. A job that
  failed for good, or is parked after its last attempt or because it cannot run as set up, reaches
  the owners at once. Work the merge queue landed joins the daily digest. Without a saved rule, both
  go out privately, never to a group. A job that waits for an approval is no longer reported as parked after its last
  attempt, and a parked job now says why it is parked.

  What changes for existing installations: saved rules stay valid and still win. Without a rule for
  `failed` or `info`, the default preset now sends these two. To stop them, set
  `messaging.notifications.defaults.failed` or `messaging.notifications.defaults.info` to `never`.

- Removing a person now deletes the files they sent in the dashboard chat within about a minute, on
  every node that has some, also if Vespiary stops in between or the files are on a node that no longer
  leads. Files they had waiting for a node that is away go too, and so do copies of their chat files
  that the orchestrator queued for a node. An alert says when a node cannot delete a file. After
  restoring an older backup, chat files that are newer than the backup stay for as long as the chat
  keeps files (90 days unless you changed `messaging.web.retentionDays`), counted from when Vespiary
  first finds them unknown, instead of being deleted after an hour. Update every node that shares the
  database before you remove somebody: files of a person whom an older version removes wait that long
  too, and so do files still left from people removed before the update.
- The text of private chats is encrypted with the master key in the database and so in its backups: what somebody writes and the answers on their requests, the names of their conversations and uploaded files, and the last private message sent to them on a chat platform. Chats written before the upgrade are encrypted about 10 minutes after the new version starts, and SQLite then rewrites the database file once. The uploaded files themselves stay in plain text, as do the answers to commands and what Vespiary or the orchestrator sends somebody in the dashboard chat outside a request. Delete backups made before then: they hold those chats in plain text. Upgrade every cluster member together: an older version shows encrypted text as a notice, and can send that notice in place of an answer. A node whose master key is not the one for private chats raises an alert and does not encrypt ([configuration.md](docs/configuration.md#the-master-key)).
- The confirmation gate, which runs before each command, file read and file edit of a Claude Code
  agent, and the programs that sign its commits start several times faster and use much less memory.
  They decide, print and sign exactly as before, and there is nothing to configure.
- The process that runs a job starts without the whole CLI: 155 ms of CPU for each job instead of
  416, where jobs start directly or through systemd. With a separate agent user this was so already.
- The page **Checks** of a project and the notes beside a failed check open faster once Vespiary has seen many runs. The update adds an index to the stored results. That takes under a second for a million of them.
- With many jobs, the review numbers, the tasks and older pages of the jobs list open much faster, and
  the usage page takes about half as long on SQLite. The first start after the update prepares the
  database for this: about a second for 24,000 jobs, longer on a slow disk.
- Faster handling of request headers.
- Alerts, recent events and the log open faster, most of all on PostgreSQL and for people who see only some projects, because Vespiary no longer looks up each entry on its own. The status and the account pages no longer slow down with each orchestrator and account you add. A node renews the leases of all its running jobs with one write to the disk instead of one per job.
- Let administrators enable CI write on an existing managed GitHub App without replacing its key.
  Check the target repository's grants before cancelling queued runs, and handle both built-in
  GitHub token references in eligible workflows.
- A test is **Known flaky** again as soon as it passed and failed on a second commit, if its check has results of at least five. After the change that stopped counting skipped tests as passed, the test itself needed five results, so the label came late or not at all. A failure that says which exit code ended a job also names one that is too large to store, as on Windows.
- Vespiary now cleans up follow-ups by itself, at most once a day per project whose review loops are on. This also starts on an existing install that never saved any agent setting. An install that did keeps clean-up off until you turn on "Clean up follow-ups automatically" (`swarm.review.autoCleanUp`). It uses your provider's usage; turn the setting off to start clean-ups yourself.
- More checks hold when requests arrive at the same moment. A setting that was just saved can no longer
  be replaced in memory by its old value until the next save, and a change of the gate rules while the
  daemon starts is not missed, also when another server saves it. Every Git token minted for a job is
  revoked when the job ends, also when two were minted at once. Guesses of the setup code that are sent
  together count before they are checked. With PostgreSQL, two servers can start for the first time
  with the same seed, two new default Git accounts or profiles leave one default, and two servers no
  longer use the refresh token of one Git sign-in twice.
- A job no longer fails to end on PostgreSQL when its results hold half of a character, for example a test name that was cut inside an emoji. The half is stored as the sign for an unreadable character. This holds for everything Vespiary keeps as JSON.
- The session cookie of a dashboard reached over HTTPS is `Secure` also when `listen.trustProxy` does
  not name the proxy, and `vespiary doctor` says to set it.
- Name the GitHub runner job hooks `job-started.sh` and `job-completed.sh`. The runner refuses a hook path without a script extension and fails every job with it. `vespiary runners doctor` flags a unit with the old names; run `sudo vespiary install runners --kind github` again, with the options of the first install (`--max-slots`, `--docker`, `--memory`, `--cpu`), as it does not remember them, on each runner node, then restart the idle slots.
- A job now shows what it waits for: each approval it still needs and how that approval stands, on the job's page, in `vespiary queue show`, and as `waits` in the API and MCP. A job with more than one approval to wait for is queued only after every one of them got a yes, and a no to any of them cancels it. Jobs that wait for a runner approval when you upgrade keep waiting.
- Jobs, their checks and the checks of the merge queue now give way to the other programs on the machine and to the daemon. While others want the CPU, jobs get about a tenth of it. On an idle machine they run as fast as before. This needs no setting. With the separate agent user, run `vespiary install service --systemd-system` as root once with the original options: it adds `vespiary.slice`, which also covers remote runners on that machine, and keeps one of your own. Until then, jobs share the CPU as before. A `sched_ext` scheduler such as `scx_lavd` ignores these priorities. [Job capacity](docs/capacity.md#jobs-give-way) says how to keep CPUs free there.
- Jobs are now told up to ten of their project's known flaky tests: tests that passed and failed on
  the same code on two commits or more, the last time within 30 days. The agent learns that such a
  failure may not be its own. Nothing is skipped or accepted because of it, and it needs no memory
  note.
- The author of a job can leave checks out of the job's own run, by a block at the
  end of its last message: only steps that the project's list lets go without a
  person, and only where the merge queue checks the work again.
- Continue checking queued GitHub Actions runs when an individual run lacks usable evidence, and warn once per account revision when a GitHub App installation explicitly refuses the permissions required for cancellation.
- Cleanup no longer deletes the folders of jobs that the database does not know, as after switching to
  a new database or restoring an older backup. It removes a job's folder only once that job was deleted
  from the history, which the database now records. If the database knows none of the jobs with a folder
  on a node, or without any job folder none of the files from the dashboard chat, Vespiary raises an
  alert at start and cleans up no files on that node until you run `vespiary janitor run --apply` there
  or choose **Clean up now**. Folders of jobs deleted before this update that are still there stay.
  Update every node that shares the database.
- Keep unsaved project settings intact when pressing Enter in the branch cleanup preview's filter.
- Sub-jobs and **Run again** copies queued from now on can still join the merge queue after you remove
  the job they were made from. Fixes, follow-ups and runs on the same commit still wait for a person
  then. The checkout name a node reports only counts if it matches the job's
  own base. In path projects with a default branch, a job for review follow-ups now needs a known
  branch, as in Git projects, and no longer takes the default branch instead.
- A long list of **Known problems** is short and readable. It has one row for each file, with how many problems it has, and each problem is one line with its short name, how often it was reported and when last. The full name shows on hover and on the problem's page. You can search the list, show only what was seen in the past day or week, and order it by newest, most reported or file name. It shows 15 files at first, and it now lists every open problem, where it stopped at 50.
- An answer that arrives late no longer changes something newer. A job that ran into a usage limit or a
  refused sign-in with an account's old key does not hold back the new one, and the test of a replaced
  Git token does not leave its result and expiry date on its successor. A listing of the branches
  that began before a push does not end the review of that push, also when a satellite pushed. A runner pool that is being started can be
  removed only once its node has stopped it or was removed itself, and one removed meanwhile gets no new token. An update that
  ends while a node is being checked keeps its outcome, so a satellite does not install it twice.
- **Checks** in a project now learns which tests are flaky from second runs that happen anyway, and remembers it for 90 days, so that the **Known flaky** badge of a test stays when the runs behind it are gone. Without a test reader only Node's own test runner and Playwright with its `list` reporter can learn this, not Vitest, which names no test that passed. Beside the badge is when the test last failed by chance. Vespiary runs nothing for this, and it changes no result. No token without a person gets it. It finds such tests from the first landing after the update, not in earlier runs. A commit that a Retry built again with the same content counts too, once the node that runs the check is updated.
- An owner can let single checks be left out also of work that lands without a
  person: **Also leave out when work lands without you** under a project's
  **Checks**, or `vespiary projects checks <name> --without-you <check=no>` to
  take it back. It is off for every check, and turning it on takes a passkey on
  the dashboard, also where the list is written as `checkSteps`. The leave is for
  a step's name and command, and ends when the queue stops running that command.
- A link code shown in a group as it was given, with or without `/link`, no longer works, and removing or moving a
  passkey ends every open code. A change whose caller lost access while it was on its way is refused.
- The merge queue no longer picks an enabled Ollama model for conflict repair by itself. To use a
  local model, set **Local model for simple conflicts** (`mergeQueue.localRepairModel`) to
  `ollama:<model>` or `mlx:<model>`; it then gets the first attempt. It is off after the update. A
  local model writes only while **Review each repair** is off. If a list of repair models should keep
  a local model, name it there. Update every cluster member before you set it.
- Jobs on `ollama`, `mlx` and Perplexity now get the approved tools and skills of their project, as
  other jobs do. Calls follow each tool's policy. Perplexity Sonar models cannot call tools and get
  none. The job that looks for the cause of a red CI step gets none either. Where a satellite runs a
  job, the job's page now says which tools and skills it went without.
- Memory actions are now small icon buttons with tooltips, the same on a card, in its history and in
  the editor, which also shows the card's details line and warnings. Asking to accept, discard or merge a
  suggestion shows it as its card does, and **Suggested by** no longer breaks in the middle of a word.
- A satellite's dashboard has a new Primary page, also shown by `vespiary nodes primary`: the projects
  and jobs that concern this node, as the primary last sent them, so you can still look while the
  primary is away. It is read only and says how old it is. It holds names, states and the titles of
  jobs the node holds or ran, never prompts, results or settings. Queued jobs show without a title, and
  only on a node with an agent user. The node deletes it after 24 hours without the primary, or once the
  primary refuses it. Nothing has to be set up. Update the primary first.
- A satellite can now record CPU, memory and disk samples of itself and of the jobs it holds only.
  Before, its token could add samples to the charts of other nodes.
- Satellites and members of a shared database now save CPU, memory and disk samples and the usage of
  running jobs together every 10 seconds, instead of one request and one commit for each. This spares
  disk and network. Charts and usage totals of their jobs can be up to 10 seconds behind. A job's final
  usage is not held back.
- With PostgreSQL, two changes at the same moment no longer end in a server error for one of them:
  stopping a paused review loop while its fix completes, asking for a review while another one is
  resumed, choosing follow-ups or leaving a red CI step while one of their jobs is resumed, moving two
  jobs in the queue, also while a node takes one of them, finishing the setup while a new setup code is
  made, asking for another review of approved work while a job for follow-ups is queued, making a Git
  account the default while a person with several accounts is removed, starting a job while its
  notes are deleted, and reporting a bug while the follow-ups are gone through. Entries of the audit log are written at the end of a change, so one long change
  does not hold up all others. A follow-up that is
  reported again while a job is made for it is not taken with its old text.
- Two branches restored at the same moment in a project no longer make one of them fail while its recovery store is being created.
- New switch **Allow orchestrator to approve**, off by default, for all projects or one. Reviewed work then lands without a person once GitHub's required checks pass. An owner, or for one project its admin, turns it on with a passkey. It approves nothing where two or more approvals are needed, where the branch requires no checks, for changes to workflows, test and build settings or other protected files, or for work asked for by somebody who may not approve. Revoking a standing approval turns it off. Protected files now also include test, lint and build settings, the code they load and files that a workflow or recipe names, so more work that Vespiary started by itself waits for you.
- With **Allow orchestrator to approve** on, work that needed a fix round lands without a person too, once its review loop approved exactly that commit and Vespiary itself queued every review and the fix answered every blocker. Accepted findings, a triage that let a blocker ship, another request for changes, a removed review or a review that you queued yourself still ask you. Standing and automatic approvals keep asking about such work.
- Pausing the review autopilot now also holds a clean-up of follow-ups that Vespiary queued by itself.
  Before, one that was already in the queue still started. A clean-up that a person asked for runs.
- New installations that can lead use PostgreSQL, set up for you, with a role that owns one database and nothing more. The `.env.example` of Compose selects it, the Helm chart takes `postgresql.enabled=true` at installation, and on Debian and Ubuntu `vespiary init` suggests it: `vespiary install postgres` lists each step that needs root and asks before running them (also on Arch, where `init` suggests SQLite). Satellites, macOS, Windows and unattended `init` without `--store` use SQLite.

  Existing installations keep their database until you move it with `vespiary store move`, so keep your `.env`: the daemon does not start on an empty PostgreSQL beside an installation in SQLite, such as after copying the new `.env.example` over yours. When you upgrade:

  - The daemon no longer starts with the database password `change-me`. Give the role a password of its own (`\password` in `psql`) and put it in `store.url` (with Compose: `POSTGRES_PASSWORD` and `VESPIARY_STORE_URL`) before upgrading.
  - Jobs, runners and reviews no longer see `/run/postgresql`. A project whose checks use the machine's own PostgreSQL over that socket has to connect over TCP. Run `vespiary install service` (and `vespiary install runners`) again for the new units.
  - With Compose, the database container now starts through a script of the checkout: update the whole `deploy/` folder, not `compose.yaml` alone. A new database, also an empty one under an old `.env`, gets the weak role.

- Keep queued GitHub Actions runs when a project may share a GitHub Enterprise
  repository over SSH and the HTTPS installation uses a custom port.
- Owners can no longer get at a file that somebody sent in a private chat. The audit log does not name such a file, and `node_put` from a person's MCP client sends a chat file only when it is that person's own dashboard upload. The orchestrator still sends any.
- You can choose which kinds of approval may be approved in private chat: commands, changes to
  protected files, agents' own requests, tool calls, or landing work and everything else. Set it under
  Settings → Messaging → Approvals, or with `vespiary messaging approvals --in-dm-kinds`. Every kind is
  allowed until you leave one out, and a no always counts. The group and the Approvals page answer as
  before. An older version cannot read the setting once something is left out: set it to `all` before
  going back.
- A project can set for itself how many review rounds Vespiary adds at a time (`autoExtendRounds`)
  and the most rounds it goes to without asking (`maxTotalRounds`), so a project's higher round limit
  now counts. While a triage approves by itself, setting a project's ceiling below its round limit
  ends a standing grant, as a lower round limit does. Once a project sets either, releases without this
  refuse that project's settings, also an older cluster member while it leads. Update every member
  first, and remove the values before going back to an older release.
- Each project has a **Rules** page that says in plain sentences what Vespiary does there by itself and
  when it asks a person: landing, reviews, checks after landing, pushes, and what waits in its merge
  queue. It only reads the settings.
- Keep queued GitHub Actions runs when required checks may use external credentials or another
  project on the same repository still needs the commit over SSH. Require a recent browser
  passkey to allow CI write on an existing managed GitHub App. Disabling CI write remains immediate.
- Keep queued GitHub workflows that can publish required contexts and respect
  merge queue lanes and check requirements across projects sharing a repository.
  Allow managed GitHub connections to opt out of cancellation and restore the
  previous CI selection when disabling an in-place App opt-in.
- Keep queued GitHub Actions runs when a project uses a trailing-dot HTTPS
  spelling of the repository and Vespiary cannot verify that both projects use
  the same installation.
- Keep queued GitHub Actions runs when a project may share the repository over
  SSH using a hostname with a trailing DNS dot.
- The merge queue is faster when many jobs wait. After the target branch moved, it asks the Git host
  once for the commits of all waiting jobs instead of once per job, and no longer downloads the whole
  history again for each of them. Looking at ten waiting jobs takes about half as many Git processes,
  and a landing about a sixth fewer. What may land, and what the queue says about it, stays the same.
- The merge queue now leaves out the checks that the plan of a change does
  without, and runs them after it landed. That happens only for steps that a
  project's list sets to `when-it-matters` or `after-landing`; where a standing
  approval or the orchestrator can land without a person, only for those with
  `skipAlone`. A step that picks its own tests then runs its `whole` command. Two
  wrong choices in 20 landings make the queue run every check again until the list
  changes. In a cluster, upgrade every node that can lead before you set such a
  step.
- When Git is stopped while the merge queue compares finished work with the target branch, for example
  because it takes too long, the queue now looks again. Before, it could withdraw work that was on the
  target already as "Source branch deleted". After three tries it goes on without an answer.
- When Git runs into its time limit while the merge queue fetches the commits of several waiting jobs
  at once, the queue now fetches those commits one by one, instead of running into the limit again
  after each move of the target branch. Fetching a single commit to compare it no longer downloads the
  whole history again. The queue also counts at most one unanswered comparison per minute, so a fault
  that lasts a minute no longer uses up all three tries.
- Contributors can check a change sooner while working: `npm run test:quick` and
  `npm run gate -- --quick` leave out the slow tests that are not near it, and say so. The usual
  commands run what they ran before.
- Vespiary now answers faster while many jobs run. A lead saves the samples and the live usage of its
  own jobs together every 10 seconds, as other nodes already do, so saving something no longer waits
  behind a write to the disk for each job, which on a slow disk took several seconds. Their charts and
  usage totals can therefore be up to 10 seconds behind. Load charts, notifications and the status
  page also open faster, as does the tasks page of a long history on PostgreSQL, and a project's list
  of checks no longer fails once its history names more than 32,766 jobs on SQLite.
- Chat is quieter and easier to read. Notes the orchestrator writes on its own arrive at once only
  when you have to act, up to 3 an hour for each person. Information, progress and what is over the
  limit join the daily digest, and the orchestrator is told so. Approvals, decisions, requests
  and Vespiary's own alerts never count towards the limit. A message about one matter has
  about 400 characters; a longer one is cut, keeps its `To do:` line and ends with a link. Approvals,
  answers and the list of waiting requests stay whole. Alerts name the job and project, links to
  Alerts are no longer cut, WhatsApp shows no stray `**`, and a held job is no longer called failed.

  What changes for existing installations: saved settings and rules stay valid and still win. Without a
  rule for `messages`, information the orchestrator addresses to you now waits for the daily digest
  instead of arriving at once. Its general information and its alerts to the owners, which the
  default preset left out, now arrive too: in the digest and at once. `notify_humans` refuses more than
  400 characters from an orchestrator. A daily overview is shorter, with a link to the dashboard.
  To get every addressed note at once again, without a limit, set two rules to `immediate`:
  `vespiary config set messaging.notifications.defaults.messages immediate`, and the same for
  `messaging.notifications.defaults.questions`.

- The dashboard keeps what it has just read from the database in memory, so pages that are open or opened again load with less work, most of all with PostgreSQL. A change shows at once, as before. Sign-ins, rights, tokens, secrets, accounts, approvals, settings and chats are always read from the database. With PostgreSQL the cache is on only while nothing else is connected to the database, so a second server or an open database tool turns it off. `store.cache: false` in `config.yaml`, or `VESPIARY_STORE_CACHE=false`, turns it off.
- Refresh the estimated standing approval expiry while the confirmation dialog stays open.
- Vespiary now remembers how each check of a project went and how long it took, for its own checks and for the jobs of GitHub Actions. Only code on a branch the project works on counts: checks of the merge queue once their commit landed, and runs of GitHub that the repository itself started there. A job that has not landed adds its failures only. A check that ended without a clear result, for example for lack of memory or time, is noted as unclear and is no run. Of single tests, those that failed, passed on a second try or took over 30 seconds are kept, 20 per run at most. A check counts as the merge queue judged it. Test times are read from Node and JUnit reports, so update the nodes to get them. Older nodes keep working in any order; checks they do not measure are unclear. Results are kept for 90 days and for the last 24 commits of a step on each branch. A project that gets another repository starts without results. For each new run of a watched branch Vespiary asks GitHub once for its jobs, and once more for each commit that is not the newest of the default branch.
- A Git account, a Git profile or a file remote can no longer be removed in the same moment as a
  project, a profile or a runner pool starts to use it, which left a name that led nowhere and broke
  the Git pages. A worker that is being cancelled together with its sub-jobs cannot add another one,
  and signing in with a passkey that was just removed is refused properly instead of failing with an
  internal error.
- On a new installation the merge queue now repairs work that fails the project checks: two tries, each reviewed, before it asks you. This uses your provider's usage. An existing installation keeps its setting; set "Repair attempts for failed checks" (`mergeQueue.gateRepairAttempts`) to turn it on or off.
- The daily clean-up of follow-ups now also repairs flaky and slow tests of a project's default branch, as far as **Checks** names them. It takes at most five in a job of its own, and at most four such jobs start by themselves in 30 days. Pausing reviews or turning the clean-up off stops them, a test that two repairs did not help moves to **Needs you**, and an agent cannot run such a job again. A person approves every landing of such a job, also with a standing or automatic approval. The request lists the tests and says that Vespiary did not check that they ran. The job reads the names of the tests. Results from satellites do not count. Where work that Vespiary started by itself, such a repair or a clean-up, changes a protected file and also takes tests away, the approval request now names the protected file.
- Vespiary can repair GitHub CI by itself after a landing. An owner turns on **Repair CI without being asked** per project with a passkey; it is off after the update. A small read-only job finds out why a step is red. Broken code gets one repair job for all failed steps, which is reviewed as usual. A repair that changes only code lands like other work, so a standing or automatic approval, also one you gave before this update, or the orchestrator can land it. A person approves a repair that changes a pipeline, a check script, dependencies, a test or build setting or anything else that can affect CI, and one that deletes or skips tests. A machine or account problem gives one message and no code change. There are at most two repair jobs and eight jobs in all per repair, three searches for a cause and 16 jobs a day per project, and three repairs a week for one step. If nothing can go on for six hours, or a step stays red for a day, you are told. Pausing all reviews or the merge queue stops these jobs too. Create fix job now also reads logs over 256 KB and shows the first error of the failed step beside its end. **Leave it** on a red step, or `vespiary projects ci NAME --leave ID`, ends repairs and messages until the step passes, also for a job that was renamed or removed. Repairs wait while a node that can lead runs another release: an older one does not hold queued jobs during a pause, and would land a finished repair without looking at which files it changes.
- Adding projects and joining machines now follow the same rules when two requests arrive at the same moment as when they arrive one after the other: a manager ends up with one project per repository, and a node belongs to one machine.
- Only a review Vespiary queued itself now counts for a standing approval, an automatic approval or
  the orchestrator. Work approved by a review that somebody queued by hand, or moved to another model
  or node, asks a person, because whoever queues a review writes its instructions. Running one of
  Vespiary's own reviews again still counts.
- Work stacked on a job branch that was never pushed can be reviewed again in a project with a Git
  host. The review compares with the commit Vespiary recorded for the job that owns the branch, where
  the host does not have the branch. The reviewer and the approval cards say that the work stands on
  work that has not landed, and name the job. No standing or automatic approval lands it until that job
  has landed or has an approving review of its own that a standing approval would accept. Update the
  primary first, then the satellites that run reviews.
- A triage or another independent review now goes only to a provider that a node with job slots has
  installed and signed in. With a review provider set, it stays on that provider while it has an
  independent model a node can run, so an orchestrator's account no longer pulls reviews to another
  one. A queued review whose provider no node can run now moves to such a reviewer by itself, and the
  audit log records each move. A node that is offline, draining or at a usage limit is waited for
  only in such a review's first 5 minutes in the queue, and a review that waits shows why. Failover
  no longer replaces a provider that a person named for a job while it cannot run. Conflict repairs, their reviews and the search for the cause of red CI choose
  their model the same way, and a job that no node with job slots could run now shows why it is held.
- A review in a project with a Git host looks its target up with the host alone, never in the shared
  clone, where a job could make a branch or tag of that name and so hide changes from the review. If
  the host no longer has the target, the review now stops with "the target branch is gone" instead of
  comparing with the default branch or with where the work started. The same goes for a target that was
  written as a shortened commit ID or as an expression such as `main~2`. Push the target again and
  retry the review, or queue the work again with a target that the host has. Update the satellites that
  run reviews too.
- Reviews and the **Changes** tab now read a copy that the daemon makes, where every Git object ID is
  computed from its content again. A changed object stops the review and is named, and so does a
  history that was cut short where that would hide a change. The diff also shows what the change tried
  to hide: ignored submodules, files behind `.gitattributes`, `.gitignore` or `.ignore` rules, and, in
  the **Changes** tab, the text of files that Git takes for binary. A review now copies the history of
  its commit, which takes a few seconds and about as much disk as a clone. It holds no tags, since a
  job can make them, so `git describe` finds none there. With an agent user, Git LFS files in a
  review's checkout are now pointer files.
- Keep the runner cache's `current` file readable by GitHub slots after a runner download. The daemon's `UMask=0077` left it owner-only, so every new runner version took all slots of the node out of service until someone changed the mode by hand. To repair a node that is in that state, run `sudo vespiary install runners --kind github` again on it with the options of the first install (`--max-slots`, `--docker`, `--memory`, `--cpu`), as it does not remember them.
- A runner pool's page now has the tabs Overview, Logs and Settings. The job history moved to Logs,
  shown a page at a time, where you can search it, filter it by result and slot, and sort it. The
  Runners list no longer shows the history; a pool's name there opens its page, which now also opens
  for people with `operate` for every project (Settings stay an owner's). The runner checks of the
  node moved to the top of the Runners list.
- Searching jobs and, on PostgreSQL, the log stays fast with thousands of jobs. It finds the same
  entries as before. The first start after the update builds the index and answers nothing until
  then: about 20 seconds with 50,000 jobs, longer on a slow disk. In a cluster on PostgreSQL, stop
  every member before you start the first one on this version, as for every upgrade. A member that
  still runs cannot write jobs or events meanwhile, and the leader loses its lease. The database
  grows, on SQLite by about twice the size of all prompts. The words of deleted jobs leave the index
  within about a day. PostgreSQL needs its extension `pg_trgm`, which Vespiary adds itself if its role
  may. Otherwise searches work as before and `vespiary doctor` says what to do.
- See how the checks of a project do: choose **Checks** under its name in Projects, or run `vespiary projects checks <name>`. Each check of the merge queue and each job of GitHub Actions has a row, such as "Passed 22 of the last 24, usually 4 min. Stopped 3 changes.", and opens to its last runs, the changes it stopped and the tests that failed or were slow. **Known flaky**, **Slow** and **Breaks often** mark the ones that need a look. If a check or test that failed is known flaky or breaks often, the job and the merge queue say so beside the failure. A label is information: it changes no result and leaves out no check. All runs of one commit on one branch count as one result, and there is no label below five. A check that ends after its project got another repository is no longer kept. Update the primary first; nodes need no update for this.
- A removal now holds when other requests arrive at the same moment. A sign-in of an app that was ended or revoked stays ended, a passkey that was just removed or moved no longer confirms a session, and removing a passkey or a person no longer fails with a server error while somebody signs in.
- A test that a run skipped, or never got to, no longer counts as passed in it. It could be called **Known flaky** or **Breaks often** although nobody had seen it pass. Now only a run whose report says that the test passed counts, from the first landing after this update on, so a label can come a few commits later. A job of a satellite also ends when its exit code is larger than PostgreSQL can store, as some on Windows are.
- Write a GitHub slot's cleanup record readable by the daemon through the state directory's group. Under the unit's `UMask=0077` it was root's alone, so reading it failed and the primary showed the node's CI calls as failed. Run `sudo vespiary install runners --kind github` again on each runner node, with the options of the first install (`--max-slots`, `--docker`, `--memory`, `--cpu`), as it does not remember them, to get the new cleanup script and to make the records already written readable.
- Several things that happen at once no longer get in each other's way. Two jobs that start with the same
  notes do not end in a server error with PostgreSQL, and a note that is deleted meanwhile does not
  fail the start. One clean-up of follow-ups runs per project, two restored branches both stay, and two
  servers can be set up at once with one configuration. The orchestrator cannot be moved to a provider
  that is being switched off, a project that is being removed gets no more reviews, and a forced removal
  of an account does not undo a change of the orchestrators made at that moment. A file dropped on a
  node lands once when the connection breaks, and the folder's size limit holds for drops that arrive
  together. The janitor asks again whether a job has started before it deletes the folder.
- Add `store.synchronous` to the bootstrap config, so a SQLite node can run with `NORMAL` instead of `FULL`. On a slow disk the fsync after every commit blocked the daemon long enough for a satellite to miss its tunnel pings and drop. `FULL` stays the default; set `store.synchronous: NORMAL` in `config.yaml` and restart the daemon to use it.
- With SQLite, the dashboard stays fast while Vespiary saves or searches, also on a slow disk. The
  database now has threads of its own: one saves, three answer pages, and a slow search no longer
  holds up everything else. Slow searches and totals use two of the three at most, so one stays free
  of them for small pages. A backup no longer stops the daemon either. A change that takes longer than
  60 seconds is undone and can be tried again, and one long wait for the disk no longer makes a node
  with SQLite give up the lead. SQLite now also overwrites most of what deleting or replacing text
  frees in its file; this does not erase a deleted prompt for sure. If the database stops answering
  for 5 minutes, Vespiary stops and its service starts it again. The daemon uses about 100 MB more
  memory for this. Nothing has to be changed for the update, and PostgreSQL works as before.
- A job can wait until other work has landed and then starts from the new state: `vespiary queue add --after-landed <job>`, `startAfter: "landed"` with `dependsOn` in the API, and `start_after` in the MCP tools, so the orchestrator and running agents can ask for it too. If that work will not land, the waiting job is parked with the reason.
- Vespiary stops after two tries at the same failed work and says so once. A follow-up that two
  fix jobs left in place moves to **Needs you**, and clean-ups leave it alone. The orchestrator
  can run or redo failed work twice. The merge queue starts at most two fix jobs for work that a
  check failed, also where **Most repair attempts** is higher, and its alert names them. After an upgrade, follow-ups that
  already had two tries move to **Needs you** without an alert.
- Jobs started by a job's agent can now move to a fallback at a usage limit instead of waiting, as
  other jobs do. The agent can also send such a job to the swarm provider or to a provider listed in
  `swarm.fallbacks`; `ollama` and `mlx` take only read-only work this way. A job pinned to an account
  keeps its jobs on that provider.
- With PostgreSQL, a database that restarts, hangs or disappears behind a broken network no longer
  ends or blocks a running Vespiary. A lost connection fails only what was running on it, every wait
  has a time limit, and the daemon leads again by itself once the database is back. A job that ends
  meanwhile keeps its result. When the answer to a change got lost, Vespiary says that it may be
  saved, and looks it up later. It also stops in time while the database is silent. At start it waits
  up to 60 seconds for the database and says so, and the system service starts after a PostgreSQL on
  the same machine. To get that order for an existing system service, run
  `vespiary install service --systemd-system` once as root with the original options. Values of rows
  that PostgreSQL quotes in its errors no longer reach the log.

  **If your PostgreSQL runs on another machine, look at `store.url`.** Without `sslmode` the connection
  is not encrypted, so others on the way can read the password. `vespiary init` now refuses that for a
  new installation. An existing one keeps working, with a warning in the daemon's log at each start and
  in `vespiary doctor`. A later version will not start without a decision: add `sslmode=verify-full` to
  the URL, with `sslrootcert=/path/ca.pem` for an authority of your own, or `sslmode=disable` if you
  trust the network. The Compose files now say `sslmode=disable`, since their database is on the same
  machine. Add it to the URL in your own `.env`. A `store.url` that contains `://` but does not begin
  with `postgres://` or `postgresql://` is now refused, and so is one with a login but no `://`, such
  as `user:password@host/db` or `host=... password=...`. They used to create a SQLite file under that
  name.

- What you switch off now stays off when another change is made at the same moment: MCP access and public repositories of a runner pool, a capability or the drain state of a node, and what you close in the file sharing of a node. A change of a project's Git policy or merge queue settings no longer puts back older values of its other settings: if the project changed meanwhile, it asks you to try again. Withdrawing a rejection takes back only the answers that were there, so one given in that moment still counts.
- **Checks** in a project now names the tests that failed or took over 30 seconds also for a check without a test reader, if it runs Node's own test runner with the default `spec` reporter. A test that usually takes that long gets the label **Slow**. There is nothing to set, and no result changes: the exit code and the output of a check decide as before. Vespiary says nothing about a run whose output does not add up, for example if the check prints something after its tests. Tokens without a person do not get the names. Update the nodes to get them, in any order. An older node sends none, and an older primary is sent none. While a cluster still has members of an older version, those can show the names to agents too, and call such a test **Breaks often**.
- **Checks** in a project now also names the failed and slow tests of a check that runs Vitest (4 and later) or Playwright, without a test reader, as it does for Node's own test runner. There is nothing to set, and no result changes. Vespiary says nothing about a run whose output does not add up, or that prints something after its tests, such as a table of the coverage. The tests that Playwright counts as flaky are not named.
- Contributors wait a third less for the tests, which no longer wait for the disk and set up their
  databases once for each file.
- Your access token can now accept the open findings of a stuck review, as your passkey does, when it may approve and manage the project and names the request. Revoking the token takes that yes back. Whatever carries out an approval now also checks that the yes was given in a way that counts.
- Your own access token now counts for some approvals that needed your passkey. An owner's token with "Everything an owner can do" may approve a new MCP server or an unsigned skill. An agent's question about changing Vespiary itself still needs a passkey or the CLI on the server. A token of somebody who may approve for the whole server may approve a system upgrade. Tokens of jobs, nodes and the orchestrator get no new right. No token can approve what it asked for itself, and an MCP server or skill that a token installs now counts as asked for by it. A new kind of request that Vespiary files is only for owners with a passkey until it gets a rule of its own. Approvals now record how they were answered.
- Your own API token can now approve a landing as you, if you may approve landings in the project and its list has **Decide approvals** and **Answer jobs**, or **Everything an owner can do**. It never approves work that you queued, ran again or asked for, in person, through any token of yours or through the orchestrator, nor work you turned down or work whose asker nobody can tell, such as work queued with the CLI on the server. Tokens you already have with those permissions gain this with the upgrade, so revoke the ones you would not trust with it. You are told about each approval, revoking the token takes it back, and tokens of MCP clients, jobs and the orchestrator still approve nothing.
- When automatic landing or a standing approval is off, the merge queue now has a button to turn it on again, with the same passkey confirmation as before, and says why it ended: what changed in the settings, who revoked it, or when it expired. Before, the button was hidden in the ⋯ menu. **Queue reviewed work** now shows a list icon instead of a lightning bolt, which read as automatic landing being on.
- A test keeps the label **Slow** when later runs of its check were green but nothing could read their tests. Until now, each of these runs counted as one in which the test was fast.
- On a large database the Usage page comes up faster when you return to it: Vespiary keeps a report
  that took long to add up in memory. Its numbers can be up to 30 seconds old, or 5 minutes old on
  your first look back, and the page then says "As of" with their time. You only ever get the numbers
  of the projects you can read at that moment. Small installs see no difference. Nothing to set up.
- Require verified job lineage before recording a displaced branch for CI
  cancellation. Protect required checks on retained merge queue targets and
  recognize the indexed spelling of the built-in GitHub Actions token. Managed
  GitHub App connections can turn off CI write without replacing their key.
- Queue cancellation of displaced CI runs when a satellite publishes a verified
  review fix to the previous fix's branch. Require owner confirmation to disable
  CI write for a Git integration through the command gate.
- A slow Git host no longer makes the rest of Vespiary wait while you add a Git account, queue a job
  with linked issues or file a landing decision. Removing a project now holds up beside jobs that are
  queued, resumed or retried at that moment, and a job left without a project is cancelled and no
  longer holds up a satellite.
- Watch GitHub CI on every branch the merge queue lands on, not only the default branch, and keep one record per red step (branch, workflow and job). A failed run is found although newer commits are running, and only a pass of the same step closes its record. Steps that fail in the same run for the same cause share one notice, with the cause as far as GitHub says it: a payment or spending limit, a lost self-hosted runner, or not known yet. All steps of a project that one unpaid bill stops share a notice. Runs of forks, pull requests and comments open and close nothing. Default branches that are red during the update are reported once more. Nodes can be updated in any order: while an older node leads, records stay as they are.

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
