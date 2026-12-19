# Changelog

Each release's notes are its section of this file (see
[CONTRIBUTING.md](CONTRIBUTING.md#releasing)). Unreleased lists what the next release will contain.

## Unreleased

- Runners moved from its own sidebar entry into the Integrations page, as a Runners section that
  manages pools of every kind (Claude Code, Codex and GitHub Actions) and replaces the CI section.
  `#/runners` and `#/integrations/ci` open it, so old links and bookmarks still work, and it stays
  an owner's page. The GitHub Actions pools' integration cards, with **Test**, stay under CI on
  the All section.

- Each Copy button in a list of checks (Runners, Git → Checks) now tells a screen reader which
  check's fix it copies, as in "Copy fix for polkit rule", instead of every one being named "Copy".
  The visible label stays Copy.

- Each GitHub release also carries `vespiary-<version>.spdx.json`, an SPDX SBOM of the runtime
  dependencies installing the tarball pulls in (as `package-lock.json` resolves them), listed in
  `SHA256SUMS` and attested against the tarball with Sigstore:
  `gh attestation verify "vespiary-$version.tgz" --repo ovflowd/vespiary --predicate-type https://spdx.dev/Document/v2.3`
  checks it ([security.md](docs/security.md#supply-chain)).

- The root system-update helper reads its config through one handle opened without following a
  link, so the file it checks for root ownership is the file it reads, and refuses a config that is
  a link or not a regular file.

- A node now asks the person at it before a drop lands: `files.confirm.drops` in the node's own
  config, on unless turned off, holds every drop (checked against its sha256 and counted against
  the day's budget and the inbox quota) until they accept or reject it on the node with
  `vespiary nodes files held|accept|reject`, `GET /api/v1/files/held` and
  `POST /api/v1/files/held/:hold/accept|reject`, or the Files of its own entry on its own Nodes
  page. `files.confirm.fetches`, off unless turned on, does the same for fetches from `read`
  roots, before anyone on the primary is asked to approve them, and an allowed fetch stays
  allowed for 25 hours while the file is unchanged. No tunnel call reaches the holds, so the
  primary can't answer for the person on a node where nothing it sends runs as the daemon's user;
  each hold is decided once, and what nobody decides goes after a week. `node_put`
  and `vespiary nodes files put` say when a drop is held, and an older primary refuses a held
  drop's answer from a satellite on this version: upgrade the primary first.
- A drop for a satellite that is asleep waits on the primary for up to a week and goes once its
  tunnel is back, from the member that queued it, checked again against the node, its policy, its
  root and whoever asked (a revoked token or a person no longer an owner ends it), and audited as
  them. One being sent can't be cancelled (`409`). `queueWhileAsleep` in the node's files policy (`--queue-while-asleep on|off`, on by
  default) turns it off; `vespiary nodes files queue|unqueue`, `GET /api/v1/nodes/:id/files/queue`,
  `DELETE /api/v1/nodes/:id/files/queue/:drop` and the node's Files list and cancel queued drops.
- The janitor deletes copies fetched from nodes after `janitor.nodeFilesRetentionDays` (30 days; at
  most 7 under pressure and 2 at critical), files staged for drops that were never sent, held
  drops past their week, and leftovers of the drop queue.

- GitHub Actions runner pools run on satellites. The primary (or the member that holds the
  satellite's tunnel) keeps the GitHub credential, reads GitHub and mints each runner's single-use
  JIT config, and sends the satellite one start at a time over its tunnel; the satellite writes it
  to the same 0600 start file root takes on any node and starts the slot. It reports its slots,
  job hooks and cleanups back each tick, fetches new runner versions only from the actions/runner
  release against the checksum the primary read, and drives only the slots its root-owned install
  lists. Satellites' pools are reconciled on a timer of their own, so a slow satellite never holds
  up the node's own pools, alerts or approvals. Nothing is minted for a satellite that is offline or draining, and the pool says why.
  `vespiary runners add github --node <satellite>` and the dashboard's **Add pool** offer
  satellites; Claude and Codex pools there are refused, as they never ran. A satellite must run
  this release ([runners.md](docs/runners.md#on-satellites)).
- A draining node starts no new GitHub runners, and the primary leases a satellite fewer jobs while
  GitHub runners it drives there take its places.
- An open event stream or followed job log now checks every 15 seconds, events or not, that its
  dashboard session is still signed in, of the same person with the same role and projects, or
  that its token was not revoked, and ends otherwise: signing out, `vespiary auth logout-all`,
  removing a person or their passkey, demoting an owner, or limiting someone who read every
  project. Before, only a project-limited session was checked, and only while events arrived.
- An MCP client's grant follows the person who approved it at once, wherever they are changed
  (dashboard, chat or CLI): removing them or limiting them to some projects signs the client out,
  and an owner who loses the role has their clients' access tokens revoked, so they refresh into
  `observer`. Before, this waited for the next refresh, up to an hour.
- A passkey without a person, stored by a cluster member on an older version during a rolling
  upgrade, no longer goes to the owner at the next start, as it may be the passkey of someone an
  owner invited: it stays without a person, reads only, and can't approve an MCP client, until an
  owner moves it (`vespiary auth move`). Passkeys from before the upgrade still go to the owner.
- A dashboard session that is not an owner's can't set a job's `labels` or `gpu`, which steer it to
  particular nodes, as it already couldn't set `nodeAffinity`.
- A refresh token presented again while its first use is still under way now revokes the grant, as
  a later replay does.
- A backup download the client abandons before it starts no longer leaves the copy's file open.

- The dashboard shows "Not found" for a link with a malformed `%` escape, such as `#/jobs/%E0`,
  instead of a blank page, and builds every job link with its id encoded.
- A Git host's device sign-in link must be https: `POST /api/v1/git/device` refuses a host that
  gives another kind (`400`), falling back from `verification_uri_complete` to
  `verification_uri`, and the dashboard shows any link it would not open safely as plain text.
- The runner pool form says when the git accounts failed to load, instead of that none can
  register runners, and a node's queued drops and held files show their load error instead of
  vanishing.
- Signing out stops the status poll and clears the navigation badges, so the sign-in page polls
  nothing and the next person never sees the last one's counts.
- The sign-in dialogs (provider accounts, Git device flow, Codex instances) and the invite page
  wait for each answer before asking again and drop answers that arrive after they close.
- A confirmation that replaces another one starts with its "type to confirm" field empty.
- Closing **Add integration** without adding anything no longer reloads the Integrations page.

- A persistent GitHub runner's registration token, which can register more runners for about an
  hour, no longer stays readable by its jobs. Root hands it to the slot as
  `/run/vespiary-ci/<n>.register`, which `slot-prepare` gives `config.sh` and root deletes before
  the listener starts; a JIT config still goes in `<n>.start`. Rerun
  `sudo vespiary install runners --kind github` to get the new unit and scripts: doctor flags a
  unit from before (`github registration token`).
- A satellite can no longer fill the primary's disk through a fetch: the primary refuses a file
  the satellite says is larger than its root's `maxFileBytes` or 1 GiB before reading any of it,
  and stops as soon as the satellite sends more than it said.
- A file project's pull stops once what it downloaded passes `sync.maxBytes` (plus a KiB a file
  for tar headers) or `sync.maxFiles`, killing sftp, ssh or smbclient, instead of fetching the
  whole remote root before checking. Keys, passwords and pulled trees a crash left under
  `sources/run` and `sources/pulls` are removed when the daemon starts.
- A file-project job whose finish runs again after a crash reuses the write-back approval it
  opened, instead of opening a second one for the same change. A write whose node lost the
  project's write lease stops before writing, and a write retried after a crash no longer says
  nothing was written when the attempt before it may have written some files.
- A file project's snapshot is pulled under the project's lock, so it no longer races another
  job's worktree and fails the job for good.
- A system package upgrade's approval says that apt installs the newest version available when it
  runs, which may be newer than the version it lists.
- A drop held on a node whose daemon stopped mid-decision is listed again instead of vanishing
  until it expires; a node keeps at most 500 fetches waiting for its person. A drop queued by a
  member that left the cluster expires on any member after its week, and a queued file no drop
  names is removed after an hour.
- Side-by-side panels on the Orchestrator, Requests and Job pages now share the page's width
  instead of leaving an empty column beside them, and an empty list's message sits in the middle
  of its card.
- Integrations → All lays its kinds out side by side: a kind with one card or none takes one
  cell, and a kind with several cards takes the whole row.
- A loading indicator that fills a card now sits in the middle of it, like the empty state.

- The dashboard's hints, notices and confirmations say things in plain, shorter sentences, and
  the same thing is worded the same way on every page: empty lists read "No … yet", a secret
  shown once says it won't be shown again, and roles say what someone can do.
- Table cells that explained a state in a sentence now show a short badge, with the explanation
  in its tooltip: the agent CLI table (installed, logged in, roles), gh/glab on the Repositories
  tab, shared roots, write-back outcomes, an account's last error and a project's setup command.
- A missing agent CLI or local runtime has a button beside its badge that copies the command
  that installs it.

- The Orchestrator page's pane shows only the conversation, without Claude Code's or Codex's input
  box, status line, hints and spinner; **Show the full screen** brings them back, and the pane
  route takes `view=chat` for the same view.

- The Queue page searches its Active and History lists by a job's title, prompt, id or branch,
  and so do `GET /jobs` and `GET /queue` (`q`), `vespiary queue ls --search` and
  `jobs ls --search`, and the `jobs_list` and `queue_list` MCP tools.
- Checkboxes are drawn in the dashboard's colours, with a clear checked, partial and disabled look
  in both themes.

- Settings → Providers shows one tab per provider, each with its own link
  (`#/settings/providers/claude`), instead of one long form. Any section made of entries of one
  kind gets tabs the same way. The section header no longer shows its internal version number.
- A search box above the Settings menu (`/` focuses it) finds settings by section, label, help
  text or key, such as `extraArgs`: the menu keeps only the sections with a match and their count,
  the matching fields are marked, and a match on another provider's tab opens that tab.

- `vespiary runners doctor` and Integrations → Runners grade a missing runner install by the
  node's pools: a note when no pool targets the node, a warning while its pools are stopped, and
  a failure only once a pool should run and cannot start. An outdated or unsafe install stays at
  least a warning.
- Integrations sections and Projects tabs put their button on the right; Git → Repositories links
  to the Projects page's import dialog. The sidebar footer is compact: the node with its version
  linked to the release, the person's initials, and icon buttons for the theme and signing out.
- The audit log's Data column is one line per entry: up to three short fields as badges (such as
  `project=api`) and a details button. It opens a dialog with who did it and through what, when
  (exact and relative), the target (linked when it is a job or request), every field as a list
  with nested objects indented and arrays as lists, and **Copy JSON**. Values the server redacted
  are left out and counted instead of shown as `[redacted]`.

- The project's setup command now writes to its own log, `setup.log`, with the command, its exit
  code and how long it took, instead of the agent's stderr. The Job page shows it in a Setup tab,
  `GET /api/v1/jobs/:id/setup` and `vespiary jobs logs <id> --setup` read it, and Stderr holds
  only the agent's. Older jobs keep their setup output in Stderr. The Job page also shows the
  node by name, keeps branch and worktree on one line with a copy button, says when a finished
  job recorded no CPU samples, and opens the prompt from a card that shows its first line.
- Codex jobs and the headless Codex orchestrator run `codex exec` with
  `-c approval_policy="never"`, after `providers.codex.extraArgs`, which also lose any
  `-a`/`--ask-for-approval`. `codex exec` cannot ask anyone, so a profile or `config.toml` that
  asked for approval made it reject every request; Vespiary's own approvals and the sandbox gate
  jobs.

- Each node now checks the versions it has installed for known security advisories: its agent
  CLIs on OSV.dev (npm), its apt packages against Debian's or Ubuntu's advisories for its release
  (OSV.dev), and Node.js against the Node.js security working group's database. The Updates page
  gives each affected component a **security** badge and its list of advisories (id, severity,
  summary, the version that fixes it, a link), lists those first, even when otherwise up to date,
  and has a **Security only** filter; node Info shows them too. `vespiary updates ls` has a
  `SECURITY` column and `--security`, `GET /updates` and the MCP `updates_status` tool carry them,
  doctor warns while one with a fix is installed, and the Overview alerts once per node when new
  ones with a fix appear and when they are resolved. Answers are kept for 12 hours (**Check now**
  asks again, at most every 5 minutes); a lookup that fails never holds the updates check up. It
  sends package names, versions and the OS release to `api.osv.dev`: set `updates.advisories` to
  `false` to turn it off ([updates.md](docs/updates.md#security-advisories)).

- A Logs page lists every event and alert and, for an owner, the daemon's errors and the audit log, newest
  first and live, with a category, a severity and filters by category, severity, text, project,
  node and time. `GET /api/v1/logs` and `vespiary logs` (`--follow`, `--json`) read the same list.
  Every event now has a level (debug to critical), stored in a new `events.level` column that the
  upgrade fills in for older events that aren't info. The log also records a satellite's tunnel
  going up and down, janitor passes that deleted something, the daemon's own errors (deduplicated,
  at most 60 an hour, with no stack, credentials or known token formats) and failed passkey sign-ins
  (once a minute per address, 10 a minute in all). `janitor.eventMaxRows` (200 000) caps the events
  kept besides `janitor.eventRetentionDays`, leaving alone alerts and the events that hold state. The
  Overview's alerts link to the Logs page.

- Vespiary can update the Node.js it runs on, each run approved like a system package upgrade.
  A Node.js from a nodejs.org release folder behind a link (`/usr/local/bin/node` →
  `/opt/node-v26.14.0-linux-x64/bin/node`, or a `current` link to the folder) gets **Update** on
  the Updates page and `vespiary updates apply node`: once approved, the root helper downloads the
  newest release of the same major line, checks its `SHASUMS256.txt` with `gpgv` against the
  Node.js release keys vendored in `src/updates/node-release-keys.asc` and the tarball against
  that file, unpacks it beside the installed one and switches the links to it, keeping every
  release folder for you to remove by hand. The daemon runs the new Node.js once restarted, which
  the row shows with the command. `vespiary install service`, `install system-updates` and
  `signer setup --print-unit` now name the `node` link on PATH in their units instead of the
  release folder's binary, so a restart reaches the new release: run them again. A Node.js from apt (the distribution's or NodeSource's `nodejs`) is now on the helper's
  allowlist and upgrades with the other system packages. A tarball unpacked straight into
  `/usr/local` shows the commands to update it by hand, and one from nvm, fnm, Volta, asdf or mise
  names that manager. The helper's protocol is now 2: run `sudo vespiary install system-updates`
  again to keep using it.
- Fixed: `vespiary install agents` left a placeholder that failed with `spawn ENOEXEC` for Claude Code,
  Grok and OpenCode under npm 12, which blocks install scripts. It now allows each agent package's own
  install script, and no dependency's.

- Satellite tunnels show their status. The Nodes page puts each satellite's tunnel state and last
  round trip on its card, and a Tunnel dialog lists its round trips, last pong, reconnects, recent
  disconnects with their reasons, traffic and calls by op. The same is in
  `vespiary nodes tunnel <id>` and `GET /api/v1/nodes/:id/tunnel` on the primary, and a
  satellite's own end in `vespiary nodes tunnel` and `GET /api/v1/cluster/tunnel` on it. Both ends
  keep this in memory only ([cluster.md](docs/cluster.md#tunnel-status)).
- The tunnel's timings are settings, under `cluster.tunnel`: the primary's ping interval, call
  timeout and grace period, and a satellite's silence limit and reconnect backoff, with today's
  values as defaults ([configuration.md](docs/configuration.md#cluster)).

- Tab rows fade out at an end only while tabs are hidden past it, and the fade now shows what is
  behind the row, so tabs in a card (Settings → Providers) no longer have dark bands at both ends.

- MLX, which runs only on Apple-silicon Macs, is left out of Settings → Providers, the Agent CLIs
  table and the provider pickers (queue a job, orchestrators, setup) when no node that runs agent
  jobs runs macOS. With such a Mac in a Linux cluster it stays, named with where it runs ("MLX
  (local) on node-4"). Its stored settings are kept, a picker still shows the provider already
  picked, and a link or search that leads to its settings still opens them.

- The Queue no longer has a Priority column with a number box on each row. A job with a priority
  other than 0 has a **high** or **low** badge by its title, the number in its tooltip, and
  **Priority** in its actions sets it in a small dialog. The move buttons say that passing a job
  of another priority takes its priority. The CLI, chat and API are unchanged.

- Closed requests show who closed them and when, with a Reopen button.
  `POST /api/v1/requests/:id/reopen` and `vespiary requests reopen` reopen one and wake the
  orchestrator; requests store who closed them and when, in new `closed_at` and `closed_by` columns
  that the upgrade fills in for requests closed before.

- A write back's files open in a dialog instead of a long list: **View changes** on Projects →
  Write-backs and on its approval shows them as a tree, each with its status and lines added and
  removed, beside the selected file's diff. The table cell and the approval show the counts
  instead (`26 files +10 ~2 −2`, and how many are not written). The diffs come from
  `GET /sources/writes/:id/files` and `GET /sources/writes/:id/diff?path=`, which take only a path
  the write changes, cut a patch at 512 KiB and answer a person limited to other projects as if
  there were no write.

- Chat identities show with their platform's mark, on a person's card and in their Chat
  identities field: WhatsApp numbers formatted for dialling from abroad (+49 1511 2345678) rather
  than as bare digits, usernames after an @, and user IDs muted and marked ID. The WhatsApp input
  takes a formatted number or bare digits and shows what it adds, with a warning when it doesn't
  fit its country; numbers are still stored as digits. Older WhatsApp ids of Brazilian and Mexican
  mobiles show as those numbers are written today. A username typed for Telegram, Discord or
  Slack is added with a warning, as those platforms name senders by user ID. libphonenumber-js is
  vendored for the formatting (`scripts/vendor-libphonenumber.mjs`) and only loaded where a
  number shows.

- Buttons and button links show an icon before their label where it helps to find them: edit,
  remove, refresh and check again, sign in and out, approve and deny, start, stop, drain and
  restart, back, filter, send, pull, update, pair and link. The same action has the same icon on
  every page; dialog buttons such as Save, Done and Cancel stay text only.
- Fixed: Codex jobs failed `vespiary doctor`'s sandbox check and could not sandbox commands on hosts
  with bubblewrap 0.13 (`bwrap: Can't open source /: Function not implemented`). The agent, Claude
  runner and Codex units no longer set `RestrictSUIDSGID=yes`, whose seccomp filter refused
  bubblewrap's mount calls. Run `sudo vespiary install service` (and `install runners` on runner
  hosts) again to rewrite the units.

- The setup wizard has one layout from the first screen to the last: a welcome screen that says
  what setup covers, then each step with one line on what it is for, a drawing, and Back, Skip
  for now and Continue at the bottom. A honeycomb beside the steps fills in as steps get done. A
  step counts as done only once what it makes exists, and as skipped when you skipped it, rather
  than by its place in the list. `#/setup` resumes at the first open step. Continue without what a
  step needs says so instead of being greyed out. The last step sums up what is set up and links
  to what is still open, with tiles to queue a first job, open the Queue, invite people and read
  the docs; it says "Almost there" until there is a provider account and a project. The drawings
  move for a few seconds when a step opens, then stop, and stay still with reduced motion on.

- GitHub Copilot is a provider (`copilot`): `vespiary install agents copilot` installs
  `@github/copilot`, and it runs swarm jobs and the orchestrator in headless mode. Accounts take a
  fine-grained GitHub token with "Copilot Requests" or a login, signed in from the dashboard or
  `vespiary accounts login` with a device code and QR code. Copilot's GitHub MCP server is off in
  runs, since it would act past Vespiary's approvals.
- A guided sign-in can answer a yes/no question its CLI asks on the way, once: Copilot asks before
  it keeps its token in plain text on a node without a keychain.

- Git accounts can sign in with gh or glab, as agent accounts do with their CLIs:
  `vespiary git accounts add <label> --host github.com --cli-login`, `POST /api/v1/git/device`
  with `method: cli`, or **Sign in with a code** on the Git page, which now offers gh or glab
  first. The daemon runs `gh auth login --web` or `glab auth login --device` (GitLab 17.9 or
  later) with a home of its own under `$VESPIARY_HOME/git/cli-logins/`, away from the daemon
  user's own logins and keyring, and shows the CLI's code and link, with its QR code, in the same
  Sign in dialog. Add integration offers the same sign-in, and an app's device flow, for GitHub
  and GitLab. The new `cli` account method reads its token from that login, so the CLI refreshes
  it, and keeps a copy for nodes without it. A self-managed GitLab needs glab's OAuth application
  there or `--client-id`. `vespiary install tools gh,glab` installs both with Homebrew or winget,
  or else from the vendor's checksummed release into `~/.local/bin`. The store migrates to
  `014_git_cli_accounts`.

- Integrations → Models browses local models like a marketplace: a curated catalogue of about 40
  popular Ollama and MLX models with each size's download, the memory it needs, its license and
  capabilities, and whether it fits each node's GPU, from the GPUs and memory nodes now report in
  their host stats. Each node lists the models it has, with size and last use. Owners install and
  remove models on any node (a satellite through its tunnel), with progress polled from that node,
  audited and approval-free, and can make one the swarm's model. Host stats read AMD cards' memory
  from the amdgpu driver. The same is `vespiary models ls|search|pull|rm`, the `/models` API and
  the `search_models` MCP tool; the catalogue refreshes with `scripts/refresh-model-catalogue.mjs`.

- Sign-in dialogs (agent accounts, git device sign-in, WhatsApp pairing) centre the QR code, show
  the code large and bold with its copy button, and open on their title instead of the link.

- The "From the CLI" lines at the bottom of pages, cards and dialogs are now a terminal button in
  their header. It opens a small panel, reachable by keyboard, with each command and a copy button.

- The Updates page is compact: one header line per node with when it last checked, a warning badge
  for what could not be checked and Check now as an icon button; one line per component with its
  versions; and a short badge (manual, helper needed, restart pending) with the details in a
  tooltip where Vespiary does not update it itself. Advisories open in a row of their own across
  the table, one line each. Badges say "3 advisories", Security only counts advisories, long
  versions wrap, and nodes with nothing to update are one slim line each. The node Info dialog
  uses the same rows.

- The approval history loads 50 decisions at a time, with Load older, and its decision and search
  filters ask the daemon, so they find older decisions too; the search also matches the kind's
  name as the table shows it. `GET /approvals` takes `state=decided`, `q`, `kinds` and `before`.

- Node cards line their sections up across a row, show their actions as icon buttons with
  tooltips (Remove stays a text button), say in a header badge why an action cannot open from
  here, link a runner node's pools with an icon next to Runners, and label the disk bar just Disk,
  with its mount point and free space in a tooltip.

- People's chat identities show the names behind them: display names and usernames are learned
  from the messages people send, and looked up with the connected Telegram, Discord or Slack bot
  (once a day at most, also for a user the bot cannot see, and never without a connected
  channel), with the id in a tooltip to copy and a button on each person to look them up again.
  `POST /people/identity-names` and `vespiary people names` run the lookup. Migration 013 adds
  `people.identity_names`.

- Projects show a git source as its host's icon and `owner/repo`, linking to the repository's
  page, with the clone URL in a tooltip to copy; a file project shows its server and folder. A new
  Account column, there and under Git → Repositories, shows the account each project uses, its
  own or its host's default. Editing a git project, or adding one by URL, picks its account from
  the accounts on the URL's host. Git accounts show as cards with the login they sign in as, their
  host and a "default for github.com" badge, and a host's default account lists the projects that
  fall back to it among its users, without them stopping its removal.

- Adding an agent from Integrations shows the provider's accounts first, as cards with their
  status and Sign in, and keeps the form behind "Add another account". A new account's label
  suggestion clashes with no other account, and the credential hints for signing in on the node
  are plainer.

- The bare-metal guide sets `VESPIARY_HOME` in both `~/.profile` and `~/.bash_profile`, since
  Arch and CachyOS give a new user a `.bash_profile` and a login shell then skips `.profile`, and
  says that `vespiary install agents` needs no extra npm 12 flags.

- The dashboard has a chat of its own: a button at the foot of the sidebar (or in the top bar on a
  phone), or Ctrl+Shift+., opens a panel beside the page where the signed-in person talks to the
  orchestrator. It is a channel like the chat apps, **Vespiary (web)**, built in and listed first
  under Integrations → Chat: messages go through the same checks, commands and requests, answers
  come back with a link to the request, a leading `/` suggests the commands the person may run, an
  approval notice shows the approval with Approve and Deny, and owners and approvers can attach
  files, typed by content and stored once. Notices reach it only for people no chat app reaches.
  `messaging.web.enabled` turns it off and `messaging.web.retentionDays` (90) sets how long it keeps
  messages and files. It runs on the cluster leader, under `/api/v1/messaging/web/*`, for dashboard
  sessions only ([messaging.md](docs/messaging.md#the-dashboards-own-chat)).
- New tables keep the dashboard chat (`web_chat_messages`, `web_chat_uploads`, `web_chat_reads`),
  removed with their person. A messaging channel can no longer be named `web`.
- Integrations → Git has one **Add account** button. Signing in with gh or glab, or with your own
  app's client id, is a method in its form, so the separate **Sign in with a code** button is gone.
- A git account's code sign-in reads **Sign in with device code** for GitHub and GitLab; that it runs
  gh or glab underneath is in its hint, not its name.
- Node cards are a little wider, the update count sits on the Update button's corner instead of over
  its icon, and a dialog's CLI and close buttons are the same size and centred on its title.

- Fixed: an orchestrator started before any account was signed in stayed on Claude Code's theme
  picker, even across daemon restarts, and after a restart Claude Code could hold it on "Try the
  new fullscreen renderer?". The first-run answers are now also seeded in `HOME` when it is
  `$VESPIARY_HOME`, as the packaged service runs, and a config directory under `$VESPIARY_HOME`
  also gets the documented `theme` and `tui` (classic renderer) settings in its `settings.json`,
  so neither screen shows. Vespiary never presses a key because of what the orchestrator's pane
  seems to show, since a preview or a question there can quote any screen. A select prompt that
  still shows gets no wakes: the theme picker's `orchestrator.needs_setup` alert now names it, and
  the renderer offer, or one a newer CLI adds, raises one `orchestrator.prompt` alert with its
  title, its options and the attach command if it stays 2 minutes, then one
  `orchestrator.prompt_cleared` once it is gone. Select dialogs with unnumbered options or an
  ASCII cursor also hold typed nudges back now.
- Fixed: every daemon restart of a standalone node added two `leader.changed` events (a step-down
  and the same node leading again) to Recent events. Only a change of the leading node is recorded
  now, and the orchestrator's resume prompt leaves out the repeats older releases recorded.
- Settings groups now have tabs with direct links. Search opens the matching tab, and the
  terminal button beside the section title shows its CLI commands.
- Integration cards in the same row now line up on the All page.
- Nodes now links to tunnel settings and explains where satellite tunnel status appears.

- Updated the dashboard and setup guides and added a [comparison](docs/comparison.md) with
  other self-hosted agent orchestrators.
- Web chat handles pasted screenshots and files, and turns long pastes into text attachments
  you can preview, remove or edit in the message.
- API tokens now link to job titles, show job states and omit repeated labels and scopes.
- Dashboard disclosures now use compact buttons with rotating chevrons and a keyboard focus ring.
- Security tables now stack on phones. Audit actions stay on one line, data badges show
  full values on hover, and known jobs, Git accounts, projects, people and tokens show names.

- Systemd jobs default to 6 GiB and 2,048 tasks. The Job page and `jobs show` display usage and
  limits, and say when a job is waiting for memory. Reinstall the agent service to apply the limits.

- Fixed several security issues. Private approval notices respect project permissions and chat
  limits. Dashboard downloads reject symbolic links, and node transfers reject replaced links.
  Logs, live events, alerts, audit entries, model errors and tunnel status hide more credentials.
  Git and Copilot device links must match the sign-in host. Git sign-ins reject mismatched accounts,
  and cancelling a pending sign-in prevents account storage. Sensitive requests, including update
  checks and Node.js downloads, refuse redirects. The executor skips signals when it cannot verify
  a recorded process identity.

- Edit or check a Git commit profile from its row. Changing signing methods also works
  through `vespiary git profiles set`. Stale dashboard edits are rejected, and clearing the
  signer public key (`--no-public-key`) restores the node’s key. Key errors omit tool output
  that could expose private key data.
  **HTTP compatibility change.** Project and person deletion, identity unlinking and the
  project filters for queue clearing and bulk job deletion now require IDs. The same applies
  to deleting Git accounts, profiles and mappings and checking Git profiles. Resolve names
  and labels first. See [destructive operations](docs/api.md#destructive-operations).
  Bulk confirmations now reject changes to the matching jobs. In chat, send `/clear [project]`
  and copy the confirmation command from the reply.
- Jobs explain why branches stayed local. Owners can publish a saved commit with **Push branch**
  or `vespiary jobs push <id>`. Pushes only create the job's generated branch on its original
  repository. Jobs without a recorded destination stay local. Git URLs must be free of credentials.
  New Git projects from `init --project` and dashboard imports enable automatic pushing only
  with verified write access. The dashboard explains when clusters push branches.
- Fix jobs link to the original job and use their own branch, starting from the base branch
  when it already contains the reviewed work. They reject divergent histories and occupied
  destinations. Reviews default to read-only and verify the parent commit in a detached
  worktree. Migration 016 adds the project setting `reviewInstall`, off by default. Trusted
  Git and Git-backed path projects can opt in to restricted npm installs for read-only reviews.
- Settings search now opens the right tab for searches like “messaging voice” and finds
  standalone settings by their General tab name.
- Account cards and sign-in dialogs show missing CLIs on the node. Owners can install them
  there and continue signing in.
- Pick a model when queuing a job or starting an orchestrator, and change it while queued.
  Preferred models appear first and set the default for new jobs. Set a fallback order for
  unavailable accounts or rejected models. The queue shows why a job switched, and reruns
  keep the original model.
- A CLI that exits before reading its input can no longer crash the daemon during sign-in
  or credential lookup.

- Git accounts signed in with gh or glab now refresh across cluster members. If the shared token
  expires, Vespiary tells you which member holds the login and when it last refreshed.

- Git now trusts only the job's own worktree when Vespiary launches an agent under another user.
  Jobs can run the full test suite even when the sandbox exposes host process IDs through
  `/proc`, without Vespiary incorrectly reporting them as dead.

- Git checks and sign-ins, runner startup, account cooldowns, agent failures, signing tools and
  file remotes redact credentials in diagnostics. Stored checks and failure records are also
  scrubbed when read. Repository imports reject credential-bearing clone URLs, and Git signing
  validates the signature and status before forwarding them.
- Fixed GitHub Copilot sign-in on headless servers. The dashboard shows the device code and
  checks that Copilot saved the token before reporting success.

- Job output now shows a live transcript for Codex and Claude Code. Switch to Raw to see the
  original stream, or use `vespiary jobs logs <id> --pretty` in the terminal.
- Device sign-in and WhatsApp pairing now fit in a narrow dialog with a centred QR code.

- Git account setup and reauthorization now share the same device sign-in options. This cleanup
  also removes unused exports and consolidates test helpers.
- Completed setup steps keep their check mark when you revisit them.

- Long dashboard lists load as you scroll and show skeleton rows while loading. Scroll up in
  web chat and job logs for older entries. Search the audit log by actor, action or target and
  filter by UTC date in Security, the CLI and MCP.
- `vespiary doctor` now checks that the orchestrator gate hook starts, even on services with
  a restricted `PATH`.
- A push that changes a protected branch still fails the job and alerts the owner if Git
  transport cleanup fails. A base configured as `origin/foo` protects both `origin/foo` and `foo`.

- Jobs started on 0.3.0-rc.3 without a repository fingerprint keep unpublished commits
  local after upgrade. An owner can [authorize recovery](docs/security.md) to a named
  Git repository from a dashboard session. Release checks now verify that running and queued
  jobs, reviews, fixes and unpublished commits survive the upgrade on SQLite and PostgreSQL.
- Diagnostics now redact credentials beside Unicode punctuation, across folded Authorization
  headers and through layered encodings. Scanning long header prefixes takes linear time.

- Dashboard activity and log pages now use opaque cursors so scrolling through older entries
  keeps hidden event IDs private. Queue pages also reject altered cursors.

- Web chat slides in between navigation and the page and remembers whether you left it
  open. Below 760 pixels it fills the screen.

- The Files dialog now guides you through sharing folders and shows when Files is on.

- Git checks now appear above the tabs with links and individual retries. Git and runner checks
  expand automatically when they need attention.

- Security shows people, devices and short browser names, with IDs in tooltips. You can copy
  credential IDs from Sessions and People.

- Diagnostics now mask credentials across mixed URL, JSON and HTML escapes even when a
  decoded line break belongs to the credential.

- Models and Add integration now share a searchable catalogue with compact rows and detail pages.
  Compare variants against a node’s memory or review connections before adding another.

- Read-only reviews of a parent Git job now run checks in a private writable copy of the
  reviewed commit. The checkout stays read-only. Vespiary removes the scratch directory and
  staged credentials after each attempt, including failed reviews.

- Tunnel now has its own sidebar page with a connected count, compact status tiles, traffic
  bars and recent connections. Run `vespiary nodes tunnel` for the same overview.

- The merge queue integrates reviewed jobs, compares checks with the base and asks for
  passkey approval of the tested commits. A moved base triggers fresh integration.
  Upgrades preserve protected bases and reset legacy group sizes to one. Confirmed
  landings survive audit outages. Owners can reconcile uncertain landings in Queue
  to unblock dependent jobs.

- Owners can review MCP servers and pin skills from signed hubs in the Integrations
  marketplace, inspect installation history and mirror hubs offline. MCP tools ask
  before each call by default. Owners can set server and tool policies or use a
  passkey to allow unsigned skills per hub, with approval for each pin.
  Updates preserve project settings. Jobs warn and continue if a skill cannot be written.

- Agents can write commit messages, and projects can append provider and model trailers.
  Job pushes protect base branches. Logs and Git import errors hide URL credentials
  even when they span multiple lines.

- The Accounts table shows errors, their timing and suggested fixes in the Status tooltip.
  Sign in appears only when needed. Connected accounts have an icon to sign in again.
  Usage meters fit on one line with timestamps in tooltips. Last used shows only the time.

- Git policy adds project overrides, GitHub pull request delivery and sandboxed pre-push
  commands. Pushes check live branch protection. Automatic cleanup requires continuous
  ownership of merged branches, and manual cleanup previews flag unverified ownership.
  The daemon handles Git transport and pull requests so jobs no longer receive gh or glab credentials.

- Memory admission now reserves each running or deferred job’s full budget so that releasing
  memory or counting file cache twice cannot cause the node to start too many jobs.

- Reopen a closed request before replying. The CLI shows the command to run.

- Logs now show readable messages with names and linked job titles. Hover over a message for IDs.

- Job transcripts now show compact command summaries. Expand a row to copy the full command
  or reveal long output without scrolling inside a second box.

- Follow the orchestrator in a read-only colour console with scrollback, adjustable text
  and fullscreen viewing. The server masks credentials in snapshots and live output,
  shares captures, limits concurrent readers and stops streams when admin access ends.

- Notifications now reach the built-in dashboard chat. The chat button counts unread messages,
  and you can approve or deny requests in the thread.
- Owners and approvers can again decide requests from their own tokens and OAuth clients.
  Admin tokens and the local CLI cannot decide their own requests. Owners can approve their
  own dashboard upgrade requests after signing in again with a passkey. These self-approvals
  are audited. Use Withdraw to cancel your own request.
- Open the notification center with the bell or Alt+N to review approvals, requests, jobs and
  fleet warnings. Snooze items or set quiet hours for private chat digests. Notifications
  hide sensitive values and digests recheck access before delivery. To confirm a Telegram
  or Discord account, even one already linked, send `/link` in a private chat with the bot.
  Satellites also support package versions such as Debian’s `3.3a-3+deb12u1`.
- The orchestrator wakes at a ready prompt for new or reopened requests, approval decisions
  and finished jobs or reviews. Its dashboard shows why a wake is waiting, and an alert
  reports work left waiting for three idle minutes. Tmux orchestrators count nudges and
  messages as delivered when the agent starts working or replies immediately.

- A headless orchestrator turn now fails if the provider closes its input before receiving
  the prompt, even when it exits successfully. Signal diagnostics no longer echo command
  input, and sign-in reports when it cannot deliver a login code.
- Setup shows connected accounts and project sources. Choose a Git account when adding a repository.

- Queue history, requests and long management lists now have linkable numbered pages.
  Selected jobs stay selected across pages. Active jobs and nodes appear together without paging.
  Scrolling lists fetch older entries before you reach the edge and show placeholder rows
  while more are available.

- History lists recover from expired cursors without losing loaded rows and pause after
  ten requests. Select **Keep searching** to continue.

- Manual sign-in commands use the selected login method. The orchestrator can send literal
  text starting with a hyphen through tmux. A newline in a task name can no longer make an
  out-of-memory kill look like the wrapper died.

- Queue audit summaries show project names and original job titles for reruns when the
  referenced records are accessible.

- WhatsApp pairing uses one live region, and API tokens keep the commit indicator even for jobs
  named `commit`. Git account hosts reject leading dashes and ports above 65535.

- Save shared, project and personal notes in the Memory tab. Preview and import Markdown
  files or folders, review agent proposals and see which notes a job used. Enable local
  Ollama embeddings to rank notes or opt projects into suggestions from successful jobs.

- Add node now offers per-user file satellites for macOS and Windows. Upgrades keep
  existing homes. `vespiary doctor` checks the login service and shared folders and
  explains how to move a legacy home manually.

- Search provider models and choose reasoning effort for jobs, projects, nodes, swarm
  fallbacks and orchestrators. Usage reports can group costs by effort. The queue skips
  incompatible fallback efforts and explains which settings to fix. Orchestrator changes
  take effect on restart. Messages stay with the active session until it ends, and
  recovery waits for confirmed exit before starting a replacement.

- Review integration terms in the dashboard or run `vespiary terms` before using
  `--accept-terms` with the reviewed version. Acknowledgements expire after ten minutes
  and work once. Releases include third-party notices, and CI checks licenses and assets.

- The dashboard sidebar now shows your name above the action buttons so it has room to fit.

- Healthy integrations no longer prompt you to sign in. Open Manage to sign in again
  or disconnect an integration.

- Dashboard cards now have even padding above and below their content. Shorter cards
  no longer stretch to fill the space beside taller ones.

- Project settings now show inherited merge queue and Git policy values. Override or reset
  individual fields, reorder checks and preview branch cleanup before confirming deletion.

- Overview shows the eight latest events in a fixed live feed. Host cards grow with
  their running jobs so you can scroll the page in one place. The orchestrator console
  fits the live pane to its card. Open Scrollback for history or use the terminal icon
  to see the read-only hint and copy the attach and watch commands.

- CI tests now count transcript redaction writes, compare scan costs at distinct input sizes
  and check that the supervisor sends SIGKILL when the cancellation grace period ends.
  File sharing tests resolve temporary paths on macOS and Windows, and daemon tests keep
  Unix socket paths short even when a temporary directory points to a longer path.

- The merge queue now confirms a landing automatically only when the remote tip matches
  the candidate. After an update attempt, it retries only if GitHub explicitly rejects
  a non-fast-forward update and the queue verifies that the base moved. Ambiguous results
  pause the queue for that base even if cleanup fails. Only an owner can resolve them
  before removal or resume. If the branch has advanced, the queue can verify and record
  that the new tip descends from both the candidate and the old base, preserving later
  commits. Removed entries can no longer be retried.

- Follow filtered audit entries live in Security or with `vespiary audit --follow <id>`.
  Live updates and reconnects follow commit order so they include entries that commit
  late. Pause updates or catch up without losing your place in older records.
  Filters in Audit, Logs and Jobs now align and wrap.

- Owners can review integration terms from a card, the notification center or Overview. Review all
  shows each notice with its own checkbox. Pending reviews can also reach configured private chats.

- The Jobs table now uses action icons with tooltips and shows the provider, model and effort
  on one line. Click the model to copy its full ID. On phones, use the row menu to manage or
  reorder a job. The Model and Priority dialogs stay open when the row scrolls out of view,
  and Escape closes the dialog before the menu. Project names in dashboard lists now link
  to the project and show its repository on hover.

- Orchestrator chat and its unread count now include only conversation messages. The
  notification center shows reminders and counts each job or alert once at its original
  severity. Web digests refresh the inbox using current permissions. Losing project access
  hides the project's notifications and any job or queue replies that mention it.

- Long or unusual hostnames no longer prevent startup on Macs and other machines. Leave the
  name blank when adding a node to use its short hostname. Existing nodes keep their names.

- Each node card now shows owners one Model settings button below the actions, even when
  Remove wraps onto a second row.

- Overview cards now line up across each row. Live activity fills the space beside
  Orchestrator and Running jobs with the newest events. The live badge lines up with
  the title on Overview, Logs and Nodes, and with the pause control in Audit.

## 0.3.0-rc.3 (2026-12-18)

The third pre-release of 0.3.0. It adds dashboard rights per person role, project-limited reads,
an opt-in system package updater, and a fix for rc.2's false `store files` lock warning in
`vespiary doctor`. It has no new database migrations and no deployment changes since rc.2: upgrade
as [bare-metal.md](docs/deployment/bare-metal.md#upgrades) says, and back up with `vespiary backup`
first.

- `vespiary updates ls` lists only what can be updated, node by node: a newer version, one waiting
  for a restart, or a tool Vespiary needs that is not installed. It names the components whose
  latest version could not be checked rather than calling their node up to date, and says when
  everything is; `--all` lists every component as before (`--json` always has them all).
- A node running a Vespiary pre-release follows its own line: it reads the GitHub releases (one
  call, as before) and is offered a newer pre-release of its line (`0.3.0-rc.2`) or its release
  (`0.3.0`), never another line's, and skips a release whose tag is no version. While nothing newer
  is out it shows as a pre-release, newer than the latest release, rather than up to date, unless a
  newer version waits on disk for a restart. Pre-release numbers now compare as semver does, so
  `rc.10` is newer than `rc.2`.
- Updates also report Ollama when a node has it: from the package manager, else against its latest
  GitHub release, with a note to update it the way it was installed.

- `vespiary nodes add <name> [--capabilities ...] [--ttl ...] [--join-url ...]` creates a `node`
  token (admins only, audited as `token.create`) and prints the command that joins the machine,
  with the token in it, once (`POST /api/v1/nodes/join-tokens`), one option a line. The command
  hands the token to `init` in an environment variable, so `ps` never shows it (the shell history
  does: the docs say how to keep it out), and uses `instance.publicUrl`, else the first dashboard
  origin, else the address the primary was reached at, warning when that only works from the
  primary or is plain `http://`. A satellite refuses (`409`).
- A satellite's janitor runs through the primary: `GET /api/v1/janitor/report?node=<id>` and
  `POST /api/v1/janitor/run` with `node` reach it over its tunnel, with the same admin check and
  audit (`vespiary janitor report|run --node <id or name>`); a real pass that failed is audited
  too, with its error, since a satellite that did not answer in time may have cleaned up already.
  A member's last report comes from the shared store; its passes run on it (`409`). A satellite
  that is offline answers `503`.
- Nodes now say in their tunnel hello which calls they answer beyond the first tunnel's, and the
  primary never sends a node a call it did not name, since a node closes its tunnel on one it does
  not know. A node on 0.3.0-rc.1 names none, so the primary answers `409` for its janitor instead
  of breaking its tunnel. A node names them only to a primary that serves the new `tunnel-ops`
  feature, since an older primary refuses the field, and asks the primary before each hello, so a
  tunnel back before the next heartbeat after the primary was upgraded still names them. The
  primary drops names it does not know rather than refusing the hello. `/cluster/status` lists each
  tunnel's `ops`.

- Nodes page: **Add node** in the header replaces the Add a node card. It creates the node's token,
  with what the node does and an optional expiry, and shows the whole join command once, with a
  copy button and a link to running members on PostgreSQL instead. A satellite's dashboard has no
  Add node.
- Every node card has the same actions: **Info** (its facts and every component with its
  installed and latest version), **Update** (its available updates, with a count), **Housekeeping**,
  **Files**, **Drain** and **Remove**, the primary's own card included. The page-level Disk cleanup
  and Shared files cards are gone: **Housekeeping** shows a node's last janitor pass, the Full pass
  option, Dry run and Clean up now, and **Files** its roots, budgets, a browser for read and outbox
  roots, the inbox, the approvals its files wait on and the orchestrator's access, or, on a node
  without `files`, how to turn sharing on with a config snippet to copy, and who asked for each
  approval. A satellite's are reached over its tunnel; when it is offline or too old, or the node is
  another member, the buttons that cannot work are disabled and the card says why. Node cards drop
  the long runner sign-in note, which the Runners page has.
- The Updates page lists only what can be updated, across all nodes and grouped by node, each with
  its update or command and note; with nothing to update it says everything is up to date, with
  when the nodes checked, and **Check all now** (one notice for all of them). A component whose
  latest version could not be checked is named under the list, and keeps its node from being
  called up to date. Installed versions moved to each node's Info.

- Import project opens on one search, as hosted platforms do it: a single list of the repositories
  of every Git account (GitHub, GitLab, Gitea and Forgejo) and the file remotes, filtered as you
  type, the most recently changed first. Each result shows its host's icon, its name, whether it is
  private, the account, its default branch and when it last changed; chips narrow the list to one
  account or the file remotes. The arrow keys and Enter pick a result from the search box, which
  goes straight to the branch or folder and the settings, and Back returns to the search as it was.
  Each account lists on its own, so a slow or failing host holds up no other: a failure shows by the
  chips with the host's reason, a link to fix the account in Integrations and Try again. An account
  that reaches more than 100 repositories first shows its 100 most recently changed, its chip
  counting `100+`, and is searched on the daemon as you type; a failed search keeps the account
  listed and offers to search again. An SSH key or a generic host is a result that asks for the
  repository's URL. `GET /api/v1/sources/git/:account/repos` takes `limit` and `sort=recent` and
  answers `matched`, each repository carries `updatedAt` (GitHub's last push, GitLab's last
  activity, Gitea's last update), and a host's refusal reads as its message rather than its raw JSON
  body.
- The Projects page shows each project's source icon before its name (GitHub, GitLab, Gitea or
  Forgejo, plain git, SFTP, SCP, Samba or a local folder), with the source's kind in words under its
  URL, and so do a project's edit dialog, the import steps and the Write-backs tab.

- The Integrations page tells a step left to do from an error. A WhatsApp channel with no phone
  linked yet reads **Needs pairing** instead of Error, also while a pairing window moves on to a new
  QR code, and its box has **Pair**, which shows the QR code in a dialog right there. An SFTP or SCP
  remote whose host key is not pinned yet, a connected channel with no group yet and a runner pool
  whose slots are not installed on its node read **Needs setup**, with **Set up**, which opens their
  section. Both have a tone and an icon of their own, as every status tag now has an icon, so none
  reads by colour alone; a changed host key, a channel error and a failed or degraded pool stay
  **Error**. `GET /integrations`, `integrations ls` and the MCP tool report them as `needs_pairing`
  and `needs_setup`. A detail's commands show as code instead of between backticks, and nothing else
  in it is formatted. WhatsApp's status says "no phone linked yet" instead of pointing to
  `vespiary messaging pair`. In the All section, a group with nothing in it is a box in the grid with
  **Connect**, which opens Add integration at that group's kinds, each group lists its boxes by name,
  so a box no longer moves when its status changes, and on a wider screen the boxes of a group are
  all as tall as the tallest, with even spacing between the groups.

- On a busy host, the daemon's check of its SQLite locks could log that it held no lock on
  `vespiary.db` or `-shm`, and `vespiary doctor` and `GET /api/v1/status` report it, while it held
  both: it read `/proc/locks`, which other processes' locks can shift mid-read so that it misses
  one. It reads each of its own descriptors' locks from `/proc/self/fdinfo` now, which a lost lock
  still fails.

- Commit signing moved from the Security page to Integrations → Git, as a Commit signing tab beside
  the commit profiles that sign with the signer. Links to the old tab (`#/security?tab=signer`)
  open it there. The LIVE label beside the Overview's live activity is no longer underlined, so it
  no longer reads as a link; its tooltip is still there.

- The checks on the Runners page and under Integrations, Git, Checks share one list: a summary
  line such as "1 failure, 2 warnings, 4 passed", then every check with problems first, each with
  a status icon, its name and what it found, and the command its message names (`vespiary git
  accounts test …`, `sudo vespiary install runners`) as code with a copy button. Long messages
  wrap, and the list has a loading and an empty state.

- The sidebar's current page reads like a selected tab: its name and icon in the accent colour with
  the bar at its edge, without the tinted fill, in both themes; hovering it shows the same grey as
  the other entries. The Requests list, the Settings sections and the Setup wizard's steps mark
  theirs the same way, with the bar under the current one where they sit in a row on a phone.

- **Behaviour change: a passkey may do what its person's roles allow, no longer everything.** An
  owner's passkey is still an admin. Anyone else's reads what an `observer` token reads and takes
  only the actions their roles, or their own permissions, give them in chat, in the projects those
  name: `queue` queues jobs and moves, reprioritizes, parks, resumes, retries, reruns and cancels
  them, `approve` approves and denies approvals, and `request` messages the orchestrator.
  Everything else, from people, tokens, settings and integrations to nodes, runners, projects,
  signing and the audit log, is an owner's, and is refused with 403. The server decides on every
  request from the person's roles as they are now, so a role change applies to sessions already
  signed in. Existing installs stay as they were: upgrading gave every passkey to the owner. A
  passkey of an `approver`, `member` or `observer` you invited is now limited: make them an owner
  to give them everything back. In a cluster, upgrade every member before you invite anyone who is
  not an owner: a member still on an older version treats every passkey session as an admin.
- Where the dashboard and chat differ: `queue` also queues new jobs directly, where chat sends new
  work through the orchestrator. Such a job may not pin an account, a node, a parent job or
  metadata, which only an owner sets (403). A request someone who is not an owner posts has a
  priority of at most 0 and no MCP session, as in chat. They can't manage their own passkeys or
  sessions, or add a passkey for a new device, without an owner's invite.
- `GET /api/v1/people` and `GET /api/v1/people/:id` give chat identities (phone numbers and account
  ids) to an admin only, as MCP's `list_people` does; anyone else, an `observer` token included, gets
  `platforms` instead of `identities`.
- The dashboard follows: the sidebar leaves out Runners, Updates, Integrations, People, Settings,
  Security and the setup wizard for anyone but an owner, and a link to one of them shows that they
  have no access. Queue, approval and request buttons they may not use are disabled, with the reason
  in a tooltip; an owner's actions on the pages they do see (clearing the queue, deleting jobs,
  editing projects, draining nodes, the orchestrators' controls and pane) are not shown.
  `GET /api/v1/auth/state` returns the signed-in person's `user.rights` (`admin`, `actions`,
  `projects`), and the API reference marks the routes a session may call with an action
  (**may queue**, **may approve**, **may request**). The People page's "Every passkey is an admin"
  notice now says what roles let a passkey do. The Queue job dialog offers only the projects the
  person may queue in.
- There is always an owner: Vespiary refuses to take the role from the last one, or to remove them,
  from the dashboard, chat and the CLI. The dashboard also refuses any change that would leave no
  owner with a passkey (removing or moving their last one, or taking the role from the only owner
  who has one); chat, an admin MCP client, `vespiary auth` and `vespiary people` still may.
- An MCP client signed in through OAuth by someone who is not an owner gets the `observer` role
  only; the consent page offers nothing else. A client keeps more than `observer` only while whoever
  authorized it is an owner: at its next refresh, within the hour, it drops to `observer` once they
  no longer are, and is signed out once they are removed from People. Clients authorized before this
  version keep their role until removed. A passkey a cluster member on an older version stored without a person signs in read
  only until a member's next start gives it to the owner.

- System packages from Vespiary: `sudo vespiary install system-updates` (off by default,
  `--remove` takes it out) installs a root helper, a oneshot unit and a polkit rule that lets only
  the daemon's user start only that unit, with no sudoers entry or setuid binary. The Updates page
  and `vespiary updates ls` then list the installed packages on a fixed allowlist of Vespiary's own
  dependencies (git, tmux, bubblewrap, gh, glab, the OpenSSH client, ca-certificates, uidmap,
  polkitd, libatomic1) that apt has newer versions of, with **Apply** (`vespiary updates apply
  system`). Each run files an `updates.system` approval naming every package and version; once
  approved, the node drains, waits for all its jobs and the helper runs `apt-get update` and
  `apt-get install --only-upgrade --no-remove`, with no prompts, a lock wait and time limits, its
  output in the journal. apt may install or upgrade the dependencies a new version needs, but never
  removes a package. The helper reads only a request file it checks (owner, mode, no links, no other
  fields, only allowlisted and installed packages), and the daemon removes it after each run.
  Satellites run their own helper, handed the request by the primary once approved. Elsewhere than
  apt, and in containers, the commands are shown as before. Doctor's `system updates` check shows
  the helper and its last run, and warns while agent jobs run as the daemon's user, which could start
  the helper without an approval ([updates](docs/updates.md#system-packages),
  [security](docs/security.md#system-package-upgrades)).

- A person whose permissions limit them to some projects reads only those on the dashboard too, as
  in chat: the queue and the job history (their totals, filters and queue positions included), job
  pages with their logs, output, live log, result, usage and load, approvals, usage and cost, the
  Overview's counters and activity, Projects with their file remotes and write-backs, the executor's
  running jobs and the live event stream. A job, project or approval outside them answers 404, so
  its title and even its id are not confirmed, and so do the queue and approval actions on one. Of
  requests they read only their own, since requests belong to no project and the orchestrator's
  answers may mention any; a request posted from the dashboard now records its person, so the
  orchestrator checks their permissions on the work it queues for it, as it does for chat. What
  covers every project is refused to them (403): the Orchestrator page and its board, the daily
  brief, housekeeping reports, `/metrics`, the git overview and project mappings, integrations and
  people. MCP reads every project, so their session can't call `/mcp` and they can't connect an MCP
  client with OAuth; a client they connected before they were limited stops at its next token
  refresh. Their open event stream ends once their permissions change, and the browser reconnects
  under the new ones. Owners and anyone whose permissions name no project read everything, as
  before. The API reference says which reads are cut to a person's projects and which are refused
  ([security](docs/security.md#the-dashboard)).

## 0.3.0-rc.2 (2026-12-18)

The second pre-release of 0.3.0. It fixes a data-loss bug in 0.3.0-rc.1: the daemon could lose its
SQLite locks, so another program opening `vespiary.db` could damage it or lose its newest writes.
Upgrade an rc.1 node as [bare-metal.md](docs/deployment/bare-metal.md#upgrades) says (stop the daemon
before copying the database), and back up with `vespiary backup` from then on.

- MLX jobs can run now: a Mac can have the `agents` capability, which was Linux-only, so no node
  could take an `mlx` job. It is off unless the Mac's config or an admin turns it on
  (`init --join ... --capabilities agents`, `vespiary nodes capabilities <id> --enable agents`). A
  Mac leases local-model jobs only (`ollama` and `mlx`), which the primary enforces by the platform
  the node's token first joined with, whatever the node asks for later: a join through that token
  that reports another platform is refused and audited (`cluster.join.refused`), even after
  `nodes rm`. It runs them detached as the daemon's user, with no agent user, systemd unit or cgroup
  accounting, so such a job can act as the node ([security](docs/security.md#agent-user)).
  `init --join` on a Mac offers `agents` without preselecting it, and only OpenCode among the agent
  CLIs; doctor and `GET /providers` don't ask a Mac for other providers' logins. No MLX job has run
  on a real Mac yet ([local models](docs/providers.md#local-models-ollama-and-mlx)).
- Grok: a run that ran out of turns, was blocked or stopped by a hook, or ended with a stop reason
  Vespiary doesn't know now fails the job instead of passing, and a failed run's spend counts. Older
  builds' PascalCase stop reasons (`EndTurn`) read as their snake_case names. Checked against the
  npm build 1.0.112's own guide; Grok Build 2 (2.x), which `--method native` installs, is
  unverified.
- Guided sign-in: a Claude code pasted before Claude Code drew its input field could be lost. The
  link still shows at once, but the code box, and `accounts login`'s paste prompt, wait until the
  CLI asks for the code. Sign-ins and orchestrators now each paste through a tmux buffer of their
  own, so two pasting at the same time can't swap texts.
- `orchestrator.statusLine` (default `true`): set it to `false` to keep your own Claude Code status
  line in the orchestrator's session; its usage windows then come from jobs and headless turns
  only.

- The Runners page treats every runner kind alike, and adds (**Add pool**) and configures
  (**Configure**) pools of any kind with the options of `vespiary runners add|set`, GitHub Actions
  pools included: scope, group, labels, work folder, limits, the public, internal, persistent and
  classic-token opt-ins, and a git account or an App or token of their own. Removing a pool there
  can delete its stored secret too. Each kind now says how its pools behave (what ends live work,
  what a removal or a shrink costs), `GET /api/v1/runners` lists that under `kinds`, and the API,
  the CLI and the dashboard confirm the same things in the same words. A pool of a kind this
  Vespiary does not know, added by a newer member of the cluster, is listed and can be removed once
  stopped, instead of failing every list. The Integrations page's CI section sends you to the
  Runners page to add GitHub Actions pools, and the pool form links back to Integrations for the
  git accounts and the credential test. `runner_peers` names only sessions that can read a message,
  no longer GitHub Actions runners or pools with MCP off.
- A runner pool option set to `null` (`--option key=` in the CLI) takes its default again, so a
  GitHub pool's memory and CPU limits can be cleared. A pool's label must be one word, as the
  vendor gets it as a flag: one with a space was stored, then refused by every reconcile.
  `vespiary runners set` and the dashboard send a new secret before the other changes, so a secret
  the server refuses leaves the pool as it was, and say when a running Claude pool keeps its old
  environment secret until the orchestrator restarts.

- Runner units no longer have systemd read, as root, files the daemon or the Claude orchestrator
  writes, which a compromised daemon could point at another root-only file. Root's new
  `runner-credential` takes each Claude slot's single-use work order into a root-only spool and
  reads the orchestrator's environment secret as the daemon, never following a link or waiting on a
  FIFO; root's new `codex-credential` reads a Codex instance's MCP token the same way and passes its
  line, and nothing else, to systemd from `/run/vespiary-codex`. Each accepts only a regular,
  single-link 0600 file of its writer inside a directory it checked belongs to that writer, and
  copies at most the size it checked. The daemon's flags reach the vendor binaries through
  `runner-run` and `codex-run`, as the units' users, where an `EnvironmentFile=` also gave them to
  the Claude units' root commands, and the Claude slots' session reset reads the daemon's
  `reset.env` as the daemon. GitHub's `slot-credential` shares these checks, and now checks the
  daemon's directory against the daemon user named at install. A new Claude environment secret
  takes effect when the orchestrator restarts (`vespiary runners restart <pool>`; sessions keep
  running). Rerun `sudo vespiary install runners` (and `--kind github`, `--kind codex`) for the new
  units and scripts; `vespiary runners doctor` flags units and scripts installed before. No unit
  uses the `%d` specifier any more, so the Claude units load on systemd 250, the oldest the install
  accepts, where 0.2.0's failed to load.

- `vespiary init` no longer calls file sharing "coming soon" when it asks a joining node's
  capabilities (`--capabilities agents,runners,files`).

- Writing a job's changes back to a file project no longer follows a link on a Samba share out of
  the project's folder: Samba follows links itself, so every part of every path a write touches is
  looked up with smbclient's `readlink` first, and a link stops the write as a conflict. A file
  smbclient may not read is left out of the snapshot and never written over. Changed files are
  written over in place, so they keep their owner, group, mode, ACLs and hard links, where they
  used to become a new file of the login user's (on Samba a 0600 file became 0744). A project's
  writes are applied one at a time across a cluster's members too. The Write-backs tab lists every
  file of a write, and the approval points there past its first 20; a long project folder no longer
  breaks the approval's Markdown; and a write back whose list a chat announcement cuts can be
  denied from chat but approved only on the dashboard or with `vespiary approvals approve`.

- MCP for your own agents and chat apps: Claude Code, Claude Desktop, claude.ai, Codex, Cursor and
  other MCP clients can now query and steer Vespiary ([mcp.md](docs/mcp.md)). A new `operator`
  role sits between `observer` and `admin`: it queues, cancels, retries, reruns, reorders and
  clears jobs, deletes finished ones, posts, answers and closes requests, denies and withdraws
  approvals, drains nodes, turns their capabilities off and stops or drains runner pools, but never
  approves anything, never touches settings, accounts or secrets, and never turns a capability on
  or starts a runner pool. New tools read jobs in every state, a node, the orchestrators, provider
  accounts, usage windows, git accounts and profiles, versions and updates, and (admins) the audit
  log; `vespiary://status` and `vespiary://nodes` resources and the `triage_queue` and
  `pending_approvals` prompts come with them. Starting, stopping, restarting and nudging an orchestrator are not on MCP yet: use
  `vespiary orchestrators` or the REST API. Every tool now declares whether it reads, changes or
  destroys and whether it reaches outside Vespiary. The orchestrator, agents and runners see the
  same tools, descriptions and arguments as before, apart from those hints.
- Jobs a person's MCP client queues or reruns while a remote runner's request is open wait for a
  `runner.job` approval, as the orchestrator's do, whatever the client's role: an `admin` client's
  jobs used to go straight in. No MCP client can release a held job any more (`queue_resume`,
  `job_retry` and `job_rerun` from an admin did): do it on the dashboard or with the CLI.
- Destructive MCP tools called by an `operator` or `admin` client are confirmed first: a client
  that supports elicitation asks its person in a form, any other gets an approval to complete and
  calls again with the same arguments and `approval_ref`. An admin's `queue_clear` now waits for
  that too, where it used to act at once. The client vouches for that form, not the server
  ([mcp.md](docs/mcp.md#what-a-confirmation-proves)), so no MCP client approves anything, whatever
  its role: `approval_deny` denies an approval and `approval_cancel` withdraws one, and a person
  approves in chat, the dashboard or the CLI. Changes, confirmations, sessions and sign-ins are
  audited with the client's name and, for OAuth clients, its id.
- The gate denies `vespiary mcp serve` to Vespiary's own agents, as it denies the admin socket the
  relay talks to, and asks before `vespiary mcp clients rm`.
- OAuth 2.1 for `/mcp`: protected resource and authorization server metadata, dynamic client
  registration, a consent page behind the dashboard's passkey session where you pick the role
  (never `admin` by default), PKCE, rotating refresh tokens and revocation, so claude.ai
  connectors can connect. Tokens issued this way work on `/mcp` only, and a client's session and
  requests outlive its hourly token refresh. A code or refresh token used twice revokes every token
  of that sign-in, a loopback redirect URI matches on any port, and expired state is swept hourly.
  A request the consent page cannot answer is shown there, never sent back to the client before
  you approve. `vespiary mcp clients ls|rm` lists and removes the clients.
- `vespiary mcp serve --stdio [--role operator|observer|admin]`: a local MCP server for clients
  that only start one, relaying to the daemon over its unix socket as an `operator` unless you ask
  for another role (or to `--url` with a token), with confirmations passed through.
- `docs/mcp.md` has connection guides per client, the roles, confirmations and what they prove,
  OAuth, stdio and network notes, and a tool reference generated from the tools
  (`node --run docs:mcp`); a test fails when it is stale. `vespiary mcp tools --json` prints each
  tool's input schema, as the role asked for sees it.
- The REST API has a reference generated from the code. Every route has an entry with the zod
  schemas it checks requests against and the roles its guard lets through, and
  `docs/api/openapi.json` is the OpenAPI 3.1 document built from them (`node --run docs:api`). The
  daemon serves the reference, rendered by a pinned and vendored Redoc, at `/api/docs` to a
  dashboard session, and the document at `/api/docs/openapi.json` to any read role; that page alone
  allows Redoc's styles by a per-response nonce, its telemetry is off, and it loads nothing from
  other sites. Tests fail when a route has no entry, when an entry leaves out a role its guard lets
  through or names one it refuses, when the route or the service behind it checks a request with a
  schema its entry does not name, when an entry names one nothing checks with, or when the committed
  document is out of date. The [REST API page](docs/api.md) now has the conventions, tested examples
  and a route table per section generated from the same entries.
- The docs are grouped into Getting started, Guides, Reference, Deployment, Security and
  Contributing, and every page follows one template
  ([Writing the docs](docs/contributing/documentation.md)). `node --run docs:build` builds them,
  with the API reference, into a static site, which a new workflow publishes to GitHub Pages from
  `main`. CI lints the Markdown (`node --run lint:md`, with markdownlint) and builds the site on
  every pull request, offline; the docs tests also check that every page is in the index once, that
  each `vespiary` command and flag in an example exists where it stands (through
  `vespiary integrations add` to the command it hands off to), and that each `curl` example of the
  API page reaches a route with a body its schema takes.
- [providers.md](docs/providers.md) showed `vespiary --url ... accounts login`, which the CLI
  refuses: `--url` and `--token` go after the command.

- The release builds the arm64 image on an arm64 runner instead of under QEMU on an amd64 one,
  where `npm ci` once crashed the 0.3.0-rc.1 build with SIGILL. Each platform's image is pushed by
  digest with its provenance and SBOM, then joined into the one tagged, attested multi-platform
  image as before.
- The option to give jobs gh or glab, in a project's Git settings (Integrations → Git →
  Repositories) and in the Git import, follows the account picked: **Give jobs gh** for a GitHub
  App, **Give jobs glab** for a GitLab token or OAuth account, and off for any other account, with
  the reason and what to do: connect another account, grant what the account's last test found
  missing, or test it. Picking an account that gives jobs another CLI, or none, clears the tick,
  and the Repositories tab and `git map ls` mark a project whose account can't as `gh/glab off`,
  with the reason. The API and the CLI refuse `tools` with the reason on `git map set` and now on
  `projects import` too, which mapped a personal access token with gh/glab on (its jobs then ran
  without them). They also refuse a project without a remote repository, an account of another
  host, an account whose last test found it without the App's Pull requests permission or the
  token's `api` scope, and a GitLab OAuth account until a test has read its scopes (a device
  sign-in has no `api` unless `--scope` asks for it); account tests now read an OAuth token's
  scopes from GitLab's `/oauth/token/info`. Jobs apply the same rule. `GET /api/v1/git`,
  `/git/accounts` and `/sources/git` give each account's `jobTools`, and each project row its
  own, which `git accounts ls` and `projects repos` show in a `tools` column.

- The Integrations page shows each integration as a box with its kind's icon on top, its name, what
  it is, and its status and category as tags; statuses read **Connected**, **Error**, **Not tested**
  and **Disabled**, a failing one's whole reason shows, and the actions stay on the box. Add
  integration offers every kind as the same box, with how many of it are connected. The icons are
  brand marks from Simple Icons 16.41.0 whose data names no license for them but its own CC0 (they
  remain their owners' trademarks), vendored as a few paths with `scripts/vendor-simple-icons.mjs`
  along with each mark's source and brand guidelines; the other kinds (OpenAI Codex, Grok, MLX,
  Slack, SFTP, SCP, Samba and other git hosts) get the dashboard's own icons, a different one each
  ([dashboard](docs/dashboard.md#integrations)).

- The Approvals page is laid out for deciding: pending approvals come soonest-to-expire first, each
  with its kind (Vespiary's own in words, any other as code, exactly as the requester named it, so
  it cannot pass for one of Vespiary's), who asked (the orchestrator, an agent, a token, an MCP
  client, Vespiary), whether the summary is Vespiary's wording, Vespiary's wording around names the
  requester chose, or the requester's own, what approving does in a sentence tinted by what it can
  break (a write back that deletes files, a queue clear and an MCP tool call are red), the project,
  job and node it concerns, and a deadline that turns amber within the hour and red within 15
  minutes. A write back lists every file from the write itself, deletes first, in a box that
  scrolls, where the summary stops after 20. Approve asks first and restates what it does; Deny does
  not. The History tab is a table of who asked, who decided, how (dashboard, CLI, MCP, chat
  platform) and when, filtered by decision and by text, and `#/approvals?ref=<ref>` shows one
  approval, pending or decided. A job's page says which approvals it waits for, the Overview's
  approvals tile when the next one expires, the activity feed who decided and when one expired (it
  showed the raw event type), and the Projects page's tabs are links (`#/projects?view=writes`).

- The person form asks for chat identities only on platforms that have a chat channel, enabled or
  not. An identity on another platform, saved or typed before the channels loaded, stays marked
  "no channel" and can only be removed. With no channel at all, the form and the setup wizard's
  People step link to the chat setup instead of showing empty fields and the `/link CODE` hint.
  `vespiary people add --identity` and `people link` warn about an identity on a platform without
  a channel.
- A toast's message sits centered beside its close button, with even padding, and a long path wraps
  instead of running out of the box. Chip lists (identities, labels) lost the browser's list indent.

- Status badges show their detail in a tooltip instead of a line under them, so table cells stay
  one line: a git profile's or account's last check, why an agent CLI wasn't found, why a branch
  wasn't pushed, a Codex instance's sign-in error and why a node is asleep. Such a badge has a
  dotted underline and opens its tooltip on hover, keyboard focus or a tap; Escape or a tap
  elsewhere closes it, and screen readers read the detail as the badge's description. Details that
  are the point stay under their badge: the Git checks list, an update's note on how to update, and
  what is wrong with an installed agent CLI or a local runtime.

- Sign-ins show their link as a QR code too, to open it on a phone: the dashboard's Sign in for
  Claude, Codex and Grok accounts and its git device sign-in, and `accounts login --qr`,
  `git accounts login --qr` and `integrations login --qr` in the terminal (drawn only on a terminal
  wide enough for it, and Claude's long link needs about 85 columns). The daemon draws it with the
  encoder WhatsApp pairing uses, at `GET /login-sessions/:id/qr` and `GET /git/device/:id/qr`: only
  for whoever started the sign-in, never cached, and only for an https link on the vendor's own
  hosts, or exactly a git account's own host and port. A host that gives the link with the code in
  it (`verification_uri_complete`, as GitLab does) gets that link drawn. The link and the code stay
  on screen as text.

- The Orchestrators page has a tab per orchestrator instead of a table with a highlighted row. Each
  tab names its orchestrator with the state in words (working, idle, usage limit, needs login or
  disabled), and its panel holds all of it: state, holds, tokens today and usage limits, start,
  restart, stop and nudge, provider and model, remove, its own part of the board and its pane.
  "Add orchestrator" sits at the end of the tab row, and how work is shared is a note under it once
  there are several. A row with more tabs than fit scrolls the open one into view and shades the
  ends it scrolls past. The open tab is in the URL (`#/orchestrator/<id>`), so reloads and links
  land on it, and the Overview's Open goes to `main`'s. Moving between tabs, by click or arrow key,
  leaves focus on the tab instead of moving it to the page heading; the arrow keys on the
  Integrations page's tabs do too. `GET /board` also returns each orchestrator's section of the
  board with when it last wrote it (`sections`), empty when the board was written whole.

- Chat channel cards show only the actions that apply to the channel's platform and state, with the
  next step as the main button and a line on what it does: **Pair** for a WhatsApp number that is
  not linked (it stays while a pairing window moves on to a new QR code), **Re-pair** once WhatsApp
  or an admin logged it out, **Pick group** once it is connected, **Edit token** when the platform
  refused the token or one is missing, and **Connect**, **Reconnect** or **Enable** when it is
  down. **Unlink** needs a phone linked, Telegram, Discord and Slack never offer pairing or
  **Unlink**, and **Test message** needs a connected channel with a group. The API refuses the same
  actions and says what to do first, which the CLI prints: `groups`, `members` and `test` answer 409
  for a channel that is disabled, not paired or disconnected and 503 while it connects or after an
  error, `test` without a group 409 (it was 400), `pair` on a channel with a phone linked 409,
  `logout` on one without 409, and `pair` or `logout` on a token platform 400, even when it is
  disabled. A channel's status has `linked` (WhatsApp) and a `reason`: `pairing`, `logged_out` or
  `credentials`. A WhatsApp number that is logged out no longer shows its old account. The setup
  wizard lists groups only once a new channel connects, says when one it is waiting for stays
  stopped, skips pairing and the group for a channel saved disabled or when pairing is put off,
  and says a channel is set up only once its group is picked.

- The Overview's Live activity card is a timeline: the time on the left, a marker on a vertical
  line and what happened on the right, each kind of event with an icon and a colour of its own, and
  each entry linked to its job, request, approval, node or orchestrator. A job's consecutive events
  fold into one entry with its progression (`queued → started → finished`), every event behind its
  details, which also hold any text that two lines cut off. The feed now lists cancelled and
  requeued jobs too, with who cancelled, resumed or retried one, and tells nodes going down and
  coming back, and the orchestrator pausing on its usage limit and resuming, from other alerts.
  Beside the title, a dot pulses while the event stream is live, and stands still and says
  Reconnecting… or Offline, as the sidebar does, when it isn't. The job page's Timeline card uses
  the same timeline.

- The focused tab of the Security page, and of every tab list, showed its focus ring as two bars at
  its sides, since the scrolling list cut the rest off. The ring is now drawn inside the tab, whole,
  in each theme's focus colour.

- Passkeys and invites belong to people, and moved from the Security page to People: each person's
  card lists their passkeys, when each was last used and their open invites, with Edit (rename, or
  move to another person) and remove, Add a passkey here on your own card, and Invite. Invite a
  person picks someone listed or adds someone new with a name and roles, and the link's passkey is
  theirs; it still works once, expires, is shown once, is audited and needs an admin. Removing a
  person removes their passkeys, those passkeys' sessions and their open invites. The dashboard
  still refuses to remove the last passkey, and now the person who holds every passkey left too.
  Every passkey still signs in as an admin, whatever its person's roles, which the People page,
  the invite and [security](docs/security.md#the-dashboard) now say. The Security page keeps
  Sessions, API tokens, Command gate, Commit signing and Audit log, links to People, and sends its
  old Passkeys and Invites tabs there; People is at `#/people`, and `#/messaging` goes there.
- First-run setup asks who you are once the setup code is right, and makes the first passkey the
  owner's: an owner `vespiary init` added, or a new owner with your name and, on a platform that
  already has a chat channel, your chat account, added in the same step. A chat account someone
  else has is refused before your device makes the passkey.
  `POST /auth/setup/check` returns the owners and those platforms, and
  `POST /auth/register/options` takes `person`: needed with a setup code, an id or name from a
  signed-in session (the caller's own person by default), refused with an invite.
- Two browsers registering the first passkey with the same setup code at once could both get in
  on PostgreSQL. Only one transaction can now close setup, and the other is refused.
- Upgrading gives every passkey and open invite to the first person with the owner role, or to an
  owner named after the first passkey when nobody has the role, so check whose they are with
  `vespiary auth passkeys` and fix them with `vespiary auth move <id> <person>` or the passkey's
  Edit. Nothing is removed. During a rolling upgrade of a cluster, the passkeys and invites a member
  still on an older version stores have no person: the next start of any member gives them to the
  owner too.
- `POST /auth/invites` takes `person`, a person's id or name or `{ name, roles }` to add one, and
  `label` became optional; `vespiary auth invite` needs `--person`. New:
  `vespiary people invite <name>` (`--role` adds them first), `vespiary people passkeys <name>`,
  `vespiary auth rename`, `vespiary auth move` and `PATCH /auth/passkeys/:id`. Passkeys, invites
  and sessions list their person, and `GET /auth/state` the signed-in person. A new invite returns
  its `idHash`, which its creation and withdrawal are audited under, with its person; renaming or
  moving a passkey audits its old name and person too, since the log names dashboard users by
  passkey.

- The daemon held no SQLite locks on its own database on every node with an agent user, from the
  executor's start on: closing the home to the agent's group opened `vespiary.db`, `-wal` and
  `-shm` to change their mode and closed them again, and closing any descriptor drops every POSIX
  lock the process holds on that file. Another program that opened the database then took it for
  unused: `sqlite3` deleted `-wal` and `-shm` on exit while the daemon kept writing to them, so
  what it wrote after that was lost unless it stopped cleanly, and in a field report
  `sqlite3 -readonly` killed the daemon with `SIGBUS`, most likely by rebuilding `-shm` under it. The executor leaves the store's files alone
  now, and the store makes all three owner-only by path when it opens them. On Linux the daemon
  checks at start and every minute that it still holds its locks and that no file of the database
  was deleted under it, logs an error when not, and reports both in `GET /api/v1/status`
  (`store.files`) and in `vespiary doctor` (`store files`); only a restart mends either
  ([architecture](docs/architecture.md#the-store)). When the daemon does not answer,
  `vespiary doctor` no longer opens a SQLite store to check it, since the daemon may still be
  running.
- `vespiary backup <file>` (`GET /api/v1/backup`, admin) copies the SQLite store through the
  daemon's own connection (`VACUUM INTO`), checks the copy with `PRAGMA quick_check`, and writes it
  atomically with mode 0600. It refuses to replace a file without `--force`, makes one copy at a
  time, and audits each (`store.backup`); a PostgreSQL store refuses it for `pg_dump`. No other
  program may open a live `vespiary.db`: the backup and upgrade steps no longer use
  `sqlite3 vespiary.db ".backup ..."`, and say how to restore a copy and how to copy the database
  of a daemon of 0.3.0-rc.1 or earlier, which has no backup route, before upgrading it: stopped
  cleanly first ([bare-metal](docs/deployment/bare-metal.md#backups)).
- `utempter: pututline: Permission denied` in the journal when the orchestrator's tmux session
  starts is harmless, and documented: `NoNewPrivileges=yes` keeps tmux's utmp helper from its
  group, so the session is only missing from `who`
  ([bare-metal](docs/deployment/bare-metal.md#the-service)).

- Coder Azure VM template: the data disk has no host cache (`caching = "None"`, was `ReadWrite`).
  Azure refuses a host cache on disks over 4095 GB, so the largest data disk the template offers,
  4096 GiB, failed to attach and its workspace to start. Azure also supports `ReadWrite` only for
  programs that write their cached data out themselves, and warns that others can lose data if the
  VM crashes: Vespiary syncs its store, `config.yaml` and `master.key`, but not job output, logs or
  agent CLI state. Writes, and reads the VM's page cache misses, now go to the disk at its own
  limits; the host cache started empty on every start anyway.
  [Stopping a workspace](docs/deployment/coder.md#stopping-a-workspace) says what a stop keeps and
  how to stop cleanly. A stop detaches the disk from the VM while it still runs, then deletes the
  VM, which the `azurerm` provider does without shutting it down since 4.26 (5.0 removed
  `features.virtual_machine.graceful_shutdown`), and Coder doesn't document running stop scripts
  before Terraform, so nothing in the VM gets to stop Vespiary first: drain the node, stop the
  orchestrators, then run `sudo systemctl stop vespiary.socket vespiary && sync`.
- Coder Azure VM template: cloud-init's users get integer uids. A string uid, deprecated since
  cloud-init 22.3, left `cloud-init status` at `degraded done`.
- Upgrading a cluster: the docs said to keep every node on the same minor version and also to
  upgrade the primary first. [Bare metal](docs/deployment/bare-metal.md#several-nodes) and
  [Coder](docs/deployment/coder.md#upgrades) now describe the rolling upgrade: drain the
  satellites, upgrade the primary (with members, stop them all first, since an older member doesn't
  check the schema the first upgraded one migrates), then each satellite, and undrain it. A newer
  primary takes everything an older satellite sends, since every field added to the satellites'
  calls is optional, while an older primary refuses fields it doesn't know; the join, the heartbeats
  and the tunnel check no version. Drains are stored, so they survive the primary's restart. On
  Coder, pin `vespiary_version` (or the Docker template's `image`) in a cluster: on Azure, `latest`
  upgrades a satellite that restarts before its primary.

- `vespiary git profiles check` said "no account on a known host to check the key against" for a
  profile with no account, such as the `default` profile made from the commit signer's settings, and
  doctor warned. It now checks such a profile against GitHub's public listing of a user's signing
  keys, with no token: the profile's new GitHub user (`git profiles add|set --github-user`, cleared
  with `--no-github-user`, a column of `git profiles ls` and a field in the dashboard's profile
  form), else the user a noreply email (`<id>+<login>@users.noreply.github.com`) names, found by its
  id so a renamed user is still found. A profile whose account is a GitHub App is checked the same
  way on the App's host; one whose account is on GitLab or Gitea is checked there as before, and the
  check says it left the GitHub user aside. The answer is `verified`, `key not on that account` or
  `can't check`; a profile that names no user to check is `info`, in the check and in doctor, and
  says that the check is optional and what would enable it, as does a host that lists keys only to
  signed-in users. The warnings older checks stored are dropped on upgrade. A listing that has the
  key is reused for 10 minutes, a spent rate limit stops lookups until GitHub's reset and the check
  says until when, and a host that does not answer is a warning instead of a failure
  ([cli](docs/cli.md#git)).

- `vespiary doctor` holds a node only to the roles it fills there: a satellite never runs the
  orchestrator, and a node with capacity 0 runs no jobs. On a satellite the orchestrator check is
  skipped, and the orchestrator's CLI no longer fails when it is missing or disabled there. A
  logged-out CLI warns only where it is the orchestrator, swarm or reviewer provider on that node,
  and otherwise reads "not needed on this node", as on a primary with capacity 0: a satellite whose
  jobs run Codex no longer warns about a logged-out Claude Code as "the orchestrator provider". A
  primary that runs no jobs no longer fails without the swarm's or reviewer's CLI, and the Codex
  sandbox check counts Codex only where it fills a role.
- Every view of a node's capacity shows the limit that node applies and where it comes from: its own
  `cluster.capacity`, else `swarm.maxConcurrentJobs` from the settings it reads, less the runner
  slots running there, or 0 without the `agents` capability. `vespiary doctor` said
  "swarm up to 3 jobs at a time" from `swarm.maxConcurrentJobs` on a satellite joined with
  `--capacity 2`; it now takes the executor's limit and says `2 (cluster.capacity)`, and that
  `swarm.maxConcurrentJobs` does not apply there. `vespiary nodes ls`, `vespiary executor`,
  `vespiary providers`, MCP's `nodes_list` and the dashboard's node cards read the same
  `2 (cluster.capacity)`, `3 (swarm.maxConcurrentJobs)` or `0 (swarm.maxConcurrentJobs, paused)`
  where they showed the configured number, a dash or "settings default". `GET /cluster/status` and `GET /providers` give
  each node's `jobCapacity`, and `GET /executor` its own. A satellite reads its own settings, not
  the primary's, so it now reports its limit in its heartbeat; the primary shows an older
  satellite's limit only when its `cluster.capacity` is set, and a node an admin switched `agents`
  off for as 0 at once ([cluster](docs/cluster.md#capacity)).
- `vespiary doctor` checks with what the daemon runs with, not its own shell's environment. In a
  Coder VM, the terminal's `vespiary` ran the CLI without `vespiary.service`'s `PATH` or
  `VESPIARY_AGENT_USER`, so doctor reported Claude Code and Codex "not installed" (they are in
  `/home/vespiary/.local/bin`) and the home's 0710 as "want 700", which is right only without an
  agent user. Doctor now asks the daemon over its unix socket for its user, `PATH`, agent user, home
  and cluster settings (`GET /api/v1/environment`, new, answered only over the socket) and probes
  git, tmux, bubblewrap, the GPU and the permissions with them, and takes the agent CLIs from the
  daemon's own detection (`GET /api/v1/providers`, whose `node` now gives its `platform` too). It
  uses this shell's environment when no daemon answers, over `--url` and with an older daemon, and
  a new `environment` check says which it used and why. The Azure VM template's shell function now
  passes the unit's `PATH` and agent user, and its bootstrap writes `executor.agentUser` to
  `config.yaml`, so any CLI there reads it; a workspace gets both once it is updated to this
  template version, since Coder starts a workspace on the version it was built with.

## 0.3.0-rc.1 (2026-12-18)

A pre-release of 0.3.0, for trying the changes since 0.2.0 before the final release.

Known issue: writing a job's changes back to a Samba project can still follow a symlinked folder on the share out of the project root (SFTP and SCP are fixed). Keep Samba projects read-only, or approve their write-backs only for shares without symlinks, until the fix lands.

- `vespiary install runners` and `runners doctor` now ask for systemd 251, not 250: the Claude
  units' `%d` specifier came in 251, so on a systemd 250 host they installed and then failed to
  load.
- Import a project from a connected Git account, as hosted platforms do: the Projects page's Import
  project dialog, `vespiary projects repos|branches` and `vespiary projects import git:<account>
  <repo>` list the repositories a GitHub (token, OAuth or App), GitLab or Gitea account reaches,
  with search and each repository's branches, and create the project mapped to that account
  (`GET /api/v1/sources/git/...`, `POST /api/v1/projects/import`). SSH keys and generic hosts take
  a URL, and `git ls-remote` lists its branches. Removing a project now removes its git mapping
  too, so the account is no longer counted as in use.
- Projects can come from SFTP servers, SCP servers and Samba shares. `vespiary projects sources
  add|update|pin|test|browse|rm`, `/api/v1/sources/remotes` and the Projects page's File remotes tab
  manage the remotes; `vespiary projects import <remote> <folder>` and the dashboard's Import
  project dialog, which browses the remote's folders, create a project from one. Before a job, the
  executor pulls the folder into a git snapshot (`repos/<project>`, branch `vespiary/source`), so
  jobs, diffs and retries work as for git projects; `vespiary projects pull` and `POST
  /api/v1/projects/:id/pull` pull now. A job's changes go back only through a `source.write`
  approval, and a file changed on the remote since the snapshot, a link where the job writes or a
  name that differs only by case stops the write as a conflict, with an alert (`vespiary projects
  writes`, the Projects page's Write-backs tab, `GET /api/v1/sources/writes`). A replaced file keeps
  its mode, and a project's writes are applied one at a time. `vespiary projects snapshot` shows the
  last pull, and `vespiary projects set <name> maxAge|exclude|sync.<field>` and the edit form change
  the sync options. SSH remotes need an admin to pin their host key first; a changed key raises
  `integration.host_key_changed`. Samba is SMB3 and encrypted unless an admin lowers a remote to
  signing ([security](docs/security.md#file-remotes)). This uses OpenSSH's `sftp`, `scp` and
  `ssh-keyscan` and Samba's `smbclient` from the node, no new dependency. Jobs of file projects
  never go to satellites, which hold no credentials.
- An Integrations page (`#/integrations`) and `vespiary integrations` list everything Vespiary
  connects to in one place: provider accounts and the local model runtimes in use, git accounts,
  SFTP, SCP and Samba remotes, GitHub Actions runner pools and chat channels, each with its status
  (`ok`, `failing`, `untested`, `disabled`) and what uses it. Each section of the page is its
  group's own management, and Add integration opens the chosen kind's form;
  `vespiary integrations add|login|repos|pin` hand off to the group commands. `integrations test`
  runs the group's own test and keeps its outcome, and `integrations rm` is refused while something
  uses the integration unless `--force` detaches what can be detached (`/api/v1/integrations`, and
  the read-only MCP tool `list_integrations`). An integration is named by its id, its name, or its
  kind and name where names repeat (`agent:codex/default`); a name that fits several is refused,
  never guessed. A kept test stops counting once what it checked changes. Accounts and Git moved
  into the page, and their old links open it; Messaging & people is now People, with chat channels
  under Integrations → Chat. Runner pools stay visible to admins only.
- Signing a device sign-in git account in again (`vespiary git accounts login`, the dashboard's
  Sign in with a code) without a client secret kept no client secret at all, so a GitHub App token
  could not be refreshed and the account failed once the token expired after eight hours. The
  account now keeps the client secret it had unless the sign-in gives another.
- The dashboard's notices, item cards, key-value lists, table row actions, filter rows, pagers, log
  views, copyable values, fieldsets and form buttons are shared components now, with the same roles,
  labels and layout on every page. Along the way, log views and an approval's details are named
  regions that can be scrolled from the keyboard, the audit log's filters are a labelled search
  form, and the fleet table's Remove button has the height of the other row actions.
- In the dark theme, the button that confirms a destructive action had white text on light red
  (2.3:1) and now has dark text; toasts no longer take their list items out of the list with a
  live-region role; and the last row of a table with row headers no longer draws a second line under
  its first column.
- Each shared dashboard component has a story in a Storybook catalog (`node --run storybook`, for
  development only: the dashboard still has no build step). CI renders every story in light and
  dark, at a phone and a desktop width, and fails on an axe violation.

## 0.2.0 (2026-12-17)

The first published release.

- GitHub Actions runner pools can register with a GitHub App or token
  [git account](docs/cli.md#git) instead of a credential of their own (`vespiary runners add|set
  github --account <label>`, `--account none` to go back); the account cannot be removed while a
  pool uses it.
- GitHub Actions runner fixes: a JIT config ending in a single `=` reached the runner corrupted;
  root now takes the daemon's start file by renaming it into a root-only spool and accepts only a
  regular, single-link, 0600 file of the daemon's, where `LoadCredential=` read it as root and
  followed links (rerun `sudo vespiary install runners --kind github` for the new unit); a
  persistent runner's registration token no longer passes through `env(1)`'s argv; the back-off
  doubles up to 15 minutes while errors last, and its alert goes out once instead of flapping;
  changing a pool's scope or group needs a stopped pool with no registration left; the runner list
  reads past 1000 runners; and a slot's stop timeout is 10 minutes, above its cleanup's.

- Security fixes from code scanning: the confirmation gate now asks for a raw GitHub API call
  whatever the case of its client, host or `Authorization` header (`CURL`, `authorization: bearer`
  and `API.GitHub.com` slipped past it); a node's inbox drops are staged, checked and copied through
  handles that never follow a symlink, and a part changed between its check and its copy is
  refused; the agent's result file is read without following a symlink and capped at what a result
  keeps; `vespiary git-sign` never writes an SSH signature through an existing file and accepts only
  an SSH signature from the daemon; and the vendor install scripts of `vespiary install agents
  --method native` and `vespiary install runtime ollama` are refused unless every hop, redirects
  included, is https.
- Vespiary is distributed through GitHub releases only, never npm. A `v*` tag's release now carries
  the package tarball (`npm pack` of the tagged commit, which must match `package.json`), its
  `SHA256SUMS` and a build provenance attestation (`gh attestation verify`); a pre-release version
  becomes a GitHub pre-release, and a backport older than the latest release is not marked latest.
  `scripts/install.sh` downloads the tarball of the latest release (or `--version`), checks it
  against `SHA256SUMS` before npm installs it, and `--package` still installs any spec as given. The
  install guides show the same check and how to pack `main` from a clone.
- The Coder `vm-azure` template's `vespiary_package` variable (an npm spec) is now
  `vespiary_version`: `latest` (the default) or an exact version, installed from its release
  tarball after the `SHA256SUMS` check, or `main`, packed from a clone. Rename the variable if you
  set it.
- GitHub Actions self-hosted runners, as the experimental runner kind `github` on nodes with the
  `runners` capability, CI-only nodes included. Each slot is its own user and takes one job
  through a just-in-time registration, then root cleans it (processes, containers, files, home)
  and the daemon registers a fresh one; a failed cleanup takes the slot out of service and alerts.
  `sudo vespiary install runners --kind github --max-slots <n> [--docker rootless]`, then
  `vespiary runners add github --node <id> --scope org:<org>|repo:<owner>/<repo> --group <group>
  --labels <labels> --count <n>` with a GitHub App (`--app-id`, `--app-key`) or a fine-grained
  token (`--github-token`), and the usual `ls`, `show`, `set`, `start`, `drain`, `stop`,
  `restart`, `rm`, `logs` and `doctor`. Drain never cancels a job. Public repositories, internal
  ones and runner groups that admit public repositories are refused unless allowed, checked every
  five minutes; persistent runners are an opt-in with a warning
  ([security](docs/security.md#github-actions-runners)). The runner download is checked against
  GitHub's SHA-256, versions near end of life alert, and the Runners page shows each runner's job,
  link, duration and memory and the last jobs. Runner slots of every kind now share a node's
  capacity with swarm jobs. Untested against real GitHub
  ([runners.md](docs/runners.md#github-actions-runners)).
- Nodes have capabilities, each optional: `agents` (run jobs), `runners` and `files`. A node
  without `agents` runs no jobs by design, shows capacity 0 and needs no agent CLI or login.
  `vespiary nodes capabilities <node> --enable files --disable agents`, `PATCH
  /api/v1/nodes/:id/capabilities` and the Nodes page change them, admins only and audited.
  `vespiary init --capabilities` (and `cluster.capabilities` in `config.yaml`) sets what a node
  starts with, and init only offers agent CLIs to a joining node that runs agents. Runners come
  next ([design](docs/design/unified-nodes.md)).
- Satellites keep one outbound WebSocket tunnel to the primary (`/api/v1/cluster/tunnel`, over the
  same HTTPS address), so a node behind NAT needs no open port, VPN or Tailscale. The tunnel
  carries the satellite's calls (HTTPS remains the fallback while it is down, and for older
  primaries) and the primary's read-only calls to the node: `vespiary nodes live <node>` and
  `GET /api/v1/nodes/:id/live` ask a node how it is, and `jobs output`/`log` (follow included) read
  a satellite's job files through it. Only a joined node token can open its own node's tunnel;
  frames are schema-checked both ways and size-limited, and there is no generic forwarding
  ([security](docs/security.md#node-tunnels)). New setting `cluster.transport` (`tunnel`, the
  default, or `https`) and `VESPIARY_NODE_TRANSPORT`. `vespiary nodes ls`, `/cluster/status` and
  the Nodes page show each satellite's tunnel. Reverse proxies must pass WebSocket upgrades on that
  path.
- A node with neither `agents` nor `runners` that goes quiet shows as `asleep` and raises no stale
  alert.
- New dependency: `ws`, for the tunnel.
- Nodes share files. A node with the `files` capability serves the folders its own config names
  under `files.roots`, each `read`, `outbox` or `inbox`, through the primary (over the tunnel for a
  satellite). The node's config is the ceiling: built-in deny patterns for keys and credentials, a
  path guard that resolves links and junctions and knows Windows' stream, device and short names,
  create-only drops with no executables (marked as downloaded on Windows and macOS), size, daily
  and quota limits, and its own audit log. Admins browse, fetch, drop and narrow the primary's
  policy with `vespiary nodes files …`, `/api/v1/nodes/:id/files/*` and the Nodes page. The
  orchestrator gets `nodes_files_list`, `node_ls`, `node_stat`, `node_fetch` and `node_put`:
  fetches from `outbox` roots are automatic, fetches from `read` roots and every drop need a
  one-shot approval bound to the content's sha256. Fetched files land in
  `$VESPIARY_HOME/files/nodes/<node>/` as untrusted data
  ([cluster](docs/cluster.md#file-sharing), [security](docs/security.md#node-file-sharing)). The
  file-sharing tests also run on macOS and Windows in CI.
- Every CI job starts with Harden-Runner, which blocks egress on Linux to the endpoints the job
  needs and takes sudo away; dependency review now allows only the permissive licenses already in
  use, zizmor also runs weekly and the Dockerfile no longer pulls an unpinned frontend image
  ([security](docs/security.md#supply-chain)).
- Finished jobs can be rerun as a new job with the same project, prompt and options
  (`POST /jobs/:id/rerun`, `vespiary queue rerun`, the MCP tool `job_rerun`, and a Rerun button in
  the dashboard). The new job's `metadata.rerunOf` names the original, and the job page links it.
  A rerun the orchestrator asks for goes through the same checks as `queue_enqueue`: it is refused
  while a chat request from someone who may not request jobs in the project is open, waits for a
  `runner.job` approval like any job it queues while a runner's request is open, and a job held for
  a runner approval that was never granted can be rerun only by an admin.
- Admins can delete succeeded, failed and cancelled jobs from the history, one at a time or in bulk
  (`DELETE /jobs/:id`, `POST /jobs/delete`, `vespiary jobs rm`, and the dashboard's history). Their
  results and samples go with them; their token usage stays in the totals. The janitor removes a
  deleted job's folder on its next full pass (not on satellites, whose store knows no jobs), and so
  any job folder the store does not know, such as one newer than a restored backup. Audit
  actions: `job.delete`, `jobs.delete`, `job.rerun`.
- The dashboard's queue history pages through every finished job instead of showing only the
  newest 200. `GET /jobs` takes `after` as well as `before` and returns `total` and `offset`, and
  `vespiary jobs ls` takes `--after` and prints where the page sits.
- The queue's project and state filters are compact labelled fields, like the audit log's, instead
  of full-width selects.
- An Updates page and `vespiary updates` show, per node, the installed and latest versions of Claude
  Code and Codex, Node.js, git, tmux, bubblewrap, the OpenSSH client, Docker and Vespiary, with
  where the latest came from. Vespiary updates an agent CLI it can write to itself (drained, after
  the jobs that use it, audited, typed confirmation); for system packages and Vespiary it shows the
  command to run: for Vespiary, the release tarball's download, its `SHA256SUMS` check and the
  install. Vespiary's latest version comes from its latest GitHub release (an unauthenticated,
  cached call that waits out GitHub's rate limit), never npm. Satellites sync their versions with
  the primary, over the tunnel while it is up. While an update is pending,
  `POST /nodes/:id/undrain` refuses with `409`. New routes: `GET /updates`,
  `POST /updates/check`, `POST /updates/apply`, `DELETE /updates/requests/:node`,
  `POST /cluster/updates`.
- Codex remote control is an experimental runner kind, `codex`, off until
  `runners.codex.enabled` is turned on. Each instance is one Codex server as its own user
  (`vespiary-codex-<n>`) with its own CODEX_HOME, signed in to one ChatGPT account and reachable from
  the devices paired with it: one login, not a pool like Claude's runners. `vespiary install runners
  --kind codex` creates the users, units and polkit rule; `vespiary runners login <pool>/<n>` signs
  an instance in with a ChatGPT device code into its own CODEX_HOME, and `vespiary runners pair
  <pool>/<n>` (or **Pair device** on the Runners page) shows a short-lived pairing code once, to an
  admin, never stored or logged and audited only as "pairing started". The default launch runs
  `codex app-server --remote-control`, a hidden Codex flag, because Codex's documented foreground
  mode cannot be paired; `--option launch=foreground` uses that mode instead. Health comes from the
  unit, Codex's `--json` status and its log: a server that runs but was never signed in through
  Vespiary, or whose ChatGPT login stopped working, is `degraded`. `runner.down` is raised once and
  `runner.recovered` on recovery.
  Sessions get the `runner` MCP role and every job that follows their requests needs approval. A
  Codex drain or restart ends running turns, so it asks first, as a stop does, and so does turning
  `runners.codex.enabled` off while an instance runs (the settings API answers 409 with
  `confirm: "force"`, and `config set` and the settings page ask); a new sign-in or a changed
  option never restarts a running instance by itself. Removing or shrinking a pool resets the instances it drops
  (`codex logout`, then their CODEX_HOME and work directory are emptied), so a later pool never
  inherits their login or paired devices. Sign-in and pairing run on the pool's own node, and a
  waiting sign-in's device code is visible to every admin. Sessions
  can read the instance's ChatGPT login ([runners](docs/runners.md#codex-remote-control-experimental),
  [security](docs/security.md#codex-remote-control-loosens-this-and-is-off-by-default)).
- Git accounts, commit profiles and per-repository mappings, in the dashboard's new Git page and
  `vespiary git` ([cli.md](docs/cli.md#git), [design](docs/design/git-profiles.md)). An account
  reaches GitHub, GitLab, Gitea or any git server over HTTPS or SSH: a GitHub App (each job gets a
  one-hour token for its repository only), a personal access token (also taken from this machine's
  `gh` or `glab` login with `--from-gh` and `--from-glab`), the OAuth device flow, or an SSH or
  deploy key generated or imported. A profile is `user.name`, `user.email` and signing: none, the
  commit signer, or an SSH or GPG key Vespiary generates or imports and keeps, so jobs ask the
  daemon for signatures and never see it. Each project picks an account and a profile, or takes the
  defaults of its host and the global default profile. `git accounts test` reports who a credential
  is, its scopes, expiry and push access per repository with the permissions it lacks, and `git
  profiles check` whether the host lists the key, so commits show as verified.
- Satellites now commit, sign and push as the primary's profiles and accounts say, through a grant
  per job: this fixes commits authored as `vespiary@localhost` on satellites, which GitHub refused
  as unverified (GH013). A primary without a default profile keeps the old per-node
  `executor.gitUser` and `executor.signing`, and the first start creates the profile `default`
  from them when an email is set.
- Optional `gh` and `glab` in read-write jobs (`vespiary git map set <project> --tools`), with a
  token minted for the job and revoked when it ends: a GitHub App installation token that opens
  pull requests but cannot push, or a GitLab project access token.
  [security.md](docs/security.md#git-accounts-and-signing) says what that gives a job.
- `vespiary doctor` reports git identities, profiles whose key is not registered, and tokens that
  failed their test or expire within 14 days.

- systemd socket activation: a new `vespiary.socket` holds the daemon's API address (`listen.host`
  and `listen.port`, `127.0.0.1:7700` by default) across daemon restarts and upgrades, so no other
  local process can take the port in the gap, and requests wait instead of failing
  ([security.md](docs/security.md#the-api-port)). `vespiary install service` writes and enables it
  next to `vespiary.service` for user and system installs (`--print socket` shows it), and so do
  `deploy/systemd` and the Coder Azure VM template. Run `install service` again after changing
  `listen`. The daemon takes the socket by the `sd_listen_fds` protocol and binds the address
  itself without one, so the image, the Helm chart, the Coder Docker template and a shell are
  unchanged. A system unit installed by hand from `deploy/systemd` now needs `vespiary.socket`
  installed with it.
- Trusted users on WhatsApp, Telegram, Discord and Slack. A person now has **aliases** (other names
  chat commands, the CLI and `notify_humans` accept), a **description** the orchestrator reads as
  context, and optional **permissions** of their own: `ask`, `request` (jobs), `approve`, `queue`,
  each limited to some projects, to DMs or groups, and to some channels. Vespiary enforces them:
  messages from chats outside a person's scope are dropped, approval answers and `/cancel`,
  `/prio`, `/park`, `/resume` check the project, `/status`, `/queue`, `/jobs` and `/job` need `ask`
  and show only jobs of the person's projects, and the new `request_id` of `queue_enqueue` refuses a
  job for a chat request whose sender may not request work there. Without `request_id`,
  `queue_enqueue` refuses jobs in a project while chat requests from people who may not request
  work there are open, so leaving it out is no way around them. `list_requests` gives
  each chat request's sender (name, aliases, roles, description, permissions) from the people
  records, never from the message. Approval messages mention everyone who may answer. Manage it with
  `vespiary people add --alias --description --allow`, `people set <name> aliases|description`, the
  new `vespiary people allow`, the dashboard's people panel, or the owners' new chat commands
  `/people`, `/person`, `/trust`, `/alias`, `/unalias`, `/describe` and `/allow`.
- Observers now only ask questions by default (`ask`); before, their messages reached the
  orchestrator like a member's. Give them `request` with `vespiary people allow` to keep that.
- Fixed: a WhatsApp identity typed as `+49 151 1234567` never matched, because WhatsApp reports
  senders as bare digits. Numbers are now stored as digits, and ones stored before match too.
- The store gains `people.aliases`, `people.description` and `people.permissions` (migration
  `003_trusted_people`); existing people keep what their roles give.
- Local models: the new `ollama` (Linux, macOS, Windows) and `mlx` (Apple silicon macOS) providers
  run a model on the node's own GPU through OpenCode, with no account and zero cost in usage.
  `vespiary install runtime ollama|mlx --model <name>` installs the runtime and pulls a model;
  `vespiary providers models <id>`, `GET /providers/:id/models` and the dashboard's Agent CLIs card
  list the models. Each node runs one job per local provider at once
  (`providers.<id>.maxConcurrentJobs`), and a node never leases a local provider it cannot run
  (disabled, or MLX off Apple silicon). New settings: `providers.ollama.*`, `providers.mlx.*`
  (`command`, `url`, `model`, `maxConcurrentJobs`). In a cluster, upgrade the primary before the
  satellites: an older primary refuses the lease requests of a newer satellite.
- GPU access for job containers. `vespiary install gpu` finds an NVIDIA or AMD GPU, its driver, the
  distribution and Docker, and sets up what Docker needs: NVIDIA's container toolkit from its
  apt, dnf, zypper or pacman repository and `nvidia-ctk runtime configure` (rootful, or a user's
  rootless Docker with `--docker rootless`), or for rootless Docker the AMD device groups (untested
  on hardware). Root steps run only as root
  and are printed as commands otherwise; `--print` only prints. On macOS it says Apple GPUs can't
  be given to containers. A job asks for the GPU with `queue add --gpu`, the dashboard's GPU box, `gpu: true` in
  `queue_enqueue` and `POST /queue`, or the `gpu` label; it runs on a node labelled `gpu`, at most
  `cluster.gpuCapacity` (default 1, `VESPIARY_GPU_CAPACITY`) at once, and its agent gets
  `VESPIARY_GPU` and `VESPIARY_DOCKER_GPU_ARGS`. On a node labelled `gpu`, `vespiary doctor` runs a
  GPU container as the agent user. The Coder Azure VM template gains a GPU parameter and NC-series
  sizes; it gives jobs no Docker, and
  [bare-metal.md](docs/deployment/bare-metal.md#docker-for-jobs) shows how to give the agent user
  its own rootless Docker. [security.md](docs/security.md#gpu-access) lists what GPU access gives
  jobs.
- Jobs now also need their project's labels, as `projects add --label` always said, and child
  processes inherit `DOCKER_HOST`. Under an agent user, the agent unit's own `DOCKER_HOST` wins
  over the daemon's, so a drop-in on `vespiary-agent@.service` points jobs at a rootless Docker.
- Provider sign-in from Vespiary: `vespiary accounts login <id>` (also against a remote daemon with
  `--url`), `vespiary accounts add ... --login` and a Sign in button on the dashboard's Accounts page
  and setup wizard run the provider's own login on the node and show its link and code, so a
  headless server needs no hand-written script or copied `auth.json`. Claude Code (`claude auth
  login`, `--console`, and `claude setup-token` for OAuth token accounts, whose token is stored as
  the account's key), Codex (`codex login --device-auth`) and Grok (`grok login --device-auth`);
  OpenCode and Perplexity say why they can't. New routes: `POST /accounts/:id/login`,
  `GET|DELETE /login-sessions/:id`, `POST /login-sessions/:id/code` (admin only, and only for the
  caller who started the sign-in). New audit actions: `account.login.start`,
  `account.login.finish`, `account.login.fail`. `accounts login` no longer only prints the command:
  use `--print` for that. `accounts login --cancel`, `DELETE /accounts/:id/login` and the dialog's
  "Stop the running sign-in" cancel a sign-in whose follower is gone; a retry from the same token or
  browser session replaces your own. See docs/security.md#provider-sign-ins.
- Several orchestrators. `orchestrator.instances` (and `vespiary orchestrators add|set|rm`, the API
  under `/orchestrators` and the dashboard's Orchestrators page) adds orchestrators besides `main`,
  each with its own provider, account, tmux session, guard and token, so work goes faster and usage
  limits are shared. Each open request and finished job is handed to one of them through a lease in
  the store (`orchestrator.routing`: `least-loaded` or `round-robin`), and one that pauses on a
  usage limit, crashes or stops hands its share to the others (`orchestrator.handoff` events). New
  MCP tools `claim_work`, `release_work` and `list_claims`; `set_status` writes the caller's section
  of a shared board (an equal share of its 100,000 characters each), and `list_requests` shows each
  orchestrator its own requests. Running sessions are told when the orchestrators beside them
  change. Extra orchestrators get the same provider checks as `main`. The existing
  orchestrator becomes `main` with no change to its config, and `vespiary orchestrator …` keeps
  acting on it. See [docs/design/multi-orchestrator.md](docs/design/multi-orchestrator.md).
- Remote runners ([docs/runners.md](docs/runners.md)): Vespiary installs and supervises
  `claude self-hosted-runner` on a node in the vendor's orchestrator mode, so claude.ai sessions on
  a self-hosted environment run in slots of their own Unix user, with their own rootless Docker,
  reset between sessions, and never see the environment secret. New: `vespiary install runners`
  (root), `vespiary runners ls|show|add|set|start|stop|restart|drain|rm|logs|doctor`, the
  `/api/v1/runners` admin routes, a Runners dashboard page, the `runners` settings section, the
  `runner` token role with the `runner_status`, `runner_peers`, `runner_send` and `runner_inbox`
  MCP tools, the `runner.updated` and `runner.message` events, and the `runner.down` and
  `runner.recovered` alerts. Stopping a pool with live sessions asks first; draining never ends
  one. Systemd units in `deploy/systemd/`, and a `runner_instances` parameter in the Coder Azure VM
  template.
- Jobs the orchestrator queues while a remote runner's request is open, or within
  `runners.approval.windowMin` (a day by default) of one, are parked behind a `runner.job` approval
  and run only once a human approves (dashboard, CLI or chat); the orchestrator cannot resume or
  retry them. The window is a heuristic: a job queued after it on a runner's words is not held
  ([docs/runners.md](docs/runners.md#jobs-that-follow-a-runners-request-need-approval)).
- The store gains `runner_pools`, `runner_slots` and `runner_messages`, and `api_tokens` accepts
  the `runner` role (migration `004_runners`).
- Deployment fixes from a v0.1.0 install on Ubuntu 24.04:
  - The system unit (`deploy/systemd/vespiary.service`, `vespiary install service --systemd-system`
    and the Coder Azure VM template) no longer sets `RestrictSUIDSGID=yes`, which made every
    isolated job fail with `EPERM` on `fchmod`. `vespiary-agent@.service` keeps it.
  - A new AppArmor profile, `deploy/apparmor/bwrap`, lets bubblewrap create user namespaces where
    Ubuntu restricts them; without it every Codex command failed with
    `bwrap: setting up uid map: Permission denied`. The Azure VM template loads it, and
    `vespiary doctor` runs bubblewrap as the agent user to check.
  - The Coder templates seed `swarm.maxConcurrentJobs` as a number, not a string, and the Azure VM
    template installs `libatomic1`, which Node.js 26 needs.
- The container image now runs on Node.js 26 (`node:26-trixie-slim`, which ships `libatomic1`)
  instead of Node.js 24.
- Codex jobs are no longer told they may commit. Codex's `workspace-write` sandbox keeps the
  worktree's git directory read-only, so `git commit` failed on `index.lock`; their prompt now says
  to leave changes uncommitted, and Vespiary commits them when the job ends as before.
- A job whose branch could not be committed or pushed, such as a push GitHub rejected for an
  unverified signature (GH013), no longer looks like a plain success. Jobs carry `pushError` in the
  API and MCP (`job_get`, `jobs_unacked`, `get_live_status`, the orchestrator's resume prompt), and
  the chat progress line reads "Done ... (branch not pushed)". `jobs ls` shows
  `succeeded, not pushed`, `jobs show` the reason, and the dashboard a "not pushed" badge in the
  queue and a notice on the job page. A later run that pushes cleanly clears it.
- `vespiary doctor` and the executor's startup log warn when commit signing is on but commits are
  authored as the default `vespiary@localhost`. `executor.gitUser` is per node: set it on every
  satellite that signs.
- Dashboard tables: row action buttons have even gaps and one height, icon-only ones are square,
  and they stay on one line. The projects table's options column no longer breaks its row, and long
  values such as git URLs wrap inside their cell.
- The dashboard renders Markdown in the board, requests and replies, approval summaries and job
  results instead of showing `**`, backticks and `- ` as typed. The renderer builds page elements
  and never HTML: raw HTML stays text, links keep only `http`, `https`, `mailto` and in-app `#/`
  addresses and open external pages in a new tab, and images become links.
- The orchestrator no longer reports `idle` while its CLI waits on a sign-in screen or a first-run
  screen (theme, security notes, folder trust). These are new states, `needs_login` and
  `needs_setup`, with `screen` in the status, one `orchestrator.needs_login` or
  `orchestrator.needs_setup` alert, and no nudges, heartbeats or restarts into them. A session on the
  sign-in screen restarts once a signed-in account of its provider is usable, or once its own
  CLI-login account finishes signing in. Before a Claude
  Code session starts, Vespiary trusts the orchestrator's own folder and, in an account home it
  owns, marks onboarding done (see [security.md](docs/security.md#the-orchestrators-folder-trust)).

- The orchestrator now notices when its provider's usage limit is reached. It pauses the guard (no
  nudges, heartbeats, restarts or stale alerts), tells everyone once with the reset time, retries
  once after the reset and says when it is back. Someone who writes in a chat during the pause gets
  one reply explaining it. The status, `get_live_status` and the dashboard show the pause. New
  alerts: `orchestrator.usage_limited`, `orchestrator.usage_restored`. New setting:
  `orchestrator.guard.usageLimitAlert`.
- A job that fails on a usage limit cools its account down until the reset (an hour when none is
  given) instead of 15 minutes, and goes back to the queue without using up an attempt. While every
  account of a provider is cooling down, the queue holds that provider's jobs. New alerts:
  `executor.provider_exhausted`, `executor.provider_available`. Short rate limits (429, overloaded)
  keep the 15-minute cooldown.
- The store gains `accounts.cooldown_until` (migration `002_account_cooldown`).
- Fixed: `vespiary providers`, `GET /providers[/:id]`, the dashboard and `vespiary doctor` said
  "Logged in: no" for a provider signed in only through a CLI login account, because they checked
  only the CLI's default home. A provider now counts as logged in when its default home or any
  enabled account is usable on this node, and says which account. The answer names the node
  (`node` in the API), since logins are per node, and a missing login on a node that runs no jobs
  (capacity 0) and does not run that provider as orchestrator is not flagged
  (`login.needed: false`). Testing an account looks again at once instead of after the 10-minute
  detection cache. `GET /providers?refresh=1` now runs the CLI in each login account's home, so a
  non-admin refresh reuses a result less than 30 seconds old.
- Vespiary records the 5-hour and weekly usage windows (percentage used and reset time, with when
  they were seen) of each account and of the CLIs' own logins, from what Claude Code
  (`rate_limit_event` in stream-json, the orchestrator TUI's status line) and Codex (the
  `token_count` events of its session logs) already report. They show in `vespiary accounts ls`,
  the new `vespiary usage limits` and `GET /api/v1/usage/limits`, the orchestrator's status
  (`usageWindows`), and the dashboard's Accounts, Usage, Overview and Orchestrator pages. Accounts
  of the same weight with clearly more room go first, and one last seen at 100% sits out until its
  window resets (Claude's per-model weekly windows are shown but don't count). The daemon bounds
  what it records (never seen later than its clock, never resetting more than 8 days out), since
  agents can write the files it is read from. The orchestrator's Claude Code TUI now runs
  Vespiary's status line, which replaces your own there.
- Dashboard: the blocks of every page are spaced evenly (the Nodes and Queue pages no longer stack
  cards edge to edge), text after a badge no longer runs into it, and the Security page's commit
  signer shows a quiet "Change in settings" link and hides the redundant "ok" of a reachable
  signer. Passkeys and sessions get empty states, the audit log a button to clear its filters.
- The dashboard draws the orchestrator's tmux pane like a terminal: no second wrap of its lines, a
  font sized to fit the pane, and refreshes that stay on the latest output unless you scrolled up.
  `GET /orchestrator/pane` (and `vespiary orchestrator pane`) drops trailing spaces and the empty
  rows below the cursor. Checkbox labels no longer look like bold field headings.
- Dashboard, Nodes page: node cards keep the badges beside the name and pin the CPU chart and the
  Drain/Remove buttons to the bottom, so a row of cards lines up. The CPU chart is labelled ("CPU,
  last 60 min"), shows its peak and scales to 10, 25, 50 or 100 % so an idle node is not an empty
  box. Capacity 0 reads "0, runs no jobs". The disk cleanup controls sit in one footer, and the
  join command under Add a node wraps and has a copy button.
