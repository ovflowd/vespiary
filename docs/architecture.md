# Architecture

Vespiary runs one Node.js daemon per machine. The daemon keeps its state in a store, runs the
orchestrator agent and starts one process per job.

## The daemon

`vespiary daemon` listens in two places:

- **TCP** on `listen.host:listen.port` (default `127.0.0.1:7700`): the REST API at `/api/v1`, its
  event stream at `/api/v1/events`, MCP at `/mcp`, the dashboard at `/`, the [API reference](api.md)
  at `/api/docs`, health checks at `/healthz` and `/readyz`, and Prometheus metrics at `/metrics`.
  The API, the events, MCP and the reference need a passkey session or a bearer token. The health
  checks and the dashboard's files are open, and so are the OAuth endpoints MCP clients sign in
  through ([mcp.md](mcp.md#oauth)): the metadata under `/.well-known/`, client registration (rate
  limited, at most 200 clients), the token and revocation endpoints, and the consent page at
  `/oauth/authorize`, which approves only for a passkey session. `/metrics` is open to requests made
  directly from this host, until `listen.trustProxy`, `instance.publicUrl` or `dashboard.origins`
  says that people reach it some other way. Then, and from anywhere else, it needs a read token.
  The dashboard has no build step. At start the daemon reads its files and serves them below
  `/assets/<digest>/`, named after their content, so browsers keep them for a year. `index.html` is
  checked on every visit. The notification worker, manifest and icons use stable URLs under
  `/push/` and are revalidated on use. The worker’s scope excludes the dashboard. The page carries the import map, allowed by hash in the
  Content-Security-Policy, and a preload link for every module `main.mjs` imports.
- **A unix socket** at `$VESPIARY_HOME/run/vespiary.sock`, mode 0600, for the local CLI. Whoever can
  open it is the admin, with no password or token.

The daemon starts the modules below in order and stops them in reverse. A module that fails to
start is logged and left stopped, and the rest keep running. The orchestrator and messaging run
only on the cluster leader, so each orchestrator runs once and each chat bot has one connection. Only
the leader holds the SSH connections to nodes, too.

| Module       | What it does                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| providers    | Runs Claude Code, Codex, OpenCode, Grok, Copilot, Perplexity, Ollama, MLX; parses output, counts usage                                    |
| security     | The confirmation gate (`vespiary gate`, a Claude Code hook) and the optional commit signer                                                |
| auth         | Passkeys (each a person's), the setup code, invites and web sessions                                                                      |
| mcp          | The MCP server at `/mcp`, and the OAuth authorization server its clients sign in through                                                  |
| cluster      | Leader election, node health, the routes satellites use and the SSH connections to nodes that cannot open the primary                     |
| git          | Git accounts, commit profiles, job signing and the git grants jobs and satellites get                                                     |
| metrics      | Host and per-job CPU, memory and disk, how late the daemon responds, and `/metrics`                                                       |
| alerts       | Closes [alerts](dashboard.md#alerts) that are no longer true and expires old ones, once per store                                         |
| executor     | Leases jobs, prepares worktrees, starts and watches agents, reports results                                                               |
| janitor      | Cleans up idle worktrees, old logs, events, samples, deleted jobs' files, Docker if asked; the primary runs a satellite's over its tunnel |
| runners      | Supervises this node's [remote runners](runners.md) and holds jobs their requests lead to                                                 |
| updates      | Reports this node's agent CLI, system, runtime (Ollama) and Vespiary versions, and applies agent CLI and approved system package updates  |
| sources      | File remotes for file projects, and applies their approved writes back to SFTP, SCP and Samba                                             |
| integrations | One list of everything the daemon connects to, over the services that own each, with their tests                                          |
| messaging    | Chat platforms, inbound message routing, notifications, progress and the daily brief                                                      |
| orchestrator | Starts the orchestrator agents, watches their panes, wakes and restarts them, shares the work                                             |

## The store

The store is SQLite (`$VESPIARY_HOME/vespiary.db`) on one node, or PostgreSQL when several nodes
share state. The API, MCP, chat, the CLI and the modules all go through the same services, so an
action does the same thing wherever you start it.

`restore`, `store move` and the backup of a PostgreSQL store share one copy of all of it
(`store/copy.mjs`), from either database into either, in one transaction of the target: it gets the
schema there, the rows are compared table by table, and triggers build what is derived, such as the
search index. The tables and columns are listed in `store/copy-tables.mjs`, which a test holds
against the migrated schema. A backup of SQLite is made with `VACUUM INTO`. Every backup Vespiary
writes, also the copies a move or a restore keeps, is encrypted and authenticated in chunks
(`store/backup-seal.mjs`); a restore verifies the whole file before it reads any of it, and what runs,
reaches or approves stays as it is in use (`services/restore-running.mjs`, and beside it
`restore-credentials.mjs` for what says where a token goes and `restore-queues.mjs` for what an
owner refused in a merge queue). A `kv` namespace stays as it is in use
unless it is listed as coming from the backup. A restore asked for on the
dashboard waits in `restore-pending.json`, and the daemon applies it as it starts again, before it
opens the database (`cli/store/pending.mjs`).

Pages of the dashboard can be answered from memory ([read cache](#the-read-cache)).

No other program may open a live `vespiary.db`; `vespiary backup` copies it through a connection of
the daemon ([Backups](deployment/bare-metal.md#backups)). SQLite runs it in WAL mode and locks
it with POSIX locks, which belong to a process and a file, not to a descriptor: if the daemon
opened and closed a descriptor of its own on `vespiary.db` or `vespiary.db-shm`, it would drop
every lock SQLite holds there, and another program would take the database for unused, rebuild
`-shm` under the daemon (`SIGBUS`) or delete `-wal` and `-shm` on exit while the daemon still
writes to them. So only SQLite opens these files; the store makes them owner-only by path when it
opens them. On Linux the daemon checks at start and every minute, from `/proc/self/fd` and
`/proc/self/fdinfo`, that it still holds the locks on `vespiary.db` and `-shm` and that none of the
three files was deleted under it, and logs an error when either fails. `GET /api/v1/status` reports
it under `store.files`, and `vespiary doctor` as `store files`.

The daemon opens SQLite on threads of its own, so its main thread does not wait for the database:

- One thread has the only connection that writes. Transactions, single writes and most reads take
  turns there, in the order they were asked for. Nothing goes to the front of that line: renewing a
  lease, stopping a job and revoking access wait their turn too. Only what a transaction reads
  inside itself still holds when it writes: after a read outside, the change of another request can
  come first, as on PostgreSQL. A transaction that takes longer than 60 seconds is undone and fails
  with `E_UNAVAILABLE`, because every other write waits for it. Migrations have no limit.
- Three threads with read-only connections answer the reads of `GET` requests, from what is saved,
  also while a transaction is open. `GET` routes that decide or change something (signing in, OAuth
  consent, invites, backups, files on other nodes, live streams and a few more) read in turn on the
  writing thread. `IN_LINE_GETS` in `src/api/constants.mjs` lists them; add a route there when it
  writes what it worked out from its reads, or when somebody acts on its answer. While a write of
  the same request is not saved yet, its reads wait in line behind it, so it never reads anything
  older than what it wrote.
- Heavy reads, such as searches and totals, use two of the three at most, so one is always free of
  them for small reads. A statement counts as heavy until it has run once in less than 50 ms of
  processor time, and for ten minutes again once it took that much.
- A page does not wait for the note of when its sign-in was last used, which is saved in the line of
  the writes.

Nothing a transaction left running can write after it ended: the store refuses it. If one of the
threads ends, the daemon logs why, fails the reads that wait, stops with an error and is started
again by its service. The threads get the path of the database only: no environment and no master
key. One more thread makes the backups. All of them start with the daemon, so an update that replaced
the package before the restart changes nothing for them.

A thread can also hang, such as on a disk that no longer answers, and nothing can end it from
outside. So once the writing thread or a reading one has been at the same statement for 5 minutes,
the daemon treats it like one that ended, and does not wait for it: the process is replaced by one
that only exits with status 1, which its service or container starts again. Migrations, the one
rewrite of the file after old private chats were encrypted, and backups take as long as they take,
and do not count. A second stop signal ends the daemon the same way, without waiting for a statement
under way. A disk on which not even that works, because the system cannot end the thread, needs a
restart of the machine.

SQLite starts its journal (`vespiary.db-wal`) again only when nothing reads just then, usually at
4 MB. Under searches without a pause it grows, so the writing thread empties it at 64 MB, waiting for
reads under way for up to 5 seconds. If one takes longer, it tries again a minute later.

Database triggers keep an index of the titles, branches and prompts of jobs, so that a search does
not read every prompt. It finds text of three letters or more. For shorter text, or among at most
1,000 jobs that the filters leave, a search reads the prompts. On SQLite the index takes about twice
the size of the prompts. A search no longer finds a deleted job, but the words of its prompt stay in
the index until the janitor merges it: whoever can read the file can put the prompt together from
them. As that rewrites the whole index, a full pass does it only once 1% of the jobs are gone or one
is gone for a day, and not on a critically full disk. SQLite overwrites with zeros most of what a
deletion or a change frees in its file, but copies of a text can remain in unused parts of the file
until SQLite uses them again, or `VACUUM` removes them. So a deleted prompt is not surely erased. The
journal can also hold the old text until later writes cover it or the daemon stops. On
PostgreSQL the log has such an index too, without the events of requests, whose title can come from
a private chat. PostgreSQL needs its extension `pg_trgm` for this ([Members](cluster.md#members)).

On PostgreSQL each daemon keeps up to ten connections. A lost one fails only the statement or
transaction on it, and the next one opens a new connection. While the database is away the leader
[steps down](cluster.md#how-leadership-works), and it leads again by itself afterwards. A starting
daemon waits up to 60 seconds for the first answer of the database (the system unit also starts
after a local `postgresql.service`). If the database goes away again before the modules start, the
daemon ends, and its service manager starts it again. A module that loses the database while it
starts is started again until it runs. One that stops gives the database up after 15 seconds. A job
that is just saving its commits can add 8 to that, and is finished by the next start. Once it has
answered, a certificate that expires or a password that changes counts as away too. A job that ended
meanwhile keeps its result on its node until the database is back, as long as its lease lasts. On a
satellite that holds while the primary answers. No other wait lasts forever either:

| Wait                                | Limit | Why                                                                                                                       |
| ----------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------- |
| To connect                          | 10 s  | Lost packets are sent again three times within 7 seconds                                                                  |
| Of a transaction between statements | 15 s  | Only the daemon's own work lies there; a member that vanished holds its locks this long                                   |
| For a lock                          | 35 s  | Every commit with an event queues at one lock, behind a slow disk or a member that vanished, and others wait for its rows |
| For a free connection               | 40 s  | All ten may wait for the same lock                                                                                        |
| For a statement, its locks included | 60 s  | The slowest searches of 24,000 jobs take under a second, also without the text index                                      |
| For an answer                       | 65 s  | The server gives up first and says why; after this, the network lost the connection without telling anybody               |

When a wait for a lock or an idle transaction reaches its limit, nothing was saved, and the caller
gets `E_UNAVAILABLE` to try again, as while the database is away.

Migrations have no limits, but the server gives up a member that vanished in one after 40 seconds.
Vespiary sets the limits by statement on every new connection, over what the role or the URL says.
Through a pooler such as PgBouncer they hold in session mode. In transaction mode the
limits of the server (lock, idle transaction and statement) may be missing on some of its
connections, and reach other programs that use the same login. The connection and answer limits hold
in both, and migrations stay without any. A pooler that is up while its database is away answers by
itself: Vespiary may then end at start instead of waiting.

When the connection is lost during a commit, nobody knows whether it went through. The caller gets
`E_UNAVAILABLE` with the advice to look before trying again, and over HTTP no `Retry-After`. Once
the database answers, Vespiary looks for the event of that change, and if it is there, tells the
rest of the daemon as after any other commit.

What PostgreSQL adds to an error about the row it refused (`DETAIL` and `CONTEXT`) is dropped, since
it quotes stored values. The database's own log still has it.

Many requests run side by side, so what one reads can change before it writes. A check that decides
about a write belongs in the same transaction, and holds only with one of these, named in the code
beside it:

- a lock on the row it read (`forUpdate` or `forReference`), or an advisory lock where there is no
  row yet
- a condition in the `UPDATE` or `DELETE`, with a look at how many rows changed
- a unique key
- a `SERIALIZABLE` transaction, whose body can run more than once

Two transactions that take the same locks in opposite order end in a deadlock on PostgreSQL, so
there is one order: people (`lockPeople`), then the locks for one kind of decision (the choice of
follow-ups, a new default), then jobs, then the project, then the project's follow-ups. Within a
review loop, the first work comes before the work under review, and that before its review
(`lockSeriesJob`). Locks that everybody needs come last: right before the commit the transactor
writes the audit entries, whose counter is one row (`tx.last`), then the change marks and the
events. A `SERIALIZABLE` transaction writes its audit entries at once: PostgreSQL refuses it that
row once another commit changed it, so a long one would fail at every attempt. Renumbering the
queue takes all its jobs or none (`SKIP LOCKED`) and tries again. A transaction never waits for a
Git host, another machine or a model. Tests refuse that.

What is kept in memory must not outlive a change: a read that began before a save can end after it,
and a server that starts follows the changes of others from before its first read.

An approval, a sign-in, a host or a job can answer minutes after it was asked. What was checked
before the wait is checked again after it: whether an owner still allows the action, and whether who
started it still may. An answer about a credential, a branch or a runner pool is stored only while it
is about what is there now.

Secrets are encrypted with AES-256-GCM under the master key (`$VESPIARY_HOME/master.key` or
`VESPIARY_MASTER_KEY`). Account APIs use `secret:<id>` references and keep the values private.
A trusted satellite daemon holding a job lease can receive the Git transport credential for that
job ([Git accounts and signing](security.md#git-accounts-and-signing)).

The leader checks Web Push subscriptions every minute, separately from chat. Each browser gets
only the kind of unread notice and whether other kinds are waiting. The same access rules,
personal categories and quiet hours apply as for chat, and so do the instance's quiet hours and
its [schedule for all channels](messaging.md#notification-settings). The bell has the details.
Google, Mozilla, Apple or Microsoft can see delivery times and hold a message for up to four
hours, even if access changes in the meantime. The server seals subscriptions with the master key and derives its
Web Push signing key from it, so leaders share the same identity.

Most state changes write a row to `events` in the same transaction. The dashboard follows them on
`GET /api/v1/events`, which replays from an id and then streams, and chat progress messages
subscribe to them. On PostgreSQL, each member polls the table every second to see events
from other nodes. Events carry ids, never secrets.

What has no event of its own, such as an account or a project, sends `data.changed` once the
change is committed, and an open page reads its data again. The signal names only the area and the
node. Dashboard sessions alone get it, and it is not stored: on PostgreSQL, `kv` keeps the last one
per area, which the other members find with the same poll. Running jobs report token usage all the
time, so that area is signalled at once and then at most every five seconds.

A page of the dashboard opens that stream and its others (a job's log, an orchestrator's console,
the audit log) over [one WebSocket](security.md#the-dashboards-live-socket). As server-sent events
each would hold one of the six connections a browser opens to a host over HTTP/1.1. A socket that
drops opens again by itself, and the streams that have event ids go on after the last one the page
got. Where it cannot open at all, the page follows the same routes as server-sent events.

### Reports kept in memory

`GET /usage` adds up every usage row of its period, which takes a while on a large database, so the
daemon keeps a slow report in memory, with SQLite and with PostgreSQL:

- Only a report that took 15 ms or more to compute is kept. A small install computes every one.
- It is kept per query and per set of projects, read from the database on every request. Whoever
  loses a project gets another entry with their next request; callers with the same projects share
  one, as their answer is the same.
- Up to 30 seconds old it is answered as it is. Up to 5 minutes it is answered at once and computed
  again behind. An older one is computed while the caller waits. `asOf` in the answer is when its
  numbers were read, and the Usage page says so from 30 seconds on.
- At most 100 reports of up to 1 MB each, the oldest first out. A restart drops them.

It is for showing only: budgets, limits, `vespiary status` and the agents' tools read the database.
A test fails if anything but a route imports it (`src/api/page-cache.mjs`).

### The read cache

The store keeps the rows of some reads in memory (`store.cache`, on by default), so that a page
that is opened again does not ask the database again. What changes something never reads it. The
checks of whether a person may see a job read it with the page, from kept job and project rows;
their rights and sessions are always read from the database:

- Only the `GET` routes in `CACHED_GETS` (`src/api/constants.mjs`), signed in with a dashboard
  session, are answered from it. The command line, access tokens, agents, MCP, nodes and the
  daemon's own work read the database, as does everything inside a transaction.
- A read is kept only when every table it names is in `CACHED_TABLES` (`src/store/constants.mjs`):
  jobs and what belongs to them, projects, usage, samples, nodes, the board and CI results. People,
  groups, tokens, sessions, passkeys, secrets, accounts, approvals, settings, `kv`, chats and
  requests, events, the audit log and memories are always read from the database, and so are
  searches and queries that ask for the time.
- A change the daemon saves is seen by the next read. Each write marks the tables it changes,
  also those its triggers and cascades change, when it is sent and when it is saved; a kept result
  counts only if none of its tables was marked since before it was read.
- On SQLite the daemon asks before a page takes anything from memory whether another program
  wrote to the file, and drops everything if one did. While the writing thread is busy, the page
  reads the database.
- On PostgreSQL the cache is on only while the daemon is alone there: it is off while anything
  else is connected to the database or a second server leads, and it drops everything when a
  Vespiary command wrote beside it. An entry ends after 60 seconds, which covers a change made by
  hand with `psql`. A connection pooler between Vespiary and PostgreSQL keeps the cache off.

It holds at most 32 MiB in 5,000 results, none larger than 1 MiB. `/metrics` tells how often it
answered, what it holds and whether it is off, as `vespiary_store_cache_*`.

## The queue

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue
  queued --> leased: lease (node, token, 5 min)
  leased --> running: agent started
  running --> succeeded
  running --> failed: not retryable
  running --> queued: retryable or lease expired, attempts left (backoff)
  running --> parked: retryable or lease expired, attempts used up
  queued --> parked: held by a human
  queued --> cancelled
  running --> cancelled
  parked --> cancelled
  parked --> queued: resume or retry
  cancelled --> queued: resume or retry
  failed --> queued: retry
```

A `leased` job can fail, expire or be cancelled like a `running` one. `failed` is final unless
someone retries the job. Jobs run by priority (highest first), then rank, then age. Moving a job up
or down changes its rank, and moving it past a job of another priority gives it that priority. Jobs
[of the merge queue itself](merge-queue.md#place-in-the-job-queue) go before that order, and a job
[too large for the free memory](capacity.md#jobs-that-do-not-fit) lets others pass for a while.

### Waiting for somebody's answer

A parked job can wait for an answer that somebody else has to give, today a
[runner approval](runners.md#jobs-that-follow-a-runners-request-need-approval). Its `waits` lists
each one: the `kind`, the approval's `ref` and `state`, and `since` when. The job is queued once
every one of them got a yes, and cancelled on a no. No node leases it before that. Parking a job
yourself, its dependencies and the pauses between attempts are not waits: a job you parked stays
parked after the yes.

Every five minutes the leader checks jobs parked for at least six quiet hours. Change the
delay with `vespiary config set swarm.parkedRetryHours 12`, or use `0` to turn it off.
A matching runner and provider must be available. The leader offers a job once to one running
orchestrator, which checks the failure and current conditions before calling `queue_resume`.
It can leave the job parked without asking anyone. If there is no running orchestrator, the leader
can retry a lost runner connection, provider outage, usage limit or network failure on its own.
Infrastructure failures, checks with evidence of a cause outside the change and a moved target
need the orchestrator's judgment. Unknown failures, holds, unanswered questions, approvals,
policy refusals and credential or signing problems stay with a person.

The server checks again when resuming. Each retry gives one attempt at the same queue position
and spends one of the two tries shared by the work and its copies. The job remembers each cause
it tried, so another failure for that reason stays parked even if the details change. A project
gets at most five such retries in any 24 hours. The job history, shared count and project times
survive restarts. A person can still resume a job manually.

While a job waits, `resume`, `retry` and **Run again** are refused. An admin can run it anyway where
the kind allows that, which runner approvals do. A job that waits for two or more answers also stays
unleased on a cluster member that runs an older release.

Leasing is atomic, and each lease carries a random token that every later call (heartbeat, running,
complete, fail) must present. A node that lost its lease, after a network split for example, can
never overwrite a job another node now holds. Every 15 seconds, each node sends jobs whose lease ran
out back to the queue, or parks them when no attempts are left.

A job whose node lost its connection, or restarted and took the job with it, starts again without
using up an attempt, up to three times. From then on each loss counts, so a job that brings its
nodes down still ends. After two losses on one node it waits up to five minutes for another node
that can run it. Failed checks, limits and the agent's own errors always count, and so does a
process that vanished while only the daemon was down. The merge queue has retries of its own, so a
lost connection uses up the attempt of its jobs. The review loop does not replace a review that used
up its free retries.

The token stops a node that lost its lease from writing, and the executor stops it from running the
job. The primary waits one full lease period after startup before reclaiming overdue jobs.
A satellite that misses a lease reply can repeat its request during the original five minutes.
Each successful replay grants a full five minutes, but the deadline for retries stays fixed.
After that deadline only a node that received the lease can renew it with a heartbeat.
Each lease and renewal carries its duration. The executor counts from when it sent the request
and starts stopping the agent 13 seconds before the five minutes run out. With an older primary
that sends no duration, it assumes 60 seconds. Older nodes still stop after 47 seconds.
On start, the executor stops anything left from jobs this node no longer holds. With [reattaching
after a restart](#jobs), no job is lost and no job runs on two nodes at once.

## Jobs

For each job, the executor:

1. Uses the job's pinned account, or [draws one](providers.md#account-weights) of the provider's
   accounts by weight and the room left in its [usage windows](providers.md#usage-windows). It skips
   accounts that hit a rate limit within the cooldown, accounts waiting for a
   [usage limit](#usage-limits) to reset and accounts whose window was last seen full.
2. Asks for the job's [git grant](design/git-profiles.md#grants) (its project's account and
   profile, from the primary on a satellite) and, with its credential, fetches the project into a
   clone in `repos/<project>`, shared by its jobs, and creates
   a worktree in `worktrees/<project>/<job>` on the branch `vespiary/<job-id>` or a
   [requested branch](git.md#job-branch-names), from the job's base
   ref, with a scratch folder as `TMPDIR`. By default the clone is blobless. The files
   of the commits the job starts from, merges,
   lands or is compared with are fetched first. An agent has no Git login, so in a private project
   it may not be able to read other versions of a file, as `git blame` does. With
   [full clones](configuration.md#full-git-clones), the daemon fetches all branch history before
   the job starts. A `path` project that
   is a git repository gets worktrees from the folder itself. A plain folder allows read-only jobs
   only. A
   [file project](cli.md#projects-from-file-remotes) is first pulled from its SFTP, SCP or Samba
   remote into a snapshot repository in `repos/<project>`, and gets worktrees from that.
3. Creates an `agent` token for the worker to report progress and ask questions over MCP.
   A review can also read [scoped results](mcp.md#job-requests-and-reviews).
4. Starts `vespiary exec-wrapper --job <id>` in its own process group, as a transient systemd user
   unit (`vespiary-job-<id>`) when `executor.launcher` allows it, or as the
   [agent user](security.md#agent-user). A job leased again on the same node first waits for its
   previous attempt to stop. The wrapper runs the project's setup command in a new worktree, with
   its output in `jobs/<id>/setup.log`, then the agent CLI, with its stderr in `stderr.log`. It
   streams the output to `jobs/<id>/output.jsonl`
   without the [job's keys](security.md#keys-in-the-output-of-an-agent), counts tokens and writes
   `status.json` when the agent exits. Every ten seconds it saves changed counts to
   `usage.json`, using the matching session log for Codex. The executor replaces the current
   attempt’s usage with each snapshot and reconciles it with the final report. With the
   [ACP adapter](providers.md#jobs-through-the-acp-adapter) on, `vespiary acp-run` stands where
   `claude -p` stands, in the same process tree, and prints the same records.
5. Renews the lease every 15 seconds while the agent runs. Then it records usage, keeps the first
   lines of `result.md` as the summary, writes the [final commits](#final-commits), pushes the
   branch if the project says so, completes or fails the job, and revokes its token. A push that
   fails does not fail the job: the job succeeds with `pushError` saying which node has the work, why and what to do, and an alert. If its
   work cannot be committed or signed, the job fails, and the work stays on the node. If the queue
   is unreachable, it retries the result for up to about a minute and a half while it holds the
   lease.

When a writing job times out, is cancelled or loses its connection, its node tries to save
its work so far as a private Git tree snapshot in the job folder: its commits and uncommitted
changes, without what it merged from the target. The snapshot excludes ignored files. It has no
branch, commit or check result, and leaves with the job folder or when the job runs again there.
An unresolved merge stays in the worktree until the agent resolves it. A snapshot cannot
represent the conflicting versions. Cancelling stops the job until someone explicitly runs it again.

A finished job commits nothing while Git lists a file as unmerged, as after a conflicted
cherry-pick, revert or stash, or while a rebase is unfinished. It fails with the reason and can
run again in the same worktree, where its agent can finish or abort the rebase. Nothing is staged
for a target check while a rebase is unfinished. If the target has moved, so that neither `HEAD`
nor the job's branch has it, Vespiary stops before comparing or merging it, even if all conflicts
are staged. Copy any files you need and start a new job. Uncommitted work stays in the original
checkout. [Never run Git yourself there](security.md#your-own-commands-where-jobs-write). A pending
merge is handled as above, and is committed once its conflicts are resolved.

A retry or rerun gives the previous node up to 30 seconds from eligibility if it is still
online. Existing node pins and the rule after two connection losses take precedence. An attempt
that ends before its agent runs changes neither that node nor a request to start fresh.
On that node a retry reuses the worktree as it is, with its ignored files. A rerun restores the
snapshot to a clean checkout. On a fresh start or a return from another node the executor archives
the previous working files, ignored ones too, and the index before it rebuilds the checkout. A clean
checkout is not archived. Commits of earlier attempts stay on the job's branch. These
archives stay in `jobs/<id>/retained-*/` until the job folder is removed.
If the node is gone, the snapshot is missing or it no longer applies, the prompt says the job
starts clean, or that only earlier commits are there. Snapshots stay local. The prompt marks
recovered work as unchecked and gives the reason the attempt stopped. Checks and review still
cover the whole change.

A job waiting for a Git credential before starting goes back to the queue for 30 seconds
without spending an attempt. After the agent finishes, a job with no changes completes
immediately. If a push needs a credential, the executor commits the work locally, keeps a
recovery ref and retries the grant up to four times at 30-second intervals. If the credential
is still unavailable, the job completes with a push alert and frees its slot. On the primary, use **Push again**
on the job page once the credential works.

Jobs are not children of the daemon, so they keep running when it stops, and it resumes watching
them when it starts. A job that died in between finishes from its `status.json`, or fails as
retryable without one. With an agent user, a job finishes only when
[no process of its unit is left](security.md#agent-user). In a container, a restart ends the jobs and
the queue gives them back.

A project's worktrees share one repository, so one job can break the next, for example by running
`git config` with an inherited `GIT_DIR` or by a shallow fetch. The executor snapshots the
repository's protected config keys and shallow state before each job. Afterwards it restores the keys
and, if it can read the project without the job's login, the history. Otherwise the project's next
fetch does that. It saves what the job changed in the job's folder and reports it with the result.

### Jobs that hang

A job can stop making progress without ending: a CLI that hangs, a network call that never
returns, a prompt that waits for input nobody types. The node that runs a job looks at it twice a
minute once its agent has started. A job counts as quiet while all of these hold:

- its `output.jsonl` and `stderr.log` do not change,
- its processes use less than 1% of one processor (its control group under systemd or an agent
  user, else its process tree with the children that ended, and every process that carries the
  job's `VESPIARY_JOB_ID`, wherever the agent moved it),
- its processes read and write less than 256 bytes a second, where the daemon may read that (not
  with an agent user). Linux counts what a program takes from a socket only if it uses `read`, as
  Node.js does, and not `recv`, as many other programs do. Vespiary's own wrapper is left out: it
  looks at the job's files and login all the time.

After `swarm.stallTimeoutMin` quiet minutes (45 by default) the node asks the queue whether the job
waits for a sub-job that is queued or running, or for an approval it requested, also one a tool
asked for on its behalf. A question or a blocker the agent posted is not such a wait. If so, or if the queue does not answer, the count starts again, and once
more when that wait is over, so that the job has the whole time after it. Otherwise the node stops
the job the way a cancel does, wrapper and agent with their whole process group, and fails the
attempt as `stalled`, also when the daemon restarts while the job stops. Without an agent user, a
process the agent moved to a session of its own can outlive that stop, under systemd for up to 90
seconds. The node finds those by the `VESPIARY_JOB_ID` they inherited and ends them too before the
attempt counts as failed, so that the next attempt is alone in the worktree. It does the same when
the job's own process died without a result. It leaves them after a cancel or a timeout, which
the queue does not try again by itself, and it cannot find one that was started without the job's
environment.
The queue runs the job again after the usual backoff, and parks it after its last attempt with that
reason and one **Parked** notice. The earlier attempt's logs stay next to the new ones as
`<file>.<attempt>`, and its worktree and branch are kept as after any failed attempt.

A build, a test run or a model that streams its answer keeps a job busy, however long it takes, so
only `swarm.jobTimeoutMin` ends those. A call that brings nothing at all for the whole time, such as
a model on another machine that thinks for an hour before its first word, looks like a hung one:
raise the setting for such work. The same holds for work the job hands to something that is not one
of its processes, such as a container, a database or another service, and waits for without a word.
Starting a program reads its files, which counts as traffic: a job that hangs in a loop that starts
a program again and again is not taken for hung, and only `swarm.jobTimeoutMin` ends it. A job frozen for memory, one whose setup command still runs
and one that is already stopping are not looked at. Processor time that cannot be read (no `/proc`,
as on macOS) never counts as quiet, so nothing is stopped there. Set `swarm.stallTimeoutMin` to `0`
to switch this off, with `vespiary swarm stall 0` or in Settings. A project overrides it with
`stall.timeoutMin` in its `providerOverrides`, where `0` exempts the project. The command replaces
the project's other overrides, so repeat those:

```sh
vespiary projects set demo providerOverrides '{"stall":{"timeoutMin":120}}'
```

A job that stays leased for two hours without its agent starting, because its preparation does not
end or its previous attempt on the node does not stop, gives its lease back as a failed attempt
(`did not start within 120 min`), unless the setting is `0`.

On a satellite the node decides by its own `swarm.stallTimeoutMin` and reports the failed attempt,
and the primary only answers what the job waits for.

### Commit messages

For uncommitted changes, write a subject of 1–100 characters and an optional body to
`$VESPIARY_COMMIT_MESSAGE` in scratch. Missing or invalid messages fall back to the work title.
A fix or base refresh inherits the previous work's subject. Queue labels such as
`Fix` and `Integrate` stay out of fallback subjects. When the last ten non-merge
commits of the target (or all available in a shorter history) use Conventional Commits, Vespiary
adds `fix:` to plain subjects.
Vespiary appends `Vespiary-Job` and the project's `providerOverrides.commitTrailers`. For example,
to set the overrides on a new project (include any existing overrides you want to keep), run

```sh
vespiary projects set demo providerOverrides '{"commitTrailers":{"Assisted-by":"{provider}/{model}"}}'
```

The model comes from reported usage, then the selected model, then `default`. In a trailer,
`{provider}` and `{model}` are the ids, and `{agent}` is a readable
[line about who assisted](git.md#say-which-agent-assisted).

The executor rejects forged approval, sign-off and attribution trailers in agent input.
An unsafe title falls back to `Job changes`. The final message including trailers is limited
to 65,536 bytes. Invalid trailer expansions or an oversized result stop the commit.

### Final commits

The commits an agent makes are drafts. When a job on a node with the store has ended, the executor
commits what is left and writes every commit the job added again: the same files, message, author
and dates, with the job's profile as committer and its signature. The job's branch then points to
these commits, so the commit ids an agent names in its report are not the final ones. A message
changes only where [commits say which agent assisted](git.md#say-which-agent-assisted).

What the branch started from stays as it is, and so do the commits of a newer target that an agent
merged by itself. The executor tells them apart with the branches it has just fetched from the Git
host. In a `path` project, or while the host does not answer, it only has the names in the
repository, which agents can write. It then trusts them only for commits that somebody else
committed or that are signed. An unsigned commit under the profile's own name counts as the job's
then. If the agent merged it from the target, it exists twice afterwards.

In a `path` project, the executor also notes what the other local branches have before the agent
starts. That stays as it is, so the drafts of a failed job stay unsigned when another job merges its
branch without continuing it. A retry, and a job that continues a failed one, keep the first note.
What somebody commits to those branches after the note stays only if it is on the target. Otherwise
it counts as the job's own once an agent merges it.

Everything else counts as the job's own, also commits that are on no branch of the Git host, such as
the history of another repository or a pull request from a fork that an agent merged. They get new
ids, the profile as committer and Vespiary's signature in place of any other. The executor writes at
most 1,000 commits per job, and none with a message above 512 KiB. Otherwise the job fails, and its
work stays on the node as the agent left it.

A job that continues one that failed also writes that one's drafts again, and everything committed on
top of them. Before the push, the job's `metadata.finalCommits` notes the newest final commit. After
a crash, the executor goes on from there instead of writing other ones.

Without a [git profile](cli.md#git) and with `executor.signing` off there is nothing to add, and the
drafts are the final commits. On a satellite, jobs still sign their own commits, and nothing is
written again.

The [merge queue](merge-queue.md) runs on the leader. Database leases serialize processing
and landing. The executor fleet builds and checks candidates. Only the leader updates a base.

### Clones after a machine stopped

Git does not flush loose objects or refs to the disk by default, so a machine that restarts without
shutting down can leave them empty, and every later fetch fails. Vespiary's own Git, and the Git
of a job that writes, has `core.fsync=all` and `core.fsyncMethod=fsync`, also in a `path` project.
Checks and setup commands don't: they would only slow a project's tests. These are settings of those
commands only: no repository's config changes.

When Git says that the clone of a `git` project is damaged, the node repairs it and goes on. It also
looks for empty or broken files before the first job after its daemon starts that is not a review,
since no job need read what a stopped machine left behind. It moves empty or broken loose objects,
packs and refs to `repos/<project>/removed-damaged-<id>`, downloads the host's objects again, and
gives a job branch its commit back from the branch's log. It never clones anew: the clone holds job
branches, saved commits and checkouts that no host has. An alert says what was moved, and names
branches whose commits only the node had.

Where that does not help, the job goes back into the queue without using an attempt, the node takes
no job of the project for 30 minutes, then tries again, and an alert says what to do. `vespiary
doctor` names empty and broken files of the clones on its machine.

## The orchestrator

The orchestrator agent runs in the tmux session `vespiary-orchestrator` on its own socket
(`tmux -L vespiary`), in `$VESPIARY_HOME/orchestrator`. Its instructions file (`CLAUDE.md` or
`AGENTS.md`) is built from Vespiary's prompt, `orchestrator.promptAppend` and the project list. It
reaches Vespiary only through MCP, with an `orchestrator` token.

It plans and delegates through MCP, answers requests, handles failures, publishes the board
and files [human decisions](decisions.md) with `decision_request`. Its own notes to people are few
and short: [Vespiary limits them](messaging.md#notes-of-the-orchestrator). The leader runs
[review autopilot](review-autopilot.md) independently. It saves the series on the original work
job and queues each new job in the same transaction as the round transition.
A writable follow-up records the source job as its parent and in
`metadata.fixOf`. Its branch starts at the source tip, or at the current base if that tip is
already an ancestor. The recorded commit is the minimum history for a fix. Stale ancestors
are skipped, divergent tips and occupied fix branches fail. A review defaults to read-only
and checks out its parent's recorded commit detached. A missing commit fails the review.
[Review dependency installation](design/project-sources.md#security) requires project opt-in.

A guard watches the pane every 10 seconds. At a ready prompt, new or reopened requests,
finished jobs (including reviews) and its own decided approvals wake the orchestrator on
the next pass. The idle threshold and cooldown govern repeat nudges. After three minutes
of idle waiting on the same work, the guard raises `orchestrator.stale` at most once an hour.
Approvals awaiting a person do not count. The guard and doctor only time approval answers
after a confirmed wake. The status reports `wakeReason` when a wake has to wait.

The guard checks for an empty prompt twice, 500 ms apart. It reads the terminal styling
so Claude Code's dim or grey suggestion counts as empty. Before pressing Enter, it checks
that the input contains exactly the nudge it typed. If the nudge remains, it retries Enter up to
twice. The status shows `nudge pending submit` while the nudge remains. After 60 seconds
the guard rechecks that the input contains only complete automatic nudges, clears it with
Ctrl-U and checks for an empty prompt before resending once. One Ctrl-U deletes one row of a
wrapped text, so it presses it until the box is empty. It leaves human drafts alone.
Capture and send cannot be atomic. A pane that changes after the last capture can still
receive the keys.

If the nudge remains after recovery, the guard raises one `orchestrator.nudge_pending`
alert. Successful recovery stops stale alerts for those waiting items. An ambiguous
delivery keeps the cooldown and approval decisions and does not count toward a restart.

A queued message is different: it is held in the queue under another key before its first
keystroke and is never typed again while it may have been submitted, across restarts and leader
changes. Only Enter is repeated, while the input still holds it (see
[Unsent text and a blocked orchestrator](#unsent-text-and-a-blocked-orchestrator) for the one
exception). It leaves the queue once the transcript shows its turn,
whoever pressed Enter. Otherwise the guard raises `orchestrator.delivery_uncertain` and an admin
[drops it](cli.md#orchestrators).

If the agent stays idle after confirmed nudges, the guard restarts it with
its session continued. An idle orchestrator with nothing to do gets periodic heartbeats. The
timings are under [`orchestrator.guard`](configuration.md#orchestrator). Messages from an owner are
typed in right away, marked `[chat from <name> via <platform>]`.

To watch or answer it yourself, run `vespiary orchestrator attach` (add `--read-only` to only
watch) or `tmux -L vespiary attach -t =vespiary-orchestrator`, and detach with Ctrl-b d. The `=`
matches the session name exactly: without it tmux takes a prefix, and `vespiary-orchestrator` is a
prefix of every other orchestrator's session. Vespiary never answers a dialog in the pane, and
raises an alert when one stays open longer than the approval timeout.

### Sign-in and first-run screens

A CLI with no usable login sits on its sign-in screen (Claude Code's "Select login method:" or its
OAuth page, Codex's "Sign in with ChatGPT"), and one on a fresh home on its first-run screens
(Claude Code's theme picker, security notes, "Is this a project you created or one you trust?"
and, for an API key it has not seen, "Detected a custom API key", Codex's "Do you trust the contents
of this directory?"). No prompt gets past them, and a typed nudge would answer them, so the guard
reports them as states of their own. A screen counts only while the CLI's own input prompt is gone,
so a reply that quotes one is not mistaken for it.

A login that expires mid-session leaves the input prompt in place. The guard then goes by what the
CLI draws around it: Claude Code's "Not logged in · run /login" in the footer, or the CLI's own
notice at the end of the newest turn (Claude Code's "Login expired · Please run /login", Codex's
"Your access token could not be refreshed"). It counts on the second pass in a row, and never from a
reply, tool output or a draft. A draft in that prompt holds the restart and the account change below.

On either screen, the guard acts the same way:

- `needs_login` or `needs_setup`, in the status and the `orchestrator.state` event; the status also
  has `screen`: `login`, `setup` or `null`;
- one `orchestrator.needs_login` or `orchestrator.needs_setup` alert, to every channel, when the
  screen appears (at most once an hour per kind);
- no nudge, heartbeat, restart or stale alert, and nothing typed in, an owner's chat message
  included (it stays a request);
- the session's account is marked signed out until it signs in again, the alert names it and how to
  sign it in, and with `orchestrator.accountFailover` on or no pinned account the orchestrator moves
  to another usable account of the provider. A CLI keeps the login it started with, so one signed
  out beside its input prompt can be refused for a login the account no longer uses: its login file
  is newer than a session that ran for 5 minutes or more, its key or token was replaced since the
  session started, or the session was adopted after a daemon restart. That session is restarted once
  with the current login first, and the account is marked, and the alert raised, only if the fresh
  session is refused too;
- a session on the sign-in screen is restarted, at most once every 5 minutes, once a restart would
  get past it. Without an account, that is when an enabled account of its provider (the pinned one,
  if `orchestrator.account` pins one) is usable and signed in: a CLI-login account counts only once
  its login file (Claude Code's `.credentials.json`, Codex's `auth.json`) is in its account home,
  since `accounts add --cli-login` enables it before anyone signs in. With a CLI-login account, that
  is when its login file was written after the sign-in screen appeared (`vespiary accounts login`
  finished) and the screen still shows on the next pass, so a session someone signs in to through
  `orchestrator attach` is not restarted under them. A sign-in from the dashboard or with
  `vespiary accounts login`, a passed account test and a new credential on the orchestrator's node
  need no second look and no 5 minutes: the session that waits for that account restarts at once,
  or as soon as its prompt holds no unsent text. A login written before a daemon restart needs
  `vespiary orchestrator restart` on a full sign-in screen. A session whose account was disabled or
  deleted counts as one without an account. A session on an API key or token is restarted once that
  credential is replaced. While its own account is on a usage limit or cooling down, the session
  waits. The check reads login files, as the CLIs keep them on Linux; a CLI that keeps its login
  elsewhere (Claude Code on macOS uses the Keychain) needs `vespiary orchestrator restart` once
  signed in.

Before the session starts, Vespiary records the first-run answers for the orchestrator's own
directory in Claude Code's global config (`.claude.json` in `CLAUDE_CONFIG_DIR`, else in `HOME`):
trust for that directory only (`projects["<dir>"].hasTrustDialogAccepted`, the documented key), and
in a config under `$VESPIARY_HOME` also `hasCompletedOnboarding`, which skips the theme picker and
security notes. That is an account home for a CLI login, and `HOME` when it is `$VESPIARY_HOME`, as
the packaged service runs: a session with no account yet, or on an API key or token, reads its
config there. That key is not a documented setting, so a release could ignore it; the guard still
reports `needs_setup` then. The same config directory's `settings.json` gets the documented
[`theme`](https://code.claude.com/docs/en/settings-reference#theme) (`dark`) and
[`tui`](https://code.claude.com/docs/en/settings-reference#tui) (`default`, the classic renderer)
settings, where it does not set them yet: with a theme, the first run has nothing to pick, and with
a saved `tui`, Claude Code neither starts in fullscreen nor offers the switch. The orchestrator's
`--settings` pin `tui` too. A directory counts as under `$VESPIARY_HOME` only when its physical
path is, so a symlink out of it is left alone. Your own `~/.claude.json` only ever gets the trust
entry, and your own settings nothing. Codex gets no such seeding: finish its screens once with
`vespiary orchestrator attach`.

### Unsent text and a blocked orchestrator

Text the guard typed can stay in the input with nothing left that follows it, such as after a lost
Enter or when the box is redrawn at another width. Vespiary notes what it types, so it can later
tell it from a person's draft: the box must hold that text, or its first 24 characters or more, and
nothing else (line breaks and indentation aside). Once such text has sat at an idle prompt for two
minutes, and no attached terminal has typed for five:

- a message of a person that exists nowhere else (a queued one, or an administrator's) is submitted
  with Enter. After two attempts, or when only its start is left, it is deleted, which proves it was
  never submitted, and queued again;
- anything else is deleted, and the guard wakes the orchestrator from the current work.

Any other text is never submitted or deleted. Vespiary's claim on a text ends once it shows in the
transcript, someone edits it, or its box stays empty, so a message the CLI brings back or a nudge
recalled with the arrow keys belongs to the person. After three attempts without a confirmed turn
Vespiary presses nothing more.

An orchestrator that cannot be woken for five minutes raises one `orchestrator.blocked` alert with
the reason and what to do: unsent text, no readable input prompt, a confirmation dialog, a message
not confirmed, or a busy screen that stopped changing while no tokens are spent. Sign-in and setup
screens, select prompts and usage limits keep their own alerts. The alert waits while someone types,
and ends once the orchestrator can be woken again, or stops.

The last resort is a restart that continues the conversation (one that may hold
[outside issue text](security.md#issue-text-from-outside-vespiary) is replaced by a new one). It
happens only when the box holds text Vespiary can prove it typed, three attempts to send or delete it
failed, 15 minutes have passed without tokens being spent, no terminal is attached and
`restartMinIntervalSec` allows it. All it can lose is that text, and a person's message among it is
queued again first. A queued message deleted from the input is the one case in which it is typed a
second time.

### Select prompts

Vespiary never presses a key in the orchestrator's session because of what the pane seems to show.
A select dialog's text can come from a file or command preview, a plan or a question the agent asks,
so a key meant for a harmless startup prompt could approve a permission or answer a question meant
for a human. The seeded config above keeps Claude Code's own startup prompts away instead, and the
guard only recognizes a select prompt that still shows: the theme picker (a first-run screen), the
fullscreen renderer offer, and any other select dialog that is not a permission dialog or a sign-in
or first-run screen. While one shows, nothing is typed and no wake fires. One that stays 2 minutes
raises one `orchestrator.prompt` alert with its title and options and how to answer it (`vespiary
orchestrator attach`), and an `orchestrator.prompt_cleared` alert once it is gone. The theme picker
is a first-run screen, so its `orchestrator.needs_setup` alert names it the same way. The theme
picker and the renderer offer are not recognized while a permission, plan approval or
AskUserQuestion dialog shows, since its preview or question can quote either.

| Alert                         | Level | When                                                             |
| ----------------------------- | ----- | ---------------------------------------------------------------- |
| `orchestrator.needs_login`    | warn  | The orchestrator waits on its CLI's sign-in screen               |
| `orchestrator.needs_setup`    | warn  | The orchestrator waits on its CLI's first-run (theme, trust...)  |
| `orchestrator.prompt`         | warn  | The orchestrator waits 2 min on a select prompt (never answered) |
| `orchestrator.blocked`        | warn  | The orchestrator cannot be woken for 5 min, with why             |
| `orchestrator.prompt_cleared` | info  | That select prompt is gone                                       |

### Headless turns

With `orchestrator.mode: headless` there is no tmux. Each wake runs one non-interactive turn with
the batched events, resuming the same session. While one runs, the status shows when it started
(`turnStartedAt`), and new events and messages wait for it.

There is no terminal to attach to. The console in the dashboard and `vespiary orchestrator pane` show
what the agent says and the names of the tools it calls while the turn runs, masked like a terminal.
Neither is served while the server holds a private chat that the caller may not read
([security.md](security.md#private-chats)). They keep the last 50,000 characters. The text of a turn stays until the next one says something, and
is gone after a daemon restart. To write to the orchestrator, use `vespiary orchestrator nudge` or a
chat.

- A turn that runs for 20 minutes raises one `orchestrator.blocked` alert. It is not stopped. If it is
  stuck, `vespiary orchestrator restart` ends it. After 60 minutes Vespiary stops it.
- The CLI runs in a process group of its own. A restart, a stop, a daemon shutdown and the time limit
  end the CLI and the commands it started: SIGTERM to the group, then SIGKILL after 5 seconds.
- A command that left the group can outlive that and keep the CLI's output open. The turn then ends
  2 seconds after SIGKILL, and an `orchestrator.probe_indeterminate` alert ("old session not
  confirmed dead") names the node to look at.
- When the CLI ends its turn by itself while a command still holds its output, the turn ends after
  2 seconds and the daemon log has a warning. Vespiary does not stop the command, but closes that
  output, so the command usually ends the next time it writes to it. Send the output of a command
  that has to go on, such as a dev server, to a file.
- If you run `vespiary daemon` in a plain terminal and close that terminal, the daemon ends without
  stopping the turn, and the CLI can go on for a while. Press Ctrl-C first, or run the daemon as a
  service.

### Usage limits

A provider account can run out of usage: Claude's weekly and 5-hour limits, Codex's usage limit, an
exhausted quota. The CLI then refuses every prompt until the limit resets, which is not the same as
being idle.

The orchestrator is at its limit when its newest reply in the pane is the provider's limit notice
(`⎿  You've hit your weekly limit · resets Dec 19, 12am (UTC)`), or, headless, when its last turn
failed on one. An old notice above a newer prompt doesn't count, nor one that a resumed conversation
shows in its first 30 seconds, and neither does a message that only quotes the words. Then, once its
prompt is empty:

1. another account of the provider takes over, drawn by [weight](providers.md#account-weights),
   never one of weight 0. That also holds for an orchestrator on the CLI's own login once you add an
   account;
2. if none is free, [another provider](providers.md#failover-to-another-provider) does, if you
   turned that on;
3. if none can, it waits for the reset and tries again once.

While it waits, for the reset or for a draft in its prompt, it is paused, and the guard:

- sends no nudge or heartbeat, doesn't restart it and raises no `orchestrator.stale` alert;
- raises one `orchestrator.usage_limited` alert per pause with the reset time.
  [Notification settings](messaging.md#what-vespiary-sends) control chat delivery.
- once the reset has passed and the notice still shows, sends one nudge, because the CLI only tries
  again on a new prompt (an hour after the notice when it gave no reset time). If that is refused
  too, it waits for the new reset, or another hour. When Claude Code waits on the menu it can open
  on a limit, which no prompt gets past, a restart that continues the conversation takes the nudge's
  place. Any other prompt that holds the retry back raises `orchestrator.prompt`. A headless
  orchestrator keeps the events that arrive until then for the turn after the retry;
- ends the pause when the session is busy two ticks in a row, spends tokens again or sits at an
  empty prompt for two ticks after a retry that was not refused, or when another account takes over,
  and raises `orchestrator.usage_restored` with how long the pause lasted. A move to another
  provider ends it with `orchestrator.moved` instead. A headless turn that fails for another reason
  ends it too.

Another account or provider that takes over at once leaves no pause to tell of, so only the move to
another provider raises an alert.
[`orchestrator.guard.usageLimitAlert`](configuration.md#orchestrator) turns the two alerts of a
pause off; the pause stays. Someone who writes in a chat during a pause gets one reply per pause
saying so and when the limit resets; the message is saved as a request as usual. An orchestrator
that ended because every provider waits counts as paused until the first limit resets.

A job that fails on a usage limit puts its account on a cooldown until the reset, or for an hour
when the notice gives no reset. The job goes back to the queue without using up an attempt; after
20 such requeues they count like any other failure, so a job whose own output mentions a usage
limit cannot loop. An unpinned job, including a review, can switch providers in
`swarm.fallbacks` order. Otherwise the next attempt goes to another account of the provider by
[weight](providers.md#account-weights). While all of them are cooling down, the queue holds that
provider's jobs (and jobs pinned to a cooling account) instead of running them to fail. The queue
page and `vespiary status` say when the first limit resets, the job page and `vespiary queue show`
which account a job waits for and until when. A reset or a new credential ends an account's cooldown.

| Alert                         | Level | When                                                                  |
| ----------------------------- | ----- | --------------------------------------------------------------------- |
| `orchestrator.usage_limited`  | warn  | The orchestrator is paused on a usage limit, once per pause           |
| `orchestrator.usage_restored` | info  | The pause ended, with its length                                      |
| `orchestrator.moved`          | warn  | It runs on another provider, or none can run; info once it is back    |
| `executor.provider_exhausted` | warn  | Every account for a provider's automatic runs waits for a reset, once |
| `executor.provider_available` | info  | An account of that provider is available again                        |

Before a limit is hit, the CLIs report how full the 5-hour and weekly windows are. Jobs and the
orchestrator record them per account ([usage windows](providers.md#usage-windows)); the
orchestrator's status, `GET /api/v1/status` and `get_live_status` carry its account's as
`usageWindows`.

The pause is in the orchestrator's status as `usageLimited`: `{ text, resetsAt, since }`, or `null`.
`resetsAt` is `null` when the notice gave no reset or the provider still refuses after it, and the
first reset when every provider waits. `GET /api/v1/orchestrator/status`, `GET /api/v1/status`
(under `orchestrator`) and `get_live_status` report it, and the dashboard's overview shows a banner
while it lasts.

### Several orchestrators

One orchestrator is one conversation on one provider account, and when nothing can take over at its
usage limit, all planning stops until the reset.
`orchestrator.instances` adds more orchestrators, each with its own provider, model and account, so
they share the work and the limits ([configuration](configuration.md#orchestrator),
[`vespiary orchestrators`](cli.md#orchestrators)). The section's own fields stay the orchestrator
`main`, and `vespiary orchestrator …` and `/orchestrator/*` act on it.

Each orchestrator has its own tmux session (`vespiary-orchestrator-<id>`; `main` keeps
`vespiary-orchestrator`), working folder (`orchestrators/<id>/`; `main` keeps `orchestrator/`),
guard, saved state and token. The token's label and scope are `orchestrator:<id>` (`orchestrator`
for `main`), so audit rows, replies, jobs and approvals name the orchestrator that acted. The
instructions tell each one who it is and who the others are.

They share the queue, the requests and the board, and must not do the same thing twice:

- Each open request and each finished job is handed to one orchestrator, which holds a lease on it
  in the store (`orchestrator.claim:request:<id>`, `orchestrator.claim:job:<id>`). The coordinator
  [renews active claims](design/multi-orchestrator.md#coordination).
  New items go to the orchestrator holding the fewest (`orchestrator.routing:
  least-loaded`) or the next in turn (`round-robin`). A job's result goes back to the orchestrator
  that queued it when it can work.
- Its nudges and waiting work cover only its share. `list_requests` shows it its own requests and
  those nobody holds yet, and `reply` refuses a request another orchestrator holds. An owner's chat
  message is typed into the session of the orchestrator it went to.
- Before planning a piece of work, an orchestrator claims it with the MCP tool `claim_work`
  (a lease named `orchestrator.work:<key>`), and the others leave it alone.
- `set_status` writes the caller's section of the board, and the board shows the sections under
  `## Orchestrator <id>` headings (one section alone is the whole board). The board holds 100,000
  characters, so with N sections each holds an equal share (a little under 100,000 / N); a longer
  one is refused with the limit in the error, and one written while fewer orchestrators shared the
  board is cut to its share. Removing an orchestrator, by any route, drops its section.

A session reads its instructions only when it starts. When orchestrators are added, removed,
enabled or disabled, Vespiary rewrites every orchestrator's instructions and types a one-line notice
into each running tmux session telling it who now runs beside it, so no restart is needed. If a
dialog is open in a session at that moment the notice is skipped, and that session picks up the new
team when it next starts (`vespiary orchestrators restart <id>`). Headless turns read the
instructions afresh each time.

An orchestrator that pauses on a [usage limit](#usage-limits), fails to start or crashes, or is
stopped or disabled, takes no new items, and the next look at each item it holds hands it to one
that can work, with an `orchestrator.handoff` event. The chat auto-reply about a pause is sent only
while every enabled orchestrator is paused. With one orchestrator nothing is leased. The design
notes are in [design/multi-orchestrator.md](design/multi-orchestrator.md).

## Leadership and failover

One node at a time holds the leader lease and runs the orchestrators and messaging. If it dies,
another node takes over and restarts the orchestrators from the board, the queue and recent events.
The claims are in the store under orchestrator ids, so each orchestrator keeps its share.
[How leadership works](cluster.md#how-leadership-works) has the timings, the fencing and the modes.

## Where things live

`VESPIARY_HOME` is `$XDG_DATA_HOME/vespiary` (`~/.local/share/vespiary`) by default, and
`/var/lib/vespiary` in the container.

| Path                         | What                                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `config.yaml`                | Bootstrap config ([configuration.md](configuration.md))                                               |
| `master.key`                 | The key that encrypts secrets. Back it up.                                                            |
| `vespiary.db`                | The SQLite store                                                                                      |
| `node-id`                    | This node's id                                                                                        |
| `run/`                       | The unix socket, the pidfile, and the plain copy while a backup is encrypted                          |
| `backup.key`                 | The key that encrypts backups. Save it somewhere else.                                                |
| `backups/`                   | Encrypted backups made or uploaded, and the copies moves and restores keep                            |
| `repos/<project>/`           | Clones                                                                                                |
| `worktrees/<project>/<job>/` | Job worktrees                                                                                         |
| `jobs/<job>/`                | `prompt.md`, `output.jsonl`, `stderr.log`, `setup.log`, `result.md`, `status.json`, `pid`, `scratch/` |
| `executor/<job>.json`        | The executor's state for each job                                                                     |
| `orchestrator/`              | The orchestrator's working folder and instructions                                                    |
| `orchestrators/<id>/`        | The working folder of each [further orchestrator](#several-orchestrators)                             |
| `files/`                     | Attachments received over chat                                                                        |
| `accounts/<id>/`             | Login state of `--cli-login` accounts                                                                 |
| `sources/`                   | File projects' last pulls, and short-lived pull folders and credential files                          |
| `gate.json`                  | The confirmation gate's settings, read by its hook                                                    |
| `logs/`                      | The confirmation gate's audit log (`gate-audit.jsonl`)                                                |
| `node-token`                 | A satellite's node token, written by `init --join`                                                    |
