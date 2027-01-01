# Updates

Every node reports what it runs: the agent CLIs (Claude Code and Codex), the system tools Vespiary
relies on (Node.js, git, tmux, bubblewrap, and the OpenSSH client and Docker when they are there),
the runtimes its integrations use (Ollama, when it is there) and Vespiary itself. Next to each it
shows the latest version and where that came from.

On **Updates**, each node shows when it last checked. Open its warning badge to see what
could not be checked. The list includes available updates, pending restarts, missing system
tools and components with a known fix for a security advisory. On **Nodes**, **Update** shows
one node's list and **Info** shows every component, including optional CLIs you haven't installed.

On **Updates**, open **Release notes**, the page icon on any component’s row. The dialog shows releases newer
than the installed version through the target version, newest first. For longer notes, search or
select **Security fixes only**. Close the dialog with **Close** or Esc. For system tools, follow
**Upstream changelog** to read the notes at the source.

For Vespiary, Claude Code and Codex, the daemon fetches up to 30 recent public GitHub releases on
demand and caches them for six hours. The dashboard also includes Vespiary’s local
changelog. Run `vespiary updates releases vespiary` for the upstream notes in the terminal.

`vespiary updates ls` lists updates. Use `--all` for the full inventory or `--security` to
filter by advisory, including in JSON output.

Each node also looks up the [security advisories](#security-advisories) (CVEs and GitHub
advisories) that affect the versions it has installed, and the page puts those components first.

Vespiary applies what the daemon can do as itself: updating an agent CLI it can write to. On Debian
and Ubuntu, once root has installed a [helper](#system-packages) for it, it also upgrades its own
system packages and a [Node.js from nodejs.org](#nodejs), each run approved. For everything else
that needs root or a restart of the daemon, it shows the exact command to run, and the next check
shows when it was done.

## Move to 0.1.0

Skip this section for a new installation. A 0.3.0 release candidate sorts above 0.1.0,
so the updater will not offer the first release. Install 0.1.0 explicitly.

1. On the primary, use `vespiary nodes drain <id>` for each node and check
   `vespiary nodes ls`. Wait for running jobs to finish. [Back up the database, master key
   and configuration](deployment/bare-metal.md#backups). Keep the existing home and service options.
2. Stop every member sharing the database before starting any on 0.1.0. Members share sessions
   and access rules as well as job data. The first member to start runs the migrations.
3. Install the [0.1.0 tarball](deployment/bare-metal.md#install) and
   [refresh the service units](#refresh-systemd-units). If you installed the
   [system update helper](#system-packages), reinstall it too.
   For managed deployments, pin the image or template
   to `0.1.0` for [Compose](deployment/docker.md#upgrades),
   [Helm](deployment/kubernetes.md#upgrades) or [Coder](deployment/coder.md#upgrades).
   For containers, while stopped, move any `.active-release` file out of the data volume's
   root. Otherwise the supervisor can start the higher-numbered candidate from the volume.
4. Start the primary or members first, then update the satellites. Keep existing enrollment.
   On [macOS](deployment/macos.md#update-and-uninstall), pass `--version 0.1.0 --no-init`
   to the installer. The [Windows updater](deployment/windows.md#restart-update-and-uninstall)
   installs the latest stable release, so check that it is 0.1.0 before using `-Update`.
5. On runner hosts, run `vespiary runners doctor`. If it flags outdated units or scripts,
   [reinstall each affected kind](security.md#remote-runners-are-untrusted) with its existing options.
6. Check the running version on **Updates** and run `vespiary doctor` on each node.
   Check [passkey ownership](security.md#the-dashboard) before letting people sign in.
   If Claude Code blocks every Bash call, check for a [stale hook](security.md#recovering-a-stale-hook).
   Undrain each ready node with `vespiary nodes undrain <id>`.

## Upgrade to 0.3.0

Skip this section for a new installation.

1. [Back up the database, master key and configuration](deployment/bare-metal.md#backups).
2. [Move to Node.js 26](#move-to-nodejs-26) first. The version you have runs on it too.
3. With PostgreSQL, stop every member sharing the database before starting any on 0.3.0.
4. Read [which chat accounts are removed](#chat-accounts-are-removed).
5. Replace old role tokens, before or after: **tokens with a role and no person stop working** and
   get a 401, `/metrics` scrapers and other machines' CLIs included. Convert each under
   **System → API tokens** or with `vespiary tokens convert <id>`, or make a new one
   ([how](security.md#converting-an-old-token)). `vespiary doctor` names them.
6. Expect to sign in once more on each browser and installed app, and reload tabs left open.
7. With PostgreSQL, change a password of `change-me` first: 0.3.0 does not start with it.
8. After updating, [run `vespiary install service` again](#refresh-systemd-units), and on runner
   nodes `vespiary install runners` with the options of the first install.

You can go back to 0.2.2 without restoring the backup. Keep Node.js 26, or go back to 24 with it.
On 0.2.2:

- The removed chat accounts stay removed. Restore the backup to get them back.
- A settings section saved on 0.3.0 with a setting 0.2.2 does not know is read as its defaults.
  Write down `dashboard.origins`, `dashboard.rpId` and `dashboard.sessionTtlHours` first: without
  them a dashboard behind a proxy refuses sign-in, and `vespiary config set` on the server sets them
  again. The same goes for `janitor` and for the merge queue with a local repair model set.
- Remove `store.synchronous` and `store.cache` from `config.yaml`: 0.2.2 does not start with them.
- Role tokens that 0.3.0 stopped work again.
- Private chat text that 0.3.0 encrypted, older chats included, reads as
  `[Encrypted. Update Vespiary to read this.]`.
- **Allow orchestrator to approve** does nothing. The switch stays saved and works again after you
  upgrade again.

### Chat accounts are removed

**The upgrade removes every chat account that nothing shows to be its person's own.** Chat notices
and approvals from a removed account stop until it is linked again. To people without it, a message
from it is a stranger's.

An account stays only when the audit log shows that a link code was sent from it, one that its
person made on the dashboard or that was made on the server, and nobody removed it since. All others
go: ids typed on the dashboard, with the CLI or in the config file, accounts linked with another
owner's code, and links older than the audit log keeps (`janitor.auditRetentionDays`, 365 days
unless changed). Every link code made before the upgrade ends, and the requests still open from a
removed account are closed.

To link again:

1. Sign in to the dashboard and press **Link code** on your own card under **Profile**.
2. Send `/link <code>` from the chat account, in a private message to the bot.
3. For somebody with no passkey, an owner makes the code under **People** and hands it over. On the
   server, `vespiary people link-code <name>` does the same.

Each person whose accounts went reads which in their dashboard notifications, and on any account
they keep. Owners see who is affected, for 30 days.

## Move to Node.js 26

Vespiary 0.3.0 needs Node.js 26.13 or later. The Docker image has it, so Docker, Compose and Helm
need nothing. Everywhere else, move to Node.js 26 before you update Vespiary. The version you have
runs on it too.

1. Drain the node with `vespiary nodes drain <id>` on the primary and wait until it runs nothing.
2. Install Node.js 26 the way you installed Node.js 24. The **Update** button for Node.js stays
   within the installed major version, so it cannot do this. On Debian and Ubuntu, the build from
   nodejs.org also needs `apt-get install -y libatomic1`. If `/usr/local/bin/node` links to a
   [release folder](#nodejs), unpack the new folder beside the old one and point the links for
   `node`, `npm` and `npx` to it.
3. With nvm, or if `readlink -f "$(command -v vespiary)"` names a folder of the old Node.js, that
   folder holds Vespiary too. [Install it again](#vespiary-in-the-folder-of-the-old-nodejs) with
   the new one.
4. If `node` has another path now, repeat what wrote the old one down, with the options you used
   before: `vespiary install service`, and as root `vespiary install system-updates` and the unit of
   the [signer](deployment/bare-metal.md#commit-signing), which
   `vespiary signer setup --print-unit --group vespiary` prints.
5. Restart Vespiary with `sudo systemctl restart vespiary`, and `vespiary-signer` too if you have it.
   **Updates** shows the Node.js that Vespiary runs.
6. Update Vespiary as usual, unless step 3 did, and undrain the node.

For [Coder on Azure](deployment/coder.md#upgrades), push the new template before a workspace starts
again, and raise `node_version` if you set it. The old template installs Node.js 24 on every start.
If its `vespiary_version` is `latest`, it also installs the new Vespiary, which does not run there.

If you update on an older Node.js anyway:

- The installers and `npm install --engine-strict` change nothing if the `node` on your PATH is too
  old. They do not see which one the service starts. If only that one is old, Vespiary does not start
  after the update.
- A [cluster update](#cluster-update) leaves a satellite with an old Node.js as it is and says so. A
  machine that updates itself puts the previous version back and restarts it.
- `npm install` without `--engine-strict` only warns. While the old daemon still runs, its agents are
  blocked. After a restart Vespiary does not start.

Whenever Vespiary does not start, its log says why and its data is unchanged: install Node.js 26,
repeat step 4 and start it again.

A folder or a shell can keep an older Node.js for a project. Commands typed there need the full path
of a newer one in front, such as `/usr/local/bin/node /usr/local/bin/vespiary queue ls`. For an MCP
client, see [Claude Code](mcp.md#claude-code).

### Vespiary in the folder of the old Node.js

nvm keeps the global packages of each Node.js apart, so the new one has no `vespiary`. Install the
new release with it, as the user you installed it with, and let the service start that copy:

```sh
nvm install 26
nvm alias default 26
curl -fsSLo install.sh https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh
sh install.sh --no-init
vespiary install service --systemd-user   # with the options you used before
systemctl --user restart vespiary
```

Without nvm, leave out its two lines. The old copy stays in the old folder. Install agent CLIs you
had there with npm again too.

## Where the versions come from

| Component                          | Installed                                                                        | Latest                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code, Codex                 | The package manager, else `<cli> --version`                                      | The package manager’s candidate, else the npm registry (tag `latest`)                                                                              |
| git, tmux, bubblewrap, ssh, Docker | The package manager (apt, pacman, rpm), else `--version`                         | The package manager's candidate from local lists, including upgrades available in the dnf cache                                                    |
| Node.js                            | The package manager, else the running `node`                                     | The package manager, else the newest release of the same major on nodejs.org                                                                       |
| Vespiary                           | The running version, and the one on disk (a restart is pending when they differ) | The latest [GitHub release](https://github.com/ovflowd/vespiary/releases) (never a draft; a pre-release only for a pre-release, below). Not on npm |
| Ollama                             | The package manager, else `ollama --version`                                     | The package manager, else its latest [GitHub release](https://github.com/ollama/ollama/releases)                                                   |

For a CLI owned by pacman, apt, dnf or Homebrew, copy the upgrade command and run it
on the node. **Waiting for the distro package** means npm has a newer release and the
local package lists show no upgrade yet. Check the package lists for freshness. For an
unrecognized installation, follow the link to the update instructions.

Each node checks its installed versions every 15 minutes and a minute after it starts. It looks the
latest versions up at most every 6 hours, and keeps a failed lookup's last answer with the error, so
an offline node does not retry every time. **Check now** (`vespiary updates check`) looks everything
up again. Lookups send no credentials: a plain `GET` with a `vespiary/<version>` user agent.

Vespiary's own version comes from
`GET https://api.github.com/repos/ovflowd/vespiary/releases/latest`, never the npm registry. A node
that runs a pre-release reads the releases instead (`GET .../releases?per_page=100`).
It follows newer candidates on its own release line and newer stable releases. Tags must
be version numbers. While nothing newer is
out it shows as a pre-release, newer than the latest release, not as up to date, unless a newer
version on disk waits for a restart, which it then shows instead. Ollama installed by its own script
or app is compared with its latest release the same way, and shows no command: update it the way you
installed it. The call is unauthenticated, so it shares the 60 requests an hour GitHub allows each
address, every node on one address included. A `403` or `429` is GitHub's rate limit: the node keeps
its last answer and does not ask again, not even for **Check now**, until `X-RateLimit-Reset` when
`X-RateLimit-Remaining` is `0`, else for `Retry-After` seconds, else for a minute. An answer that
spends the limit waits for the reset the same way. A `404` means nothing is released yet: the item
says so, with no command.

## Security advisories

Each node asks which published advisories affect the exact versions it has installed, and shows
only those. It asks:

| Component                                                                 | Where                                                                                                                                                                                | Matched by                                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Claude Code, Codex                                                        | [OSV](https://osv.dev), ecosystem `npm` (`@anthropic-ai/claude-code`, `@openai/codex`): GitHub's reviewed advisories                                                                 | OSV, against the installed version                                                            |
| git, tmux, bubblewrap, ssh, Docker, Node.js from apt, on Debian or Ubuntu | OSV, the release's ecosystem from `/etc/os-release` (`Debian:12`, `Ubuntu:24.04:LTS`, `Ubuntu:24.10`), under the source package (`openssh`, not `openssh-client`) `dpkg-query` names | OSV, against the source version, so a fix the distribution backported counts as fixed         |
| Node.js from anywhere else (nvm, a tarball, the image, pacman, dnf)       | The Node.js security working group's [database](https://github.com/nodejs/security-wg/tree/main/vuln/core)                                                                           | Vespiary: in an entry's `vulnerable` range and not in its `patched` one, as semver reads them |

Vespiary itself is in no advisory database yet: its security fixes are in its
[releases](https://github.com/ovflowd/vespiary/releases) and [SECURITY.md](../SECURITY.md). Packages
from pacman or dnf, and a container image's system packages, are not looked up, though their
Node.js is, against the upstream database. Node.js the distribution built (a `+dfsg`, `ubuntu` or
`debNuN` version) never is, since Debian and Ubuntu backport fixes without changing the upstream
version: it is matched against its distribution's advisories. Node.js from a third-party apt
repository, such as NodeSource's `24.12.0-1nodesource1`, is upstream's build and is matched
against the upstream database by its upstream version. Other packages from third-party apt
repositories (Docker's `docker-ce`, Ollama) are not in the release's OSV ecosystem, so OSV finds
nothing for them. On a derivative such as Mint, which has no OSV ecosystem, nothing from apt is
looked up.

A Debian or Ubuntu notice (`DSA-…`, `DLA-…`, `USN-…`) is left out: OSV lists the per-CVE records
it covers (`DEBIAN-CVE-…`, `UBUNTU-CVE-…`) for the same version, so each fix counts once. A
Node.js core advisory for other platforms only (its `affectedEnvironments`, such as `win32`) is
left out too.

Each advisory keeps its id (`GHSA-…`, `UBUNTU-CVE-…`, `DEBIAN-CVE-…`, `CVE-…`), its CVE and GHSA
aliases, its severity (the database's own: GitHub's, Ubuntu's priority, Debian's urgency, Node.js's;
else the rating of its CVSS 3 score), the CVSS vector, a one-line summary, the first version that
fixes it in the installed one's line (for Node.js, else in another line, as for an end-of-life odd
line whose fix is a move to a supported one; none when no fix is out) and a link to it on osv.dev
(or its nodejs.org post). A component keeps at most 40, those with a fix and the most severe first.

Where it shows:

- The **Updates** page lists a component with an advisory a newer version fixes even when it is
  otherwise up to date, and puts those first. A system package's command still shows (apt's lists
  may be stale); an agent CLI says which version fixes it and to **Check now**, since its latest
  version may have been read before the fix came out. The Nodes page counts updates only.
  Open the advisory count on a component to see each advisory below it. **Security only**
  counts advisories and lists just the components with advisories,
  fixed or not, then the nodes whose lookup failed and those that did not look up (lookups off,
  or an older Vespiary). A node whose lookup failed is never called up to date. Each node's
  **Info** on the Nodes page has the badge and the list too.
- `vespiary updates ls` has a `SECURITY` column (`3 (2 fixable)`) and lists the advisories that
  have a fix under the table; `--security` lists every component with an advisory, and every
  advisory, and keeps only those components in `--json` too. It cannot be combined with `--all`.
  `--json`, `GET /updates` and the MCP `updates_status` tool have them in `items[].advisories`, and
  `report.advisories` says how the lookup went: `{ enabled, checkedAt, error }`.
- Doctor's `security advisories` check warns while an installed component has an advisory with a
  fix, naming the component, node and version.
- The Overview raises an alert (`updates.security`) once when a node has advisories with a fix
  that no alert named yet, and one (`updates.security.resolved`) when none is left; both link to
  **Updates**. While a lookup fails, a component whose advisories are unknown keeps the ones named
  before, so none is called resolved on a guess. A satellite's alert comes from the primary, from
  the report it syncs.

A node looks its advisories up with its other checks and keeps the answers for 12 hours. **Check
now** asks again, but not more than every 5 minutes. A component whose version changed is asked
about at once. One batch query covers every package, and only advisories that are new or changed
since the last answer are read, four at a time, at most 200 in a round and for 30 seconds. A lookup
that fails or times out never holds the updates check up: the node keeps its last answers, says
"couldn't check security advisories" with the reason, and waits 30 minutes before asking again (5
with **Check now**). An advisory whose details could not be read keeps the details read before, or
is listed by its id, and is read again in 30 minutes; after 3 failed reads in a row it no longer
marks the lookup partial. An advisory that is malformed is listed by its id, or left out, so it
never gets a satellite's sync refused.

Each node sends its package names and versions, and its OS release, to `api.osv.dev`, and reads the
Node.js database from `raw.githubusercontent.com`; [security.md](security.md#security-advisory-lookups)
has exactly what. To ask nothing, set `updates.advisories` to `false`
([configuration](configuration.md#updates)) on each node: the dashboard's setting is the
primary's, and a satellite reads its own.

## What Vespiary updates itself

An agent CLI whose files the daemon's user can write:

- npm installs under a prefix the daemon owns, such as `~/.local` from `vespiary install agents`;
- Claude Code's native install in the daemon's home.

The daemon uses the same install plan as `vespiary install agents`. For npm it allows only
the agent package’s own install scripts, which Claude Code needs to set up its binary. For a
native install it runs the vendor’s install script. Both use an argument array, the daemon’s
environment with secrets removed, and a 10-minute timeout.

How an update goes:

1. An admin asks for it and types the target (`agent:claude`) to confirm. The CLI asks too, unless
   `--yes`. The request is audited (`updates.apply`).
2. The request is saved, then the node is drained, unless it already was, so it leases no new jobs.
3. With `now` (the CLI's default), the request is refused while a job on that node uses the CLI.
   With `after-drain` (the dashboard always uses it), the node waits until no job uses it. It
   installs only while the node is draining, whoever drained it, as the primary sees it: a
   satellite asks the primary just before it installs rather than trust its own copy of the flag.
   While an update is pending or installing, undraining the node is refused (`409`); cancel the
   update instead.
4. The node installs the version that was latest when you asked, checks the binary answers
   `--version`, scans again and records the outcome. The outcome is audited (`updates.applied`). An
   install that fails, including a download that errors or takes longer than 10 minutes, is recorded
   as a failed outcome; it is not retried.
5. A node the update drained takes jobs again, whether the update worked or not. A node that was
   already drained when you asked stays drained. If you drain the node yourself while the update
   is pending, the update's drain was already in place, so it still ends with the update: drain it
   again afterwards to keep it out of service.

A pending update can be cancelled until it starts installing; see [several nodes](#several-nodes)
for another node's. One update at a time per node. A version is an exact `x.y.z` or a tag the CLI's
installer knows (`latest`; `stable` for Claude Code only), checked when the update is asked for.
When a node is removed from the cluster, its reports and any pending request are dropped, and the
request is audited as cancelled. Orchestrators that run on that node with that CLI keep the old
version until they restart (`vespiary orchestrator restart`, or
`vespiary orchestrators restart <id>` for another one); the outcome names each.

## System packages

Off by default. On a Debian or Ubuntu node outside a container, root can let the daemon upgrade the
system packages Vespiary itself depends on, with apt, without giving it root:

```sh
sudo vespiary install system-updates      # --user and --vespiary-home if not vespiary and /var/lib/vespiary
sudo vespiary install system-updates --print   # only shows what it writes; with --remove, what it takes out
sudo vespiary install system-updates --remove
```

The install writes these root-owned files, and no sudoers entry or setuid binary:

| File                                                    | What it is                                                                                                                              |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `/usr/local/libexec/vespiary/system-update.mjs`         | Entry point copied from `src/updates/system-helper.mjs`. Its local imports come from the same root-owned directory.                     |
| `/usr/local/libexec/vespiary/package-release.mjs`       | Vespiary package installation, health watchdog and rollback                                                                             |
| `/usr/local/libexec/vespiary/system-helper-*.mjs`       | Request validation, downloads and [Node.js updates](#nodejs)                                                                            |
| `/usr/local/libexec/vespiary/node-release-keys.asc`     | The Node.js release keys a Node.js update checks a release against, a copy of `src/updates/node-release-keys.asc`                       |
| `/etc/vespiary/system-update.json`                      | Its config: the daemon's user and uid, the request file, the result file, the release keys, and the Node.js binary as PATH finds it     |
| `/etc/systemd/system/vespiary-system-update.service`    | A oneshot unit that runs the helper as root with root's own Node.js (the install refuses one another user could replace). Never enabled |
| `/etc/polkit-1/rules.d/50-vespiary-system-update.rules` | Lets the daemon's user `start` that unit, and nothing else: no other verb, unit or user                                                 |

It also creates `/var/lib/vespiary-system-update`, where only root writes the helper's result. It
needs polkit 0.106 or later (`polkitd`), and refuses a host without apt or inside a container.
Upgrading Vespiary does not change the installed copy of the helper: run the install again after an
upgrade to take a newer helper. Doctor's `system updates` check says whether the helper is installed
for this daemon and how its last run went.

Each node reports the packages on the helper's allowlist that are installed and have a newer
candidate in apt's local lists: `bubblewrap`, `ca-certificates`, `gh`, `git`, `glab`, `libatomic1`,
`nodejs`, `openssh-client`, `polkitd`, `tmux` and `uidmap`. Docker and Ollama are left out on
purpose: replacing them stops what runs on them. `nodejs` is the distribution's or NodeSource's,
whose repositories keep to one major line; the daemon keeps running the Node.js it started with
until it restarts, and its Node.js row shows the restart to run. The Updates page lists them under
**System packages**, with **Apply** when the helper is installed for that node's daemon and
otherwise the command to install it, with that daemon's user and data folder; `vespiary updates ls`
shows them too. Elsewhere (pacman, dnf, a container) the page keeps showing the commands.

How a run goes:

1. An admin asks for it (**Apply**, or `vespiary updates apply system [--node <id>]`) and types
   `system:packages` to confirm. Vespiary files an approval, `updates.system`, naming the node and
   every package with its installed and candidate version, and saves the request, which waits for
   it. Both are audited (`updates.apply`, with the packages and the approval's ref).
2. Someone approves it on the dashboard, with [their passkey](security.md#sensitive-actions), with
   the CLI (`vespiary approvals approve <ref>`) or with their own
   [token](security.md#tokens). Chat can only deny it. Denied, withdrawn or
   expired, the request closes as cancelled (`updates.cancel`). Cancelling the request withdraws the
   approval.
3. Approved, the node is drained, unless it already was, and waits until no job runs there at all,
   whatever its provider: a job may use any of these tools.
4. The daemon writes the request file, `<data folder>/system-update/request.json` (`0600`, in a
   `0700` folder): `{ "version": 2, "id": "<request id>", "packages": ["git", "tmux"] }`. It then
   runs `systemctl start vespiary-system-update.service`, which waits for the unit, and reads the
   helper's result.
5. The helper reads the request without following a link anywhere in its path, and only if the
   daemon's uid owns it, no one else can write it, it has one link and is small. It refuses any
   other field, a package off the allowlist, and a malformed or repeated name, and leaves out a
   package that is not installed. Then it runs `apt-get update` and
   `apt-get install --only-upgrade --no-remove --no-install-recommends -y <packages>`, each waiting
   up to five minutes for apt's lock (`DPkg::Lock::Timeout`), with 10 and 20 minute limits, keeping
   changed config files (`--force-confdef`, `--force-confold`), with no prompts (`DEBIAN_FRONTEND`,
   `APT_LISTCHANGES_FRONTEND`) and needrestart only listing what to restart. Its output goes to the
   journal (`journalctl -u vespiary-system-update`), and its result, with each package's version
   before and after, to `/var/lib/vespiary-system-update/result.json`. A request it refuses gets a
   result too, with why, which the outcome shows. The daemon then removes the request file.
6. The node rescans and records the outcome, audited as `updates.applied`, and takes jobs again if
   the request drained it. A tmux upgrade leaves running sessions on the old tmux server: restart
   the orchestrators (`vespiary orchestrator restart`), as the outcome says.

apt installs the candidate it has after `apt-get update`, which may be newer than the version the
approval named. An upgrade may install or upgrade the dependencies the new version needs, as apt
does, but never removes a package: when the new version would need that, apt stops and the run
fails. `apt-get update` fails the run, and nothing is upgraded, when any of the host's apt sources
cannot be fetched, a third-party one included: fix or remove that source and apply again. Each run
waits up to 35 minutes; systemd stops a helper that takes longer, before the daemon gives up and
takes the node back into service. One update at a time per node, agent CLI or system packages. A
satellite runs its own helper: the primary hands it the request in the sync only once approved,
and drains it then, and it checks the packages a satellite reports against the allowlist before
an approval names them.

The install stores the data folder with its links resolved, since the helper refuses a request
behind a link, and refuses a folder that does not exist or that the daemon's user does not own.
Without an [agent user](security.md#agent-user), agent jobs run as the daemon's user and could
start the helper without an approval: [security.md](security.md#system-package-upgrades) has the
whole trust boundary.

## Node.js

A Node.js from a nodejs.org release tarball can be updated by the same root helper, with the same
approval, when it is unpacked whole into a release folder (`node-v<version>-linux-<arch>`) and
reached through a link: `/usr/local/bin/node` (with `npm` and `npx` beside it) pointing into
`/opt/node-v26.14.0-linux-x64`, or a link such as `/opt/node/current` pointing to the folder. The
Node.js row then shows **Update**, and `vespiary updates apply node [--node <id>]` asks for it. It
only moves within the major line the node runs (`nodejs.org v26`), to the newest release of it
that `https://nodejs.org/dist/index.json` lists, and never to an older or the same version.

How a run goes, after the approval, the drain and the wait for jobs, as for system packages:

1. The daemon writes `{ "version": 2, "id": "<request id>", "node": "26.15.1" }`. The helper takes
   nothing else from it, and none of the daemon's bytes.
2. The helper follows the links from the Node.js binary the install recorded (`node` on PATH as
   root found it) to the release folder, and refuses unless every link on the way, the folder each
   is in, the release folder and every folder above them are root's and writable by no one else
   (a folder reached through a link is checked where it really is), and the release folder holds
   no global npm package besides its own npm and corepack, which a new folder would not have.
3. In a staging folder only root can enter, next to the release folder, it downloads
   `SHASUMS256.txt` and `SHASUMS256.txt.sig` from `https://nodejs.org/dist/v<version>/` and checks
   the signature with `gpgv`, against only the release keys the install copied, with its own empty
   GnuPG home; a signature by a revoked key fails. Only then does it download `node-v<version>-linux-<arch>.tar.xz` and check its
   SHA-256 against the line the signed file lists for it.
4. It unpacks the tarball as root (`--no-same-owner`), checks the binary answers the version, moves
   the folder beside the installed one and switches the links: a new link written beside each and
   renamed over it, so a link always leads to the old release or the new one. Should a link fail
   to switch, or the binary the links now lead to not answer the version, it switches them all
   back.
5. It removes or replaces no release folder: the one it replaced stays to switch back to by hand,
   and a unit or script written while an older one was current may still run it. A version whose
   folder is already there (unpacked by hand, left by a run that switched back, or one you switched
   back from) is refused before anything is downloaded: switch to it by hand, or remove it. Remove
   old folders by hand once nothing runs from them.
6. The daemon keeps running the old Node.js, and so do its jobs: the row shows a restart pending
   with the command (`sudo systemctl restart vespiary`), and refuses another Node.js update until
   then. The helper's own unit starts `node` through the same link, so its next run is on the new
   release.

A restart runs what started the daemon, so the row offers **Update** only when that is a link to
the release folder: `vespiary install service` writes the `node` on PATH that links to the running
binary into the unit (`ExecStart=` and the head of `PATH`). A unit written by an older
`install service`, which names the release folder's own binary, would keep the old release after a
restart, and the row says so: run `install service` again. The row also shows no **Update** while
the release folder holds global npm packages, or when the helper was installed with another
`node`. Rerun `install system-updates` with `--node` pointing to the same link as the service and
the existing `--user` and `--vespiary-home` values. The helper fetches straight from `nodejs.org`,
through no proxy.

A tarball unpacked straight into a prefix (`tar -C /usr/local --strip-components=1`, as the Coder
VM template does) has no folder to switch to, and replacing its files one by one would leave
`npm` half one version and half the other: the row shows the commands to update it by hand
instead. The Coder VM template installs its `node_version` again on every boot, so raise that
instead. Node.js from nvm, fnm, Volta, asdf or mise is that manager's, and in a container the
image's: the row says so.

`scripts/vendor-node-release-keys.mjs [<commit>]` refreshes the vendored keys from
[nodejs/release-keys](https://github.com/nodejs/release-keys), taking only the keys its README
lists as active releasers', each checked against its file name. A release signed by a key that is
not there fails with the key's id: refresh the keys, upgrade Vespiary and install the helper again.

## What it shows a command for

| Installed as                                      | Command                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent CLI in a prefix root owns                | `sudo env NODE_DISABLE_COMPILE_CACHE=1 npm install --global --prefix <prefix> --no-fund --no-audit --allow-scripts=<package> <package>@<version>`                                                                                                                                                                |
| An agent CLI baked into the image (`/opt/agents`) | Rebuild with `--build-arg CLAUDE_CODE_VERSION=<version>` (or `CODEX_VERSION`) and, once you reviewed the terms, `--build-arg ACCEPT_AGENT_TERMS=true`, or install a newer copy into the data volume with `vespiary install agents`                                                                               |
| An agent CLI from somewhere else                  | None: update it the way it was installed                                                                                                                                                                                                                                                                         |
| A system package                                  | `sudo apt-get update && sudo apt-get install --only-upgrade -y <package>`, `sudo pacman -Syu` (Arch does not support partial upgrades) or `sudo dnf upgrade -y <package>`                                                                                                                                        |
| A runtime from its own installer (Ollama)         | None: update it the way it was installed                                                                                                                                                                                                                                                                         |
| Node.js unpacked straight into a prefix           | In a new temporary folder: download the release's tarball and `SHASUMS256.txt` from nodejs.org, verify the exact tarball against `SHASUMS256.txt`, `sudo tar -xJf <tarball> -C <prefix> --strip-components=1 --no-same-owner`, then restart the service                                                          |
| Node.js from a release folder without the helper  | `sudo vespiary install system-updates`, after which the row has **Update**                                                                                                                                                                                                                                       |
| Node.js from a version manager                    | None: update it with that manager                                                                                                                                                                                                                                                                                |
| Anything in a container                           | Pull a newer Vespiary image                                                                                                                                                                                                                                                                                      |
| Vespiary from a release tarball, in an npm prefix | Download and verify the release tarball in a temporary directory, then run `npm install --global --prefix <prefix> ./vespiary-<version>.tgz` (with `sudo env NODE_DISABLE_COMPILE_CACHE=1` when root owns the prefix). Refresh the service units before restarting. The command appears when a release is known. |
| Vespiary from a git checkout                      | `git pull --ff-only`, `npm ci --omit=dev`, then refresh the service units before restarting.                                                                                                                                                                                                                     |
| Vespiary in Compose                               | Persist and verify the new `VESPIARY_IMAGE` pin using the deployment's Compose environment. See [Docker upgrades](deployment/docker.md#upgrades).                                                                                                                                                                |
| Vespiary on Kubernetes                            | Upgrade the Helm release using [the deployment's image pin](#upgrade-a-helm-deployment).                                                                                                                                                                                                                         |

The Vespiary command follows the [manual install](../README.md#quick-start). The tarball command
verifies the exact download before installing it and quotes shell paths. With `--engine-strict`, npm
changes nothing if the `node` on your PATH is too old. If you run npm directly, run `umask go-w` first so
Vespiary trusts the installed hooks.

For Compose, use the Compose files from the target release and prepare the host for
[review isolation](deployment/docker.md#review-isolation) before running the command.
Set `VESPIARY_IMAGE` in the deployment's environment file when updating manually.
For a shared PostgreSQL store, stop every Vespiary member across all hosts or releases
and wait for them to exit before starting any upgraded member.

### Upgrade a Helm deployment

Use the installed release name, the Vespiary chart and the release namespace. For a tag-pinned
deployment, run `helm upgrade <release> <chart> --reuse-values --set-string image.tag=<version>`.
For a digest-pinned deployment, resolve the new version's digest in the configured
`image.repository`, for example with
`docker buildx imagetools inspect --format '{{.Manifest.Digest}}' ghcr.io/ovflowd/vespiary:<version>`.
Pass `--set-string image.digest=sha256:<digest>` along with the new tag. The chart uses
`image.digest` whenever it is set.

The generated command reads the current values with Helm and `jq`. It uses Docker Buildx to
resolve the new digest for a digest-pinned deployment. Run it in the release's Kubernetes
context and namespace.

### Refresh systemd units

After installing a new Vespiary version, rerun `vespiary install service` with the
original service scope and options. For a system service, use
`sudo vespiary install service --systemd-system` with the existing `--user` and
`--home` and any `--config` override. For a user service, use
`vespiary install service --systemd-user` as the service user with the existing
`--home` and any `--config` override. If the installer succeeds and leaves the existing daemon
running, run `sudo systemctl restart vespiary` or `systemctl --user restart vespiary` in the matching
scope.
Follow the same steps if Updates shows a restart pending.

## Cluster update

On the primary, **Updates** shows owners and admins **Update the cluster** while a node runs another
version than the target, and one line once none does. Choose **Check all now** to refresh the
release candidate. The card shows the pinned target and **Planned steps** without draining or
installing, and after a rollout **Plan again** makes a new plan. **Update all** applies the newest release in the primary's report, or
brings satellites up to its running version when there is no newer candidate. With several nodes to update, a
node's own **Update** button limits the install to that node. A single satellite always targets the running primary.

```sh
vespiary updates cluster preview
vespiary updates apply vespiary
vespiary updates cluster status
vespiary updates cluster pause
vespiary updates cluster resume
vespiary updates cluster cancel
vespiary updates apply vespiary --node <id>
```

The plan survives restarts in the primary store. The primary goes first and must pass health checks
even when it needs no install. Satellites follow in ascending node ID order, one at a time. Current
satellites are skipped. One that is offline is listed and skipped too, so update it once it is back.
One that goes offline during the update gets 15 minutes to return before it is skipped. A pause
prevents new installs. Cancel releases a pending drain and ends the plan after any in-flight install
and recovery. Each control and transition is audited under `updates.cluster.*`. The admin endpoint
is `POST /updates/cluster` with an `action` of `preview`, `start`, `status`, `pause`, `resume` or
`cancel` and an optional `node`.

1. The primary drains the node and waits up to 15 minutes for leases and runner slots to clear.
   A timeout stops the plan without killing work. A pre-existing drain is preserved.
2. The node receives its exact version on its authenticated updates sync. It stages the GitHub
   release tarball after checking SHA256SUMS, installs with npm scripts disabled and keeps the
   previous tree for recovery. A published release and registry access are required on each node.
3. The restarted daemon checks the running version, runs `vespiary doctor --json`, verifies its
   configured tunnel (or uses HTTPS) and acquires and releases an isolated smoke lease through
   the lease endpoint. The probe never takes a user job. A successful node returns to its
   previous drain state.
4. A failed check or no healthy restart within five minutes triggers local rollback even when
   the new daemon cannot start. A verified rollback restores the original drain state and stops
   the rollout. If recovery is unavailable, the node stays drained. After 37 minutes without a
   verified result the primary stops waiting. Inspect the card, node logs and doctor before
   repairing the node and starting a fresh preview. Package rollback does not revert store data.

Version 0.3 [encrypts private chats](security.md#private-chats). New text is encrypted at once. What
was written before is encrypted about 10 minutes after the start, when an automatic rollback can no
longer happen, and in a cluster only once every running member has the new version and the same
[master key](configuration.md#the-master-key). Backups made until then hold it in plain text.

On SQLite, Vespiary then rewrites the database file once (`VACUUM`), so that no plain copy of the
old text stays in it, also not of what was cleared or pruned before. It answers nothing while that runs, longer for a larger database, and
needs free disk space of about twice the database's size. If that fails, as on a full disk, a log
line says so and the next start tries again.

Going back to a version without that encryption loses nothing, but it cannot read what is
encrypted. It shows `[Encrypted. Update Vespiary to read this.]` instead, to the person and the
orchestrator, and sends that notice in place of an answer not yet sent, which then counts as sent.
Let answers go out before you go back. The text is readable again once you update, and what the
older version wrote in plain text is encrypted then. An automatic rollback can also happen after
new text was encrypted.

Going back from 0.2 to 0.1 keeps people working. 0.1 knows no [groups](messaging.md#groups), so it
gives somebody in groups of your own, or in different groups per project, only the actions they
have in all their projects, and shows them as `observer`. It gives nobody more, except whoever is
in no group. 0.1 cannot say that, so there they can sign in again and read what belongs to no
project, such as nodes, settings and accounts. Remove them, or their passkeys, before you go back.
An automatic rollback does not wait for that. What you change in 0.1 about somebody's roles or
permissions counts when you update again; everybody else is back in their groups.

0.1 refuses every [token](security.md#tokens) that acts as its person, so what uses one gets a 401
until you update again, also after an automatic rollback. For what must work in 0.1 too, make a
token with `vespiary tokens create --role` on the server once 0.1 runs. It stops working when you
update to 0.3.0 again.

An older version shows your dashboard conversations as one thread, with an empty bubble for each
message you cleared. They are apart again when you update.

Let running jobs end before you go back: 0.1 pushes the commits their agents made without a
signature, which a host that requires signed commits refuses.

0.1.3 also rejects three settings it does not know: remove `mergeQueue.checkReaders`,
`mergeQueue.firstFixModel` (also from projects) and `executor.limits.cpuCores` first if you set
them. With the first two its merge queue fails, and with the third it replaces all executor
settings with their defaults.

### Deployment channels

- **Systemd** uses the root-owned global npm package under `/usr/local` or `/usr` and the system service.
  Run `sudo vespiary install system-updates` once per node with the correct user and home,
  and repeat after installing a new Vespiary package. The helper runs the new release's
  service installer to refresh the daemon, agent template, memory slice and broker socket,
  then restarts the daemon. It uses the Node.js its install checked and the npm that came with it,
  and a rollback restores the units it saved before the switch. A checkout or user service needs a
  manual upgrade.
- **Docker** uses the official image's daemon supervisor with a persistent writable data volume.
  It starts the new package in the container and remembers the healthy installation on the
  volume. It needs no Docker socket. Rebuild or pull the image for base OS and runtime changes.
  The supervisor prefers a higher version saved on the volume. See the
  [release candidate instructions](#move-to-010) before switching images.
- **Coder** nodes show the template path. Change the version in the workspace template and
  rebuild the workspace. Vespiary skips these installs.
- A missing channel
  blocks installation. An omitted lease protocol field means protocol 1.
  Incompatible lease requests receive a conflict with both versions before any job is assigned.

### Automatic satellite updates

Automatic updates default to off. To follow the running primary, including after an external
package or root helper update, set the primary's policy. For example, to start only from
23:00 through 01:59 UTC each day, use the following commands.

```sh
vespiary config set updates.cluster.window 23:00-02:00
vespiary config set updates.cluster.auto after-primary
```

Equal endpoints allow any start time. A started plan may finish outside the window. Automatic
mode checks the primary first and stops on a failure or cancellation until an admin intervenes
or the primary changes release. Set `updates.cluster.auto` to `off` to disable new automatic plans.

## Several nodes

Each node inspects itself, since every machine has its own versions. Members that share PostgreSQL
read and write their reports and requests in the shared store. A satellite sends its report to the
primary every 30 seconds (`POST /cluster/updates` with its `node` token) and gets back its pending
request and whether to check now. The primary closes the request, undrains the node and audits the
outcome when the satellite reports it. A satellite takes requests and checks only from its primary:
its own API refuses to apply, cancel or check another node.

Each node runs its own requests, so only that node can say whether it has started installing.
Cancelling this node's request closes it at once. Cancelling another node's request (`202`,
`{ "cancelling": true }`) only marks it, and the node stays drained until that node answers: a
member sharing the store closes the request itself on its next round, and a satellite lets go of it
on its next sync, after which the primary closes it, undrains the node and audits `updates.cancel`.
The cancel is audited when you ask for it (`updates.cancel.request`). If the node had already
started installing, the install finishes and is audited as `updates.applied`, and the node stays
drained until then. An outcome that arrives for a request no longer pending is still audited as
`updates.applied`, marked `late`.

A node that does not come back keeps its request: cancelled, it stays `cancelling`, and one that
was installing cannot be cancelled. Either way the node stays drained and takes no other update.
The way out is to remove the node (`vespiary nodes rm <id>`, which refuses while it still holds
jobs), which drops the request and audits it as `updates.cancel`. A satellite then needs a
[new token](cluster.md#satellites) to rejoin. A node that rejoins later starts with no request.

Nodes can show the same version and still run different code, for example when one was installed
from an older checkout of `main`. So a satellite also reports its build, a short id of its code and
its pinned dependencies. When it is not the build of the node you ask, `vespiary nodes ls` shows
`(other build)` after the version and the node's card **Other build**. The card's **Info** has the
id, as `vespiary version --json` has on each machine. This is a warning only, and the node keeps
taking jobs. A [cluster update](#cluster-update) installs published releases and skips a node that
is on the right version, so it does not fix a different build: install the same code on both. For a
node that runs as your own user service on a Linux machine you can open with `ssh`,
[`vespiary nodes add <name> --ssh <host>`](cluster.md#adding-a-machine-over-ssh) does that. Older
satellites and members that share PostgreSQL report no build, and nothing is shown for them.

Members that share the store write a request only over the state they read, so two members never
both queue an update for one node, and none writes back a request another closed meanwhile.

If a node reports `These settings come from a newer Vespiary. Update this node first`, it
cannot read the stored chat settings. It uses defaults, connects no chat apps and refuses edits.
`vespiary config export` omits the section with a warning. The stored settings and chat history
remain intact. Bring the node to the same version as the other members before exporting.

A satellite's report, the commands in it included, is the satellite's own word: the primary checks
its shape and length, not its content. Read a command before you copy it from a satellite you do not
trust as much as the primary.

## Security

- Only admins can check, update or cancel. Readers see the versions.
- The daemon gains no privilege of its own: it writes only what its user could already write, and it
  never runs `sudo` or a package manager's install. Under the systemd unit, `ProtectSystem=full`
  keeps `/usr` read-only for it anyway. With the [system package helper](#system-packages)
  installed, it may start one root unit for approved system packages and Node.js upgrades or
  for [rolling releases](security.md#rolling-releases) authorized by the primary.
- An agent CLI update runs npm, and with it the package's install scripts, as the daemon's user. That is the
  same trust `vespiary install agents` already takes: an admin chooses to install that package from
  the registry the daemon's npm is configured for (its `~/.npmrc`).
- Looking Vespiary's own version up sends nothing but the `GET` to GitHub's API, and the commands it
  shows install a release tarball only after checking it against the release's `SHA256SUMS`. Run
  `gh attestation verify` on it too if you want its build provenance or its SBOM
  ([security.md](security.md#supply-chain)).
- npm, the install scripts, the `--version` probes and the package manager queries get the daemon's
  environment without secrets (`PATH`, `HOME`, locale, proxies), never provider credentials.
- With an [agent user](security.md#agent-user), jobs see the CLIs under `~/.local` read-only, so a
  job cannot change the CLI the next job runs; only the daemon updates it.

## Commands and routes

```sh
vespiary updates ls [--node <id>] [--all] [--security]
vespiary updates releases <vespiary|claude|codex>
vespiary updates check [--node <id>]
vespiary updates apply claude [--node <id>] [--version 2.1.0] [--after-drain] [--yes]
vespiary updates apply system [--node <id>] [--after-drain] [--yes]
vespiary updates apply node [--node <id>] [--after-drain] [--yes]
vespiary updates cancel [--node <id>]
```

| Route                            | Who  | What                                                                                                                                                                                                                                         |
| -------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /updates`                   | R    | Every node with its last report, its components' security advisories included, and its pending request                                                                                                                                       |
| `POST /updates/check`            | A    | `{ node? }`: check this node now, or ask another to on its next round                                                                                                                                                                        |
| `POST /updates/apply`            | A    | `{ node?, target, version?, mode: now\|after-drain, confirm }`, `confirm` repeating `target`; `system:packages` takes no version and files an approval, as does `system:node`, whose version, if given, must be the latest the node reported |
| `DELETE /updates/requests/:node` | A    | Cancel a node's pending update before it installs: `204` here, `202` while another node lets go                                                                                                                                              |
| `POST /cluster/updates`          | node | A satellite's sync                                                                                                                                                                                                                           |
