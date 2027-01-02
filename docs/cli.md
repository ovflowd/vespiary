# CLI

`vespiary` runs the daemon, sets up a node and controls a running one. Everything the dashboard
does, the CLI does too. `vespiary <command> --help` lists every subcommand and flag.

## Merge queue

Set the cadence and checks on the project. For a time window use `"approvalMode":"standing"`
and `"approvalHours":8`. Use `"per-entry"` for individual approval.

```sh
vespiary merge-queue settings --project demo '{"approvalMode":"automatic","requiredChecks":["build","test"]}'
vespiary merge-queue ls --json
```

Check the branch, rules and waiting work before granting. Supply the branch's `scope` from that
listing. To cover earlier reviews too, pass `--include-waiting` and use its `waitingScope` instead.
Each authorization needs its own fresh owner dashboard session. Read the session from standard
input with `--session -`, or use `@file` or `env:NAME`. Use HTTPS for a remote dashboard and no token.

A session is written `<cookie>~<key>`, both from the developer tools of the signed-in browser: the
value of the `__Host-vsp_session` cookie (`vsp_session` over plain HTTP) and the `vespiary.key` entry
of the dashboard's local storage.

```sh
vespiary merge-queue grant demo --base main --scope "$scope" --url https://dashboard.example --session -
vespiary merge-queue revoke demo --base main
```

To preview a grant's GitHub checks and waiting reviews, pass the project ID from the queue listing to
`vespiary merge-queue ls --grant-project "$project_id" --base main --json --url https://dashboard.example --session -`.
The preview requires an owner passkey session. Use the same session for the preview and the grant.
Previewing leaves the session available to authorize the grant.
With `grant --include-waiting`, pass `--review-keys` with the comma-separated keys from the
preview to select which waiting reviews the grant covers. Use the preview's `waitingScope`.

To accept the listed findings on one reviewed commit, sign in with your passkey after
the request appears. This takes `manage` in the project, as any answer to a review loop does.
Within five minutes, supply the session and the displayed reference.
This files follow-ups and submits the commit for checks. Acceptances recorded by earlier
versions cannot be queued. Request a fresh review for them.

```sh
vespiary approvals approve ABCD --land-as-is --url https://dashboard.example --session -
```

For `--land-as-is`, supply the approval ID or its reference in any case.

To approve several individual landings, use the listed `decisionRef` values.

```sh
vespiary approvals bulk-decide land ABCD EFGH --url https://dashboard.example --session -
```

`merge-queue automatic` controls enrollment only. See [standing approvals](merge-queue.md#standing-approvals)
before choosing an empty check list.

Run `vespiary merge-queue ls` to see which job is landing, how many jobs are ahead of
each waiting entry and why work is blocked. It also shows which entries land together and
how many retries and repairs they used. The first line below each active queue names the job
at the front and explains its wait. When available, `--json` includes `front.id` and `front.text`.
Add `--json` for lock details and retired entries.
To queue work for a different branch after reading the warning, repeat
`vespiary merge-queue add <job> --base <branch> --confirm-base`. A person must approve the landing.
A command that acts on an existing entry uses its active queue when you omit `--base`.
If the job is active on several branches, specify `--base`.
With a project, `retry-failed` and `remove-failed` change every failed entry at once.
See the [merge queue guide](merge-queue.md) for retry and approval commands.

## Local and remote

On the daemon's machine, the CLI talks to it over the unix socket
`$VESPIARY_HOME/run/vespiary.sock`. Anyone who can open the socket is an admin, so there is no
login. To reach a daemon with another home or socket, pass `--home` or `--socket` (or set
`VESPIARY_HOME` or `VESPIARY_SOCKET`).

From any other machine, use a URL and an API token:

```sh
vespiary tokens create --for alice --allow owner --label laptop   # on the server; shown once
# save the token it prints in ~/.config/vespiary-token (mode 0600) on this machine, then:
export VESPIARY_URL=https://vespiary.example.com
export VESPIARY_TOKEN="$(cat ~/.config/vespiary-token)"
vespiary status
```

`--url` and `--token` work on every command that talks to a daemon. `--token` takes a secret like
any other flag ([conventions](#conventions)), while `VESPIARY_TOKEN` holds the token itself. A token
acts as its person. With `--access` it reaches only the [switches](security.md#switches) named, such
as `jobs:read,queue:write`. With `--allow` instead it reads what its person reads and changes what
the list names: `request`, `approve` and `queue`, or `none` to only read. `ask` does nothing with a
token yet, as only the dashboard has [chat](dashboard.md#chat).
`owner`, in either, can do everything but some [sensitive actions](security.md#sensitive-actions), such as making
tokens or adding Git accounts, and [no token changes people or sign-ins](security.md#what-no-token-changes):
`people`, `groups` and `auth` commands that change something are refused. Those need the dashboard, or
the CLI on the server.
Everybody can also make their own on the dashboard, under **Profile → API tokens**.

A token from before Vespiary 0.3.0 that has a role and no person can be
[turned into yours](security.md#converting-an-old-token) on the server, and keeps its value. One that
somebody else made only becomes theirs (`--for <name>`):

```sh
vespiary tokens ls
vespiary tokens convert t_abc123 --allow queue --ttl 30d
```

To change what a token may do without changing its value, name all the switches it is to have.
`vespiary tokens switches` lists them:

```sh
vespiary tokens edit t_abc123 --access jobs:read,queue:read,queue:write
```

## Conventions

- `--json` gives stable JSON on every command that prints something, for scripts and `jq`.
- `-y, --yes` skips the confirmation of destructive commands (`queue clear`, `jobs rm`,
  `accounts rm`...).
  Without a terminal, they refuse to run unless you pass `--yes`.
- Never type a secret on the command line. Every flag that takes one accepts `-` (stdin, or a
  hidden prompt on a terminal), `@/path/to/file`, `env:NAME` or `file:/path`. A literal value
  works, with a warning: it ends up in your shell history and in `ps`.
- Output has colors only on a terminal.
- Durations are `30s`, `10m`, `24h` or `7d`. A time is Unix milliseconds, an ISO date, or a
  duration back from now (`--since 7d`).

## Commands

| Command               | What it does                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- |
| `vespiary init`       | Sets this node up, or adds what is missing ([below](#vespiary-init))               |
| `vespiary daemon`     | Runs the daemon in the foreground, one per home                                    |
| `vespiary status`     | Node, leader, each orchestrator's state, queue counts, today's usage               |
| `vespiary doctor`     | Checks the installation, the daemon and the agents' logins. Exits 1 on any failure |
| `vespiary backup`     | Copies the database through the daemon into one encrypted file                     |
| `vespiary backup-key` | Shows or changes the key that backups are encrypted with                           |
| `vespiary restore`    | Puts a backup in place of the database of a stopped node                           |
| `vespiary store`      | `move` takes the database of a stopped node to SQLite or PostgreSQL, `undo` back   |
| `vespiary setup-code` | Prints a one-time code for registering the first passkey                           |
| `vespiary version`    | Prints the version                                                                 |
| `vespiary events`     | Follows live events, or prints the newest with `--recent`                          |
| `vespiary logs`       | The log, as the Logs page shows it ([below](#logs))                                |
| `vespiary alerts`     | `ls` lists [alerts](dashboard.md#alerts), `dismiss <ids>` closes them for everyone |
| `vespiary usage`      | Tokens and cost, `--by provider\|account\|model\|effort\|job\|day\|node\|role`     |
| `vespiary audit`      | The audit log                                                                      |
| `vespiary executor`   | This node's executor: capacity and running jobs                                    |
| `vespiary metrics`    | Host load, response delay, jobs' use, tokens. `--prometheus` prints scrape text    |

`vespiary usage limits` prints the 5-hour and weekly [usage windows](providers.md#usage-windows) of
each account.

`doctor` also checks Node, git, the config, the store, each enabled orchestrator, chat channels,
accounts, passkey origins, file permissions, disk space and [empty or broken files of the project
clones](architecture.md#clones-after-a-machine-stopped), and says how many jobs this node runs at
once and which setting decides it ([capacity](cluster.md#capacity)). It fails when the orchestrator,
swarm or reviewer agent CLI is missing on a node that fills that role (a satellite never runs the
orchestrator, and a node with capacity 0 runs no jobs), or when the executor leases no jobs, and
prints the reason. A logged-out CLI warns only where it fills one of those roles on this node, and
otherwise reads "not needed on this node". On Linux it runs bubblewrap, Codex's sandbox, as the user
jobs run as (through the agent launcher when there is an agent user), and fails when Codex fills a
role and bubblewrap cannot create a user namespace. With an agent user the executor leases no jobs
where bubblewrap does not work [for the daemon's Git](security.md#git-on-the-work-of-jobs). It warns
when the installed system units still reach a [cloud metadata service](security.md#cloud-metadata),
and fails when they reach no nameserver ([cloud VMs](deployment/bare-metal.md#cloud-vms)). With an
agent user it warns when jobs can [listen on the daemon's port](deployment/bare-metal.md#the-service).
It warns when commits are signed but authored as
the default `vespiary@localhost`, whose signatures no forge verifies, and adds the [git
checks](#git): accounts whose test failed or whose token expires within 14 days, and profiles whose
key the host does not list (a profile whose key nothing can check is `info`, not a warning). It
warns while an installed component has a [security advisory](updates.md#security-advisories) a
newer version fixes. It names the database, its version and the age of the last backup, warning when
there is none or it is older than a week, and the old databases that a move or a restore kept. On
Linux it warns when the daemon holds no SQLite lock on its database, and
fails when a file of it was deleted under the daemon. When the daemon does not answer, doctor checks
a PostgreSQL store directly but never opens a SQLite one, since the daemon may still be running. It
warns when the way to a PostgreSQL on another machine is [open to
others](configuration.md#bootstrap-config).
With an agent user it warns, as the log does at each start, about [programs and settings of the
daemon's user that belong to another user](security.md#agent-user), who can change them, and names
their paths and what to do. It does not walk the home again: it shows what the start found and that
is still there. It also warns while the start is still looking, when it could not, and when the daemon
is older than the CLI and does not say.

`vespiary backup <file>` writes a checked copy of the database as one SQLite file, made through the
daemon's own connection, encrypted with the backup key, atomically and with mode 0600; `--force`
replaces a file that exists. No other program may open a live `vespiary.db`
([bare-metal.md](deployment/bare-metal.md#backups)). The first time, it shows the key on a terminal
and says to save it: without it a backup is lost. `vespiary backup-key show` shows it again, and
`vespiary backup-key change` makes a new one, after which older backups still need the old one. The
text of [private chats](security.md#private-chats) is in the copy encrypted with the master key, so
keep that key apart from the backups.

`vespiary restore <file>`, `vespiary store move <to>` and `vespiary store undo` work on the database
itself: run them on the server, as the user of the daemon, while it is stopped. They take `--home`
and `--config`, and `move` and `restore` ask before they act unless you pass `--yes`. Restore only a
backup that you made: where the database holds nothing yet, `restore` also asks about its settings
that run programs or decide who signs in, and it asks what projects that only the backup has would
run; `--accept-settings` answers both. Onto an empty installation it also lists the backup's
credentials with where each can be sent, and asks whether to keep them (`--keep-credentials`; see
[keeping the credentials](deployment/bare-metal.md#keeping-the-credentials-on-an-empty-installation)).
`--key-file` gives the key of a backup made with another one,
and `--plain` takes an unencrypted backup from before 0.3.0. See
[restoring](deployment/bare-metal.md#restoring) and
[moving](deployment/bare-metal.md#moving-between-sqlite-and-postgresql).

`doctor` checks with what the daemon runs with, not with its own shell's environment, which a
service's (its `PATH`, `VESPIARY_AGENT_USER` in a systemd unit) never reaches. Over the daemon's
unix socket it asks for the daemon's user, `PATH`, agent user, home and cluster settings
(`GET /api/v1/environment`, which answers only over the socket) and uses them for git, tmux,
bubblewrap, the GPU and the file permissions. It uses this shell's environment and `config.yaml`
instead when no daemon answers or when it reaches the daemon with `--url` (it then checks the
local machine). The agent
CLIs are as the daemon itself detects them, as its user and with its accounts
(`GET /api/v1/providers`), whenever a daemon answers. The `environment` check says which environment
it used and why, and each agent check's `data.source` says who detected it (`daemon` or `local`).

Run the CLI as the user the daemon runs as, not as root. As root, a command that would read the data
directory, config or socket of another user stops and prints the command that runs it as that user,
such as `sudo -iu vespiary vespiary doctor --home /var/lib/vespiary`. Only the commands that
[install something](#services-and-completion), `updates` and `signer setup` run as root next to such
a daemon ([security.md](security.md#commands-run-as-root)).

The rest are groups of subcommands:

- `config`, settings ([configuration.md](configuration.md)): `get`, `set`, `unset`, `add`,
  `remove`, `reset`, `edit`, `export`, `import`, `schema`. For restoring older exports with
  legacy project CI values, see [seed configuration](configuration.md#seed).
- `orchestrator`, the default orchestrator `main`: `status`, `doctor`, `start`, `stop`, `restart`, `nudge`,
  `messages`, `drop`, `pane`, `attach`, `use`, `enable`, `disable`, `prompt`
- `orchestrators`, [several of them](#orchestrators): `ls`, `add`, `set`, `rm`, and `status`,
  `start`, `stop`, `restart`, `nudge`, `messages`, `drop`, `pane`, `attach` with an orchestrator id
- `swarm`, the defaults for jobs: `show`, `use`, `max-jobs`, `attempts`, `timeout`,
  [`stall`](architecture.md#jobs-that-hang), `mode`, `review`, `fallbacks set`
- `queue`: `ls`, `add`, `show`, `cancel`, `park`, `again`, `move`, `prio`,
  `node`, `model`, `clear`. Use `vespiary queue again <id>` to run a job again. Use `--start-fresh` or
  **Start fresh** in the dashboard’s **Run again** menu to ignore unfinished edits
  (commits of the same job stay on its branch). Otherwise
  the job tries to [recover them on the previous node](architecture.md#jobs). The daemon reports
  `resumed` for parked jobs and jobs cancelled while waiting, keeping their place. Failed jobs
  and other cancellations with attempts left go to the end of their priority with the same ID
  and attempt count (`retried`). Otherwise you get a `new` job and its ID. `queue show <id>` has one
  `waits for` line for each approval the job
  [still waits for](architecture.md#waiting-for-somebodys-answer), such as
  `runner approval A-12 (pending)`; only an admin can run such a job again, without that answer. Successful jobs
  start from the current tip of the branch they were for. The job page also offers the original
  base commit when recorded. Use Ctrl+K or Cmd+K to find a job in the dashboard.
  The old `resume`, `retry` and `rerun` commands and REST routes retain their original
  behavior for one minor version and are deprecated. `ls --search <text>` keeps the jobs whose title, prompt, id or branch contains the text,
  ignoring case
- `jobs`, in every state: `ls`, `show`, `push`, `logs`, `result`, `diff`, `usage`, `samples`, `tree`
  (related jobs), `stack` (reattach to the original stack), `comments`, `comment`, `rm`, and for the
  review loop `pause-autopilot`, `resume-autopilot`, `cancel-autopilot`, `stop-autopilot`,
  `dismiss-autopilot`. A job whose branch was not pushed shows `succeeded, not pushed` in `ls` and
  `show`. `show` also names the node that has the work, the reason and the next step for that cause:
  a certificate Git does not trust, a login the host refused, a host that did not answer, a branch
  that moved or a push a rule refused. An admin can run `vespiary jobs push <id>` through the
  primary for a successful read-write job on a connected satellite. In a PostgreSQL cluster any
  member can take the request and the member with the clone or satellite tunnel handles it. It
  pushes the saved commit with the current project credentials, even if automatic pushing is off. It
  needs the original repository and does not rerun the job or force a push. For Git projects in a
  cluster or any project with automatic publication, omit `--branch`. The queue rejects custom
  output names that the project's [job branch patterns](git.md#job-branch-names) do not allow. A
  branch that identifies earlier work can still select that work for a fix. `ls` pages with
  `--before <id>` and `--after <id>` and says where the page sits, and searches as `queue ls` does.
  `rm <id>...` deletes succeeded, failed or cancelled jobs (and says how many it skipped), and
  `rm --all [--project <name>] [--state <states>]` every one that matches.
  `dismiss-autopilot <id>...`
  [dismisses waiting review loops](review-autopilot.md#dismiss-a-waiting-loop). Use
  `dismiss-autopilot --all` for every waiting loop and `--yes` to confirm from a script
- `followups`, [defects that reviews left open](review-convergence.md#follow-ups): `ls`, `show`,
  `clean-up`, `job`, `dismiss`, `export`, `metrics`. Use `followups job <id>,<id> --note "Keep both formats"`
  for several findings. Each job gets that note. When they need separate jobs, check each entry
  in `groups` for its finding IDs and either a job ID or an error. For a group with `unknown: true`, check whether
  its findings already have a job before retrying.
- `references`, issues, pull requests and people on your Git hosts: `resolve`, `search`
- `tasks`, [the tasks you wrote down](tasks.md): `planned`, `add`, `set`, `move`, `start`, `show`,
  `candidates`, `link`, `unlink`, `issues`, `add-issue`, `make-issue <id>` (interactive confirmation), and
  [`boards`](tasks.md#boards-of-your-own). `ls` lists
  [the issues jobs work on](issues.md#tasks), with `--state`, `--project` and `--search`
- `requests` to the orchestrator: `ls`, `show`, `reply`, `close`, `close-obsolete`, `reopen`,
  `add --kind question|info|blocker|approval`
- `approvals`: `ls`, `show`, `approve`, `deny`, `cancel`, `dismiss`, `choose` for a
  [human decision](decisions.md), `bulk-approve`, `bulk-decide`, and `standing` for
  [standing review approvals](security.md#standing-review-approvals). For a landing, `show` ends
  with the address of the change on the Git host
- `board`, the orchestrator's status board: `show`, `set`
- `memory` to [search, export, import and manage notes](memories.md#cli-and-rest)
  and approve or reject several suggestions together with `targets`
- `notifications`, your notices and pending actions: lists them, marks them read or dismisses them
  with `--action`, and sets private chat delivery with `--delivery`
- `terms` shows the [service terms](legal.md) that `--accept-terms` acknowledges, for one kind or all
- `integrations`, [everything Vespiary connects to](#integrations) in one place: `ls`, `kinds`,
  `show`, `test`, `accept`, `rm`, and `add`, `login`, `repos` and `pin`, which hand off to the
  group commands below
- `accounts`, provider credentials: `ls` (with each account's 5-hour and weekly usage and its share of
  the next automatic runs), `show`, `add`, `login`, `update` (`--weight` sets that
  [share](providers.md#account-weights)), `enable`, `disable`, `rm`, `test`. `rm` also deletes the
  account's login on every satellite it was signed in on from here. `accounts login <id>`
  signs an account in through the daemon's node: it prints a link and a code to open on any device, reads a pasted code
  (a hidden prompt, or stdin), and works against a remote daemon with `--url`
  ([providers.md](providers.md#signing-in-on-a-headless-server)); `--qr` also draws the link as a
  QR code, `--print` only prints the command to run by hand, `--cancel` stops the account's running
  sign-in, whoever started it. `--node <node>` signs it in on that satellite instead, which gets a
  login of its own ([providers.md](providers.md#signing-in-on-a-satellite)).
  `accounts add ... --login` signs the new account in right away
- `providers`, the agent CLIs on this node (installed, logged in with the default home or an
  account, roles): `ls`, `show`, `models` for configured or locally installed models, and
  `conform <provider[:model]>`, which [runs a provider for real](providers.md#checking-a-provider-for-real)
  to check that it works with Vespiary (`--account`, `--yes`, and `--acp` for the ACP adapter),
  admin only.
  `acp claude [on|off]` reads or switches whether [jobs use the ACP
  adapter](providers.md#jobs-through-the-acp-adapter)
- `projects`, repositories and folders: `ls`, `show`, `add`, `set`, `rm`,
  `members` (who has a role in one), `ci` for [GitHub CI](ci-observe.md), `checks` for
  [how each check does](merge-queue.md), `policy` for the [Git policy](git.md), `import` from a
  [Git account](#importing-from-git-accounts) (with `repos` and `branches`) or a
  [file remote](#projects-from-file-remotes), and for file projects `pull`, `snapshot`, `writes`,
  `write` and `sources` (`ls`, `show`, `add`, `update`, `pin`, `test`, `browse`, `rm`).
  `projects add --path` follows symlinks, refuses folders that overlap Vespiary’s data or config
  folder and warns if someone limited to one project could reach another project’s files.
- `git`, [git accounts, commit profiles and which project uses which](#git): `show` (the
  default), `doctor`, and the groups `accounts` (`ls`, `add`, `set`, `rm`, `test`, `login`),
  `profiles` (`ls`, `add`, `set`, `key`, `rm`, `check`), `map` (`ls`, `set`, `rm`) and `hosts`
  ([managed connections](git-hosts.md))
- `people`, with roles, aliases, descriptions, permissions and chat identities
  ([messaging.md](messaging.md#people-and-identities)): `ls`, `show`, `add`, `set`, `allow`,
  `roles` (the [roles](messaging.md#groups) there are), `groups` (the roles of one person),
  `link` (only for somebody with no passkey), `unlink` (no token may), `link-code`, `names` (looks
  up the names behind chat identities with the connected bots), `rm` (their passkeys, invites, Git
  accounts and API tokens go too), and their
  dashboard passkeys ([dashboard.md](dashboard.md#people-and-passkeys)): `passkeys` lists a person's
  and their open invites, `invite <name>` makes a one-time link that adds a passkey for them
  (`--role` adds them first, `--ttl`, `--label`)
- `groups`, [permission groups](messaging.md#groups): `ls` (the default), `add`, `set`, `rm`.
- `messaging`, chat channels ([messaging.md](messaging.md)): `ls`, `show`, `add`, `rm`, `enable`,
  `disable`, `set`, `use-group`, `status`, `test`, `notify`, `platforms`, `pair`, `qr`, `groups`,
  `members`, `connect`, `disconnect`, `logout`, `brief`, `progress`, `approvals`, `voice`.
  Use `messaging progress attention`, the default, for what asks you to act, jobs that gave up
  and a daily digest of landed work, and
  `config set messaging.notifications.channels.wa.dm.finished 30m` for a half-hourly digest
  on the channel named `wa`. See [notification settings](messaging.md#what-vespiary-sends).
  Use `config set messaging.notifications.reminderMinutes 60` to enable repeat reminders
  for pending decisions. The default is off. Set it to `0` to turn them off again.
  Use `messaging set <id> groupMessages approvals,progress,alerts,brief` with any of those kinds.
  Everyone in the group will see the selected summaries. Use `none` to return to private delivery.
- `nodes`, cluster nodes: `ls`, `show`, `live` (ask a node over its tunnel), `samples`, `add`
  (the command that joins one machine, printed once, which [stops after 24
  hours](cluster.md#satellites); `--ttl` is how long the node works:
  `nodes add [name] [--capabilities agents,files] [--ttl 30d] [--join-url <url>]`; `--script` prints
  a script that [sets up a new cloud machine](deployment/cloud.md) instead, and `--ssh <host>` sets a
  Linux machine up over your own `ssh`, or updates it, also one that cannot open the primary
  ([cluster.md](cluster.md#adding-a-machine-over-ssh))),
  `capabilities` (what a node does: `agents`, `runners`, `files`), `limits` (what a node may take of
  its machine, [capacity.md](capacity.md#set-a-nodes-limits)), `tunnel` (a satellite's tunnel:
  `nodes tunnel` for the local listener or a satellite's own end,
  `nodes tunnel <id>` for one satellite on the primary;
  [cluster.md](cluster.md#tunnel-status)), `primary` (on a satellite, what its primary last sent it,
  [cluster.md](cluster.md#what-a-node-keeps-of-its-primary)), `drain`, `undrain`, `rm` (ends the node's token too), and
  `files` for the folders nodes share: `list`, and per node `roots`, `ls`, `stat`, `fetch`, `put`,
  `policy`, `queue` and `unqueue` (drops waiting for a node that is asleep), and on the node itself
  `held`, `accept` and `reject` (drops and fetches that wait for you)
  ([cluster.md](cluster.md#file-sharing))
- `runners`, [remote runners](runners.md): `ls`, `show`, `add`, `set`, `start`, `stop`, `restart`,
  `drain`, `rm`, `logs`, `doctor`, and for the experimental Codex kind `login` and `pair`
  ([runners.md](runners.md#codex-remote-control-experimental)). GitHub Actions pools:
  `runners add github --node <id> --scope org:<org>|repo:<owner>/<repo> --group <group> --labels
  <a,b> --count <n>` with `--app-id <id> --app-key @key.pem`, `--github-token -` or
  `--account <git account>`, and
  `--persistent`, `--allow-public`, `--allow-internal`, `--job-timeout`, `--memory`,
  `--cpu`, `--disk-floor`, `--work-folder`; `--node` may name a satellite
  ([runners.md](runners.md#on-satellites))
- `models`, local models ([providers.md](providers.md#local-models-ollama-and-mlx)): `search` the
  catalogue (`--runtime`, `--tag`), `ls` what each node has, `pull <model>` and `rm <model>` on a
  node (`--node`, `--runtime mlx`), admin only; `pull` follows the download unless `--no-wait`
- `tokens`, [API tokens](security.md#tokens): `ls` (whose each is and what it may do), `revoke`,
  `allow <id> <address>` for what the [token guard](security.md#the-token-guard) held,
  [`convert`](security.md#converting-an-old-token), `edit <id> --access <switches>` and `switches`
  ([switches](security.md#switches)), and
  `create --for <name> --access <switches>` (or `--allow <permissions>`) with `--label` and
  `--ttl 30d|never` (90 days unless
  given). `--for` can be left out while there is one owner. `--role node` instead makes one for a
  machine, which belongs to nobody
- `auth`, dashboard access: `passkeys` (everyone's, with their person), `rename`, `move` (to another
  person), `revoke`, `invite --person <name>` (as `people invite`), `invites`, `uninvite`,
  `sessions`, `logout`, `logout-all`
- `secrets`, encrypted: `ls`, `add`, `rotate`, `rm`
- `security`, the command gate: `rules`, `log` for recent decisions, and `check` for a dry run
  (`vespiary security check git push --force`)
- `signer`, the optional [commit signer](security.md#commit-signing): `status`, `setup`
- `janitor`, cleanup of disk, old rows and [unused memories](memories.md#cleanup): `report` shows the
  last pass, `run` runs one, as a dry run unless you pass `--apply`, and `--full` for a full pass
  even when the disk is not under pressure; `--node <id or name>` for another node, a satellite through its tunnel
- `updates`, versions of the agent CLIs, system tools and Vespiary per node
  ([updates.md](updates.md)): `ls` (the updates available, and what could not be checked; `--all`
  for every version), `releases`, `check`, `apply` (`apply system` for the system packages, once
  approved), `cancel`, and `cluster` for a [cluster update](updates.md#cluster-update)
- `mcp`: `tools [--role <role>]` lists the MCP tools a token role can call (`--json` with their
  input schemas), `serve --stdio [--role <role>]` is a local MCP server for clients that start one
  (an `operator` unless asked otherwise), and `clients` (`ls`, `rm`) the MCP clients that signed in
  with OAuth ([mcp.md](mcp.md))
- `mcp-servers`, [MCP servers and skill hubs for jobs](mcp-servers.md): `ls`, `apply`, `import`,
  `export`
- `install`: `agents`, `runtime`, `tools`, `service`, `gpu`, `postgres`, `completion`
  ([below](#services-and-completion)),
  `runners` as root ([runners.md](runners.md#set-up); `--kind github --max-slots <n>` for GitHub
  Actions slots, `--kind codex` for Codex remote control), and `system-updates` as root, the helper
  that lets the daemon upgrade its system packages with apt, each run approved
  ([updates.md](updates.md#system-packages); `--remove` takes it out)

`gate`, `exec-wrapper`, `sign`, `git-sign` and `signer serve` are internal: the gate hook, the job
launcher, the commit signer and the signing program of [git profiles](#git). Agents and their git
run `gate`, `sign` and `git-sign` all the time, so these three load only what they need, not the
whole CLI.

## Capacity

`vespiary capacity` shows the connected node's memory pool, job estimates and the next
admission constraint. Use `--json` for the full reading or `--reset` to clear learned peaks
as an admin. See [Job capacity](capacity.md).

## The dashboard, in commands

Open **CLI commands** with the terminal button in a dashboard header to copy a command.
Most pages match the group of the same name.

- Setup wizard: `init`, then `setup-code`. Its provider step is `orchestrator use` and
  `swarm use|max-jobs`.
- Overview: `status`, `nodes ls` and `events`.
- Logs: `logs`, with `--follow` to keep printing.
- Alerts: `alerts ls`, with `--history` for past ones and why each is over, and `alerts dismiss <ids>`,
  which also closes the earlier repeats of each.
- Nodes: `nodes` (Add node is `nodes add`), `janitor --node <id>` for a node's Housekeeping,
  `updates ls --node <id>` for its Update and `updates ls --all --node <id>` for its Info, and
  `nodes files ... <node>` for its Files (`nodes files queue|unqueue` for drops waiting for it,
  and `nodes files held|accept|reject` on the node itself for what waits for you there), and
  `nodes tunnel <id>` for a satellite's Tunnel, `nodes primary` for a satellite's Primary page, and
  `nodes limits <id>` for a node's settings.
- Updates: `updates ls|releases|check|apply|cancel`; its **Security only** is `updates ls --security`, which
  keeps only components with advisories in `--json` too and cannot be combined with `--all`.
- Job: `jobs logs <id> -f` (`--pretty` for the transcript, `--stderr` for the Stderr tab,
  `--setup` for Setup) and
  `jobs result|usage|samples <id>`. Use `jobs logs <id> --pretty -f` to follow Claude Code or Codex
  messages, commands and exit statuses. The transcript masks common credentials. Raw output may
  contain secrets.
  `jobs diff <id>` lists the commits and files a job changed, and `jobs diff <id> <path>` prints one
  file's diff. Run it against the node that ran the job: others may not have the commits.
  If the agent itself merged or rebased onto a newer target, the changes that came with it are
  listed as well.
- Orchestrators: `orchestrators ...` (or `orchestrator ...` for `main`), and `board show|set` for
  the board.
- Use `integrations ls|test|rm` for connections on Integrations → Installed. The other tabs
  use `accounts`, `git`, `models`, `projects sources`, `runners` and `messaging`.
- People: `people`, with `people invite` and `people passkeys`, and `auth rename|move|revoke` for
  a passkey. **Manage groups** is `groups`. A project's **Members** is `projects members` and `people groups`.
- Settings: `config set|edit|reset`, or the group commands above.
- System: `auth sessions|logout|logout-all`, `tokens`, `security log`, `audit`, and
  `backup`, `backup-key` and `restore`.

The CLI authenticates through the socket or a token. Register passkeys and use
[built-in chat](dashboard.md#chat) in the browser.

Use `queue ls --limit 50` to read the queue in run order. Pass `next` from the JSON response to
`--after` to continue with the same filters.

Use `jobs logs <id> --paged --json` for a block of text and a byte cursor. Pass `next` to
`--before` until it reaches zero. For `events --recent`, `requests ls`, `approvals ls` and
`projects writes`, pass the last id to `--before`. For approvals ordered by deadline, start
with `--from-expiry 0` and continue with both the last expiry in milliseconds and the last id.
For `projects repos`, pass the last repository path to `--after` and the returned `generation` to
`--generation` with the same search and limit. If `restarted` is true, replace the earlier pages.

## Audit log

`vespiary audit --search deploy --since 2026-12-01 --until 2026-12-07` matches actor, action,
target or token id across both UTC dates and the days between them. Use `--actor` and `--action` for
exact matches. Pass the last entry's ID to `--before` to read older entries.
Use `--follow <id>` to stream matching entries after that ID, oldest first, or
`--follow 0` to start at the oldest retained entry. Stop with Ctrl-C or set `--limit`.
With `--json`, each streamed line includes the ID to resume from.

## Logs

`vespiary logs` prints the newest 50 entries of the log, oldest first: each event's time, level,
category, type, what it is about and what it says, and for an owner the audit log too. Filter with
`--category alerts,jobs`, `--level warning` (this level and above; `info` by default, so `debug`
entries such as job progress are left out), `--search <text>`, `--project`, `--node`,
`--subject job:<id>`, `--since 24h` and `--until`. `--limit` takes up to 200, and the last line
names the `--before` cursor of the page before. `--follow` keeps printing new events until Ctrl-C;
it takes no `--until` or `--before`, and audit entries are only in the first page. `--json` prints
the page as JSON, or with `--follow` one entry per line, each shaped as `GET /logs` lists it.

```sh
vespiary logs --category alerts --since 7d
vespiary logs --level error --follow
```

## Job models and fallback order

```sh
vespiary config set providers.codex.preferredModels '["gpt-5.5","gpt-5.4"]'
vespiary swarm use codex:gpt-5.5 --effort medium
vespiary queue add -p web --provider claude:opus --effort high "Check checkout"
vespiary queue model j_123 codex:gpt-5.5 --effort low
vespiary orchestrator use claude:opus --effort high
vespiary orchestrator restart
vespiary orchestrators set night codex:gpt-5.5 --effort medium
vespiary usage --by effort
vespiary usage --by fix   # first passes by project and model, including fallback costs
vespiary queue model j_123 ollama:qwen3:8b
vespiary swarm fallbacks set codex:gpt-5.5 grok ollama:qwen3:8b
vespiary swarm show
```

Use `queue add --provider provider:model` for a new job or **Model** on a queued row.
Model and effort resolve independently. An explicit job value wins, followed by project
`providerOverrides` (for example `{"codex":{"model":"gpt-5.5","effort":"high"}}`),
then the selected node's preference and the swarm and
[provider defaults](providers.md#a-providers-own-default). Within those the first preferred model
precedes `swarm.model`, and `swarm.effort` precedes the provider's `defaultEffort`. For an unpinned
job the node preference
is selected at lease time from the queued snapshot. Check `jobs show <id>` for the
result. Edit preferences in Settings → Agents or on an agent's
Integrations card. A star marks preferred suggestions.

A confirmed model rejection tries the remaining preferred models before the fallback
list, within the job's attempt limit. A rerun keeps the original model, including a CLI default.

Settings → Swarm lists fallback targets in order. The executing node reports unavailable
CLIs, runtimes and accounts. The primary applies its order and skips providers until their
usage limits reset. When a provider is signed out or its
accounts are cooling down or out of usage, the queue tries the first eligible alternative.
A bare provider uses its defaults. The job records the switch and reason in
`metadata.fallback`, and the audit log records each move. Pinned jobs keep their account. A
provider that a person named for a job, when queuing it or changing its model, is not replaced
while it is signed out, disabled or not installed: the job waits for them. Run
`vespiary swarm fallbacks set` without targets to turn fallback off.

A review whose provider Vespiary picked also moves without a listed target, once no node can run
its provider. It takes another reviewer the loop would choose, so it stays independent where the
loop requires that, and the set review provider comes first. A node that is offline, draining or
at a usage limit counts for such a review only in its first 5 minutes in the queue.

## Examples

```sh
vespiary queue add -p web --priority 10 @task.md
vespiary queue add -p web --after-landed j_example "Document the new field"
vespiary queue add -p web --cpu-cores 2.5 --cpu-affinity 0-3 "Check the build"
vespiary queue add -p ml --gpu "Benchmark the model in a CUDA container"
vespiary queue move j_01... top
vespiary queue node j_01... any             # let any node take a waiting job

vespiary config set swarm.maxConcurrentJobs 6
vespiary config get messaging.approvals --json
vespiary config edit orchestrator           # YAML in $EDITOR, applied with version checks
```

## Integrations

Review [service terms](legal.md) before adding a connection. Interactive commands ask for
confirmation. For unattended setup and first installs, supply `--accept-terms` explicitly after
review. Use `vespiary integrations accept <id>` to renew a receipt. For a runner pool use `runner:<pool name>` as its id.

`vespiary integrations` lists every connection to something outside: provider accounts and the
local model runtimes in use (`agent`), git accounts (`git`), SFTP, SCP and Samba remotes
(`file`), GitHub Actions runner pools (`ci`) and chat channels (`chat`). It adds no second way to
manage them: the records stay with their own groups, and an integration's id is
`<group>:<id in its group>` (`agent:ac_…`, `git:ga_…`, `file:fr_…`, `ci:rn_…`, `chat:telegram`).
Every command takes the group and a name instead of the id, as in `git:work`, or the kind and the
name where names repeat across kinds, as provider account labels do: `agent:codex/default`. A name
that fits several integrations is refused with the ids it could mean, never guessed.

```sh
vespiary integrations ls                     # every integration, its status and what uses it
vespiary integrations ls --group git
vespiary integrations kinds                  # every kind, and the command that adds one
vespiary integrations add github work --secret - --default # default for github.com
vespiary integrations add claude --cli-login --login # accounts add claude --cli-login --login
vespiary integrations add sftp web --host files.example --user deploy --key @~/.ssh/deploy
vespiary integrations add telegram --bot-token env:TELEGRAM_BOT_TOKEN
vespiary integrations add ollama qwen3-coder:30b     # config set providers.ollama.model ...
vespiary integrations test git:work
vespiary integrations login agent:codex/default     # accounts login
vespiary integrations login git:app --scope "repo read:org"  # a git account's device sign-in
vespiary integrations login git:app --qr             # the link as a QR code too, for a phone
vespiary integrations repos git:work --search site   # projects repos
vespiary integrations repos file:web public          # projects sources browse
vespiary integrations pin file:web           # projects sources pin
vespiary integrations rm git:work --force
```

`add <kind>` runs the group's own command (`accounts add`, `git accounts add`, `projects sources
add`, `runners add github`, `messaging add`, or `config set` for a local runtime's model) with the
arguments given, adding the kind's host, type or remote kind when they are left out. `login`,
`repos` and `pin` hand off the same way, over the same connection to the daemon, so `--token -` is
read once. A git account's `login` keeps the client secret it has unless `--client-secret` gives
another, and `--scope` asks for other scopes than the default. `--qr` draws the sign-in's link as a
QR code too, as `accounts login --qr` and `git accounts login --qr` do. `test` runs the group's own
test (the provider's account check, the git host, a listing of the remote's root, the runner pool's
GitHub credential and permissions, or a test message to the channel's group, which only the cluster
leader can send) and keeps the outcome, which `ls` shows as the status: `ok`, `failing`, `untested`
or `disabled`. A kept test stops counting once what it checked changes, however that happened: a new
key or token, a re-pinned host key, a local runtime's new model, or a channel made again under the
same id. A file remote whose server showed another host key since its pin and its last test is
`failing`. A step left to do is no failure: a WhatsApp channel with no phone linked yet is
`needs_pairing`, and an SFTP or SCP remote whose host key is not pinned yet, a connected channel
with no group yet or a runner pool whose slots are not installed on its node is `needs_setup`.

`rm` is refused while something uses the integration, and names what. `--force` first detaches
what can be detached: projects mapped to a git account fall back to their host's default account,
profiles lose their account, and orchestrators pinned to a provider account pick one by weight
again. Projects importing from a file remote and runner pools registering with a git account are
never detached: remove or move them first. Local model runtimes ship with Vespiary and are turned
off with `config set providers.<id>.enabled false` instead. Runner pools are listed to admins only,
as `runners ls` is.

## Importing from Git accounts

With a [Git account](#git) connected, pick a repository instead of typing its URL, as hosted
platforms do:

```sh
vespiary projects repos                       # the accounts, and whether each lists repositories
vespiary projects repos work --search site    # what the account's credential reaches
vespiary projects branches work octo/site
vespiary projects import git:work octo/site --branch main --push --profile bot
```

An owner can allow [custom job branches](git.md#job-branch-names) on one project.
The command keeps other overrides. A job can then request e.g. `--branch feat/ui-tabs`.

```sh
vespiary projects set web jobBranchPatterns 'feat/ui-*,fix/api-*'
vespiary projects set web jobBranchPatterns null  # disable custom pushes
```

For trusted Git or Git-backed path projects, `vespiary projects set web reviewInstall true`
enables [npm setup for read-only reviews](design/project-sources.md#security).
Use `false` to restore the default. An explicit setup command takes precedence.
Use a project setup command to install with pnpm, Yarn or Bun.

The project clones with the account (its HTTPS URL for a token, GitHub App or OAuth account, its SSH
URL for a key) and is mapped to it with the selected profile. Token and OAuth
accounts list what the credential reaches on GitHub, GitLab (projects with Developer access) and
Gitea or Forgejo; a GitHub App lists every installation's repositories, with a read-only token
minted for the listing and revoked right after. The list is cached ten minutes per account
(`--refresh` asks again), and the search filters it. SSH keys and generic hosts have no listing:
give the repository's URL, and `branches` asks `git ls-remote` with the account's credential.

## Projects from file remotes

A project can come from a folder on an SFTP server, an SCP server (for servers without the SFTP
subsystem) or a Samba share. Add the server once, pin its SSH host key, then import folders from it:

```sh
vespiary projects sources add web --kind sftp --host files.example --user deploy \
  --root /srv/www --key @~/.ssh/deploy_ed25519
vespiary projects sources pin web          # lists the keys, asks before pinning the ed25519 one
vespiary projects sources pin web --fingerprint SHA256:...   # pins the key you compared
vespiary projects sources browse web public
vespiary projects import web public --name site --exclude 'cache,*.log'

vespiary projects sources add nas --kind smb --host nas.lan --share docs --user me --password -
vespiary projects import nas reports
```

Keys and passwords are read from stdin (`-`), a file (`@path`) or the environment (`env:NAME`).
`--protection sign` lowers a Samba remote from encryption to signing, for servers that cannot
encrypt ([security](security.md#file-remotes)). A remote's `--label` values are the labels its
projects start with when imported, from the CLI or the dashboard; `import --label` replaces them.

Before a job, the executor pulls the folder into a local git repository, one commit per snapshot on
`vespiary/source`, and the job works on a worktree of it as on any git project; jobs always start
from the snapshot, so a file project has no default branch. A snapshot younger than the project's
`sync.maxAgeMin` (default 5 minutes) is reused; `vespiary projects pull site` pulls now and
`vespiary projects snapshot site` shows the last pull and what it left out. Symbolic links, unsafe
names and excluded paths are not kept (sftp never copies a link, so it is not even listed), and a
pull over `sync.maxBytes` (1 GiB) or `sync.maxFiles` (100,000) is refused. The copy is stopped as
soon as what it downloaded, excluded paths included, passes those limits (plus a KiB a file for tar
headers), and is bounded by `sync.timeoutSec` (600 seconds), which also bounds a write back. Change them with `projects set`, which keeps the other sync options:

```sh
vespiary projects set site maxAge 30               # sync.maxAgeMin
vespiary projects set site exclude 'cache,*.log'   # sync.exclude
vespiary projects set site sync.maxBytes 5368709120
vespiary projects set site sync.timeoutSec null    # back to the default
```

When a job finishes with changes, Vespiary files a `source.write` approval listing them, one per
line as `delete:`, `add:` or `change:` and the path, every delete first; a delete that does not fit
in the approval is held back and never written. It lists up to 20 added or changed files, and the
Projects page's Write-backs tab and `vespiary projects writes --json` list them all. A chat
announcement shows only the start of that list, and can approve the write back all the same.
Excluded paths are never written back either, since their remote copy was never compared, nor are
paths at or under a link, an unreadable file or another entry the snapshot left out. Once it is
approved, the node that ran the job reads the remote again and writes the files back, unless the
remote changed under them since the snapshot: a file the job touched that changed, a link or folder
where the job adds a file, a link on the way to any path it touches on Samba (which follows links
itself), or a new name that differs only by case from one there. Then nothing is written, the write
ends as a `conflict`, the job's branch keeps the work, and an alert says so. A project's writes are
applied one at a time, across a cluster's members too. A file the job changed is written over in
place, so it keeps its owner, group, mode and ACLs, and the execute bit follows the job's (not on
Samba); a new file gets 0644, or 0755 when executable, less the server's umask. A failed upload
stops the write before any delete, but the files written before it stay, and the write ends as
`failed`, with an alert. A write whose remote or project folder was changed after the approval was
filed fails without writing, and removing a project denies its pending writes and withdraws their
approvals. `vespiary projects writes` and the Projects page's Write-backs tab show each write and
its outcome; approve or deny with `vespiary approvals`. `vespiary projects write <id>` lists a
write's files with their lines added and removed, and `vespiary projects write <id> <path>` prints
one file's diff.

## Orchestrators

`orchestrator nudge` and `orchestrators nudge` take an owner or somebody with `operate` in every
project. Only an owner sends a message with them: it is typed into the session as an administrator's,
including another orchestrator's, so over `--url` it needs a token that can do everything an owner
can. Orchestrator tokens rely on automatic wakes and cannot use this control.

A nudge sent while the orchestrator is working is queued and typed once it is free. A dialog,
a sign-in screen or a draft in its terminal needs you, so the nudge is refused there. Text Vespiary
typed itself is [sent or deleted on its own](architecture.md#unsent-text-and-a-blocked-orchestrator)
after a few minutes.

A queued message is typed again only after it was found unsubmitted in the input and deleted there.
`vespiary orchestrator messages` lists IDs, kinds,
lengths and states. An `unconfirmed` one was typed but not seen submitted, also across restarts:
check `vespiary orchestrator pane`, press Enter there if it still waits in the input, or discard
it with `vespiary orchestrator drop <message-id>` and send it again. A drop cannot recall a
submitted turn. For another instance use `vespiary orchestrators messages <id>` and
`vespiary orchestrators drop <id> <message-id>`.

A request you post with an admin token or the CLI, as with `vespiary requests post`, waits on the
orchestrator, whatever words it uses. It waits on a person only when it is an approval
(`--kind approval`).

`main` is the orchestrator the `orchestrator` section configures; `vespiary orchestrator …` acts on
it. Add more, each with its own provider, model and account, to share the work and the usage limits
([how they share it](architecture.md#several-orchestrators)):

```sh
vespiary orchestrators add work claude --account acc_01...   # a second Claude account
vespiary orchestrators add night codex:gpt-5 --mode headless
vespiary orchestrators ls                    # state, claims, usage limit, tokens today
vespiary orchestrators set work --enabled off
vespiary orchestrators set work --fallbacks grok,codex   # where it goes during an outage
vespiary orchestrators restart work
vespiary orchestrators attach work           # its tmux session; Ctrl-b d detaches
vespiary orchestrators rm night              # ends its session and revokes its token
```

A headless orchestrator has no session to attach to. `vespiary orchestrators pane night` prints what its
turn says so far ([headless turns](architecture.md#headless-turns)).

`main` cannot be removed, only disabled.

## Git

Git accounts say how Vespiary reaches a host, profiles say who commits and how commits are signed,
and each project picks one of each (or takes its host's defaults). They live on the primary, so
satellites use them too. [security.md](security.md#git-accounts-and-signing) explains what each
method exposes, and [design/git-profiles.md](design/git-profiles.md) the design.

Use `vespiary git hosts disable-ci-write <id>` to turn off cancellation of queued and running workflows
for a managed GitHub connection.
Use `vespiary git hosts enable-ci-write <id>` on the server to allow cancellation of queued and running workflows
with an existing [managed GitHub App](git-hosts.md#inspect-and-renew-a-connection).

For jobs that replay or merge branches, see [Full Git clones](configuration.md#full-git-clones)
for the `projects set` command.

Choose one sign-in method per account. `--default` makes the account available to every project
on that host without a mapping. For per-project access, omit `--default` and run
`vespiary git map set <project> --account <name>` as in the deploy key example.

```sh
# A GitHub App (recommended): each job gets a one-hour token for its repository only
vespiary git accounts add app --host github.com --method github-app --app-id 123456 --secret @app.pem --default

# A fine-grained token, or the token this machine's gh or glab is logged in with
vespiary git accounts add work --host github.com --secret - --default # prompts
vespiary git accounts add work --host github.com --from-gh --default
vespiary git accounts add lab --host gitlab.example.com --type gitlab --from-glab --default

# A deploy key generated here: register the printed public key on the repository
vespiary git accounts add deploy --host git.example.com --type generic --method ssh --generate
vespiary git map set web --account deploy

# gh (GitHub) or glab (GitLab 17.9 or later) signs in on the daemon's node: enter the code
# shown in a browser; --qr draws the link as a QR code too, and --type alone picks github.com or
# gitlab.com
vespiary git accounts add mine --type github --cli-login --default
vespiary git accounts add lab --type gitlab --cli-login --default
# A self-managed GitLab without glab's own OAuth application: the client id of one of its own
vespiary git accounts add lab --host gitlab.example.com --type gitlab --cli-login --client-id "$CLIENT_ID" --default

# The OAuth device flow, with the client id of an App you registered; signed in again
# without --client-secret, the account keeps the client secret it has; --qr draws the link as a
# QR code too
vespiary git accounts login me --host github.com --client-id Iv1.0123456789abcdef --default

vespiary git accounts test work     # who it is, scopes, expiry, push access per repository

# A profile with an SSH signing key Vespiary generates and keeps; register the printed key
vespiary git profiles add bot --user-name "Release Bot" --email bot@example.com --signing ssh --default
vespiary git profiles check bot     # is the key listed on the account?

# A profile with no account that is its user (none, or a GitHub App) is checked on GitHub
vespiary git profiles set default --github-user octocat

vespiary git map set web --account app --profile bot
vespiary git map ls
```

`--cli-login` needs gh or glab on the node that holds the store (`vespiary install tools gh,glab`).
The daemon runs `gh auth login --web` or `glab auth login --device` there with a home of its own,
`$VESPIARY_HOME/git/cli-logins/<name>/` (0700), so the daemon user's own gh and glab logins and
the desktop keyring are never read or changed.

If your CLI login depends on a desktop session, ending that session or locking its keyring
stops refreshes. For unattended jobs use a GitHub App or a stored access token instead.

The member that completed sign-in owns the login. It reads the token from gh or glab on every
use, at startup and every 30 minutes. Other members, including a satellite's primary, can use
the encrypted copy until one minute before expiry. On a temporary CLI or network failure,
host outage or rate limit, the owner can also use this copy. It retries after 30 seconds,
doubling the delay up to five minutes. A missing or refused login needs a new sign-in.
Jobs waiting for credentials keep their attempts. If the agent has finished, only publication
waits. If the owner misses a refresh, `vespiary doctor` and
`git accounts test` report the problem. After expiry, the error names the owner and its last
successful refresh. Restart that member or sign the same label in again on another member to
move ownership. Removing the account deletes its local login.

A `cli` account cannot take a token with `git accounts set --secret`: sign it in
again instead, and `--cli-login` refuses `--secret`, `--from-gh`, `--from-glab`, `--method` and the
other secret flags. glab signs in to a self-managed GitLab only with glab's own OAuth application
registered there or the client id of one the instance has (`--client-id`), and with `--api-url`
it is told the API's host. Only the daemon uses these sign-ins.

`git profiles check` reads the signing keys the host lists publicly for the user who signs. When the
profile's account (its own, or its first host's default) is on GitHub, or it has none, that is the
profile's GitHub user (`--github-user`, cleared with `--no-github-user`), else the user its
github.com noreply email names, else the account's user (a token's owner, an SSH account's
username); without an account, github.com is asked. A profile whose account is on GitLab or Gitea is
checked as the account's user, and the check says it left the GitHub user aside. A noreply email
`<id>+<login>@users.noreply.github.com` is looked up by its id, which GitHub attributes commits by,
so a rename does not break it; the check says when the login in the email is no longer that user's.
It answers `verified` (the email must still be a verified email of that user, which only a noreply
address shows), `key not on that account` (exit 1), or `can't check`. A profile that names no user
to check gets `info`: the check is optional, commits are signed either way, and the message says
what would enable it. A host that shows keys only to signed-in users gets `info` too.

The lookup sends no token, so on github.com it shares the 60 requests an hour GitHub allows each
address with [update checks](updates.md). A listing that has the key, and the user a noreply id
names, are reused for 10 minutes (a listing without the key is read again, so a key just added shows
at once), and a host whose limit ran out is not asked again until it resets; the check says when, as
a warning, as it does for a host that does not answer.

`git accounts test` and `git profiles check` exit 1 when the check fails and list the permissions
missing for that host and method. `git doctor` shows the stored results without asking the hosts.
Jobs receive no gh or glab credentials, even with `--tools` on the mapping. The daemon
uses the configured account for Git transport and pull request delivery.

### A token for one project

A project can have a token of its own in place of a shared account, entered in the project's
**Edit** form under **Projects**, or here:

```sh
vespiary git map token web                      # prompts: the project clones and pushes with it
vespiary git map token web --github-projects    # a second one, for its GitHub Projects only
vespiary git map projects-account web work      # or have those read with a shared account
vespiary git map projects-account web           # back to the project's account
vespiary git map token web --test               # ask the host about the stored token again
vespiary git map token web --remove             # remove it: the project uses the default again
```

The token is stored like any account's, is tested at once and belongs to that project: it is not
listed with the other accounts, is nobody's default, cannot be chosen for another project, a profile
or a runner pool, and is removed with the project. It is for the host of the project's repository.
On a server of your own, add a Git account on that host first, so that Vespiary knows what runs
there. A token for GitHub Projects is for that repository's GitHub server, else for github.com, and
the project does not clone or push with it. Storing a token and choosing the GitHub Projects account
need an owner's passkey or the CLI on the server; no API token can do either.

Without a choice, GitHub Projects are read with the project's account. Nothing reads them yet:
Vespiary stores the choice and says what the account's last test shows it lacks. A classic token or
a sign-in needs the `read:project` scope. A fine-grained token needs the organization permission
**Projects**, and cannot read the projects of a user account.

The project's **Edit** form shows each stored token's last test and expiry, and tests or removes it.
`vespiary git doctor` reports them with the other accounts, named with their project.

In a cluster, update every server before you store one.

## `vespiary init`

`init` sets up a node. It writes `config.yaml` and the master key, migrates the store, and seeds
settings, projects, people, accounts and chat channels from its flags. It can also install agent
CLIs and a systemd unit. It ends by printing the dashboard URL, plus a setup code when a daemon is
running or `--service` just started one. Otherwise, run `vespiary setup-code` once the daemon is up.

Run it again to add what is missing. It never deletes anything. Settings, projects, people,
accounts and channels that already exist stay as they are unless you pass `--force`.

On a terminal, `init` asks only what its flags and the init file leave open. An explicit answer
counts, even a negative one: `--service none`, `--install-agents none` (or `installAgents: []` in
the init file) and `--public-url ''` skip their questions. For unattended setup, review the
[terms for the selected integrations](legal.md) before passing `--accept-terms`.

```sh
vespiary init --non-interactive --accept-terms \
  --orchestrator claude --swarm codex --max-jobs 4 \
  --project web=https://github.com/me/web.git@main \
  --owner alice --account claude:oauth=env:CLAUDE_CODE_OAUTH_TOKEN --account codex=env:OPENAI_API_KEY \
  --telegram-token env:TELEGRAM_BOT_TOKEN --group telegram=-1001234567890 \
  --install-agents claude,codex --service systemd-user
```

- `--store sqlite|postgres|<url>` chooses the database of a new installation. `postgres` is this
  machine's, over its socket ([Database](deployment/bare-metal.md#database)). Without the flag a
  terminal is asked, and unattended runs use SQLite.
- `--account <provider[:kind]=source>` takes the kind `key` (the default), `oauth` or `login`. A
  `login` account uses the CLI's own login on this machine and has no source.
- `--join <url> --token <t>` sets the node up as a satellite of a primary
  ([cluster.md](cluster.md)).
- `--config <file>` reads an init file: a [bootstrap config](configuration.md#bootstrap-config),
  [seed](configuration.md#seed) included, plus an optional `init:` mapping. `init` uses the
  mapping once and does not write it to `config.yaml`:

```yaml
init:
  nonInteractive: true
  installAgents: [claude, codex]
  service: systemd-user # systemd-user, systemd-system or none
  owner: { name: alice, identities: { telegram: ["123456789"] } }
```

After reviewing the terms for the integrations in `init.yaml`, run the unattended setup.

```sh
vespiary init --config init.yaml --accept-terms
```

## Services and completion

`vespiary install service` writes the systemd units for the daemon, `vespiary.service` and
`vespiary.socket`, which keeps the API port bound while the daemon restarts, then enables and starts
them. `--print` shows the service unit without installing anything, `--print socket` the socket
unit. Run it again after changing `listen.host` or `listen.port`, so the socket follows. When
neither `--home` nor the environment selects a target, the installer reads the data directory from
the existing Vespiary unit in that scope. It also keeps the config file that unit names, unless you
pass another `--config` or `--home`.

- As a normal user, it writes a user unit. Run `loginctl enable-linger` so the daemon keeps running
  after you log out.
- As root, or with `--systemd-system`, it writes a system unit, and `--user <name>` picks the
  account it runs as. As root, it also writes the agent launcher. Without `--user`, root's install
  keeps the account of the installed unit, else takes the owner of the data directory. It never
  picks root: a daemon that should run as root needs `--user root`. `init` installs no service as
  root. [deployment/bare-metal.md](deployment/bare-metal.md#the-service) explains the system unit
  and the agent user.
- As root, it reads only plain fields of the config, and the file must belong to root or to the
  owner of the data directory. A `listen.port` below 1024 in a config that is not root's needs
  `VESPIARY_LISTEN_PORT=<port>` on the command, unless the installed socket unit has it already.

`vespiary install agents claude,codex@0.177.3` installs agent CLIs from their official npm
packages, under npm's global prefix when it is writable and `~/.local` otherwise. `--method native`
uses vendor scripts for Claude Code, OpenCode and Grok. Codex and GitHub Copilot require the
npm method. The installer never runs `sudo`.

For agent, runtime and runner installs, use `--home <dir>` to select the service whose owner
reviewed the terms. Updates reuse current reviews and leave changed terms pending for the
dashboard on first use. New connections still require their own review. As root, these installs ask
the running daemon and never open its store, so start it first.

`vespiary install acp claude` installs the pinned
[ACP adapter](providers.md#jobs-through-the-acp-adapter) into this node's data directory
(`--home`), `--remove` deletes it and `--print` only says what would run.

`vespiary install runtime ollama|mlx --model <name>` installs a local model runtime and pulls a
model ([providers.md](providers.md#local-models-ollama-and-mlx)). `--no-install` only pulls, and
`--print` shows the commands. Ollama's Linux install script asks for `sudo` itself.

`vespiary install tools gh,glab` installs gh and glab, which git accounts sign in with
(`git accounts add --cli-login`), with Homebrew, or winget on Windows. On Linux and macOS without
Homebrew it downloads the vendor's latest release archive, checks it against the release's own
SHA-256 list, and puts the binary in `~/.local/bin` (`$XDG_BIN_HOME` when set), with no root. Tools
already on PATH are skipped, and `--print` shows what would run. The daemon's service must find
them on its own PATH; the systemd unit includes `~/.local/bin`.

`vespiary install gpu` gives Docker containers this machine's GPU: NVIDIA's container toolkit and
runtime, or for rootless Docker AMD's device groups. It runs only what it may: root steps run when
it already runs as root, and otherwise it prints them as commands to run. `--print` only prints,
`--user` picks whose Docker (default: the agent user), and `--docker rootless` configures that
user's rootless Docker ([deployment/bare-metal.md](deployment/bare-metal.md#gpu-containers)).

`vespiary install system-updates` (as root) installs the helper, its oneshot unit and the polkit
rule that let the daemon upgrade its own system packages with apt, each run approved
([updates.md](updates.md#system-packages)). `--user` and `--vespiary-home` name the daemon's user
and data directory (`vespiary` and `/var/lib/vespiary` by default), `--node` the root-owned Node.js
the unit runs, `--print` shows what it writes (with `--remove`, what that takes out, removing
nothing), and `--remove` takes it all out.

`vespiary install postgres` (as root) sets up PostgreSQL on Debian, Ubuntu or Arch for a new
installation: it lists its commands, asks (`--yes` does not), and runs them. `--user` names the
daemon's user, `--print` only prints, and an existing server's settings are left alone
([Database](deployment/bare-metal.md#database)).

`vespiary install completion bash|zsh|fish` prints a completion script.
