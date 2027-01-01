# Updates

Every node reports what it runs: Vespiary, the agent CLIs (Claude Code and Codex), the system tools
it relies on (Node.js, git, tmux, bubblewrap, and the OpenSSH client and Docker when they are there)
and Ollama when it is there. Next to each it shows the latest version and its source.

On **Updates**, each node shows when it last checked. The list has the available updates, pending
restarts, missing system tools and components with a fix for a
[security advisory](#security-advisories), which come first. A node's warning badge says what could
not be checked. On **Nodes**, **Update** shows one node's list and **Info** every component,
optional CLIs you haven't installed included.

The page icon on a component's row opens its **Release notes**, newer than yours up to the target,
newest first. Long notes have a search and **Security fixes only**. For system tools, follow
**Upstream changelog**. Notes for Vespiary, Claude Code and Codex come from up to 30 recent GitHub
releases, cached for six hours. `vespiary updates releases vespiary` prints them.

`vespiary updates ls` lists updates, `--all` the full inventory and `--security` what has an
advisory.

Vespiary updates [itself across a cluster](#cluster-update) and an agent CLI it can write to. On
Debian and Ubuntu, with a root [helper](#system-packages) and an approval, it also upgrades its
system packages and a [Node.js from nodejs.org](#nodejs). For the rest it shows the command to run.

## Upgrade to 0.3.0

Skip this section for a new installation.

Before you update:

1. [Move to Node.js 26](#move-to-nodejs-26). The version you have runs on it too.
2. Back up the database, `master.key` and `config.yaml`. Before 0.3.0, `vespiary backup <file>`
   covers SQLite only, as a plain file. Back PostgreSQL up with `pg_dump`.
3. With PostgreSQL, change a password of `change-me`: 0.3.0 does not start with it.
4. Read [which chat accounts are removed](#chat-accounts-are-removed). From 0.1 or a release
   candidate, read the [0.2.1 upgrade notes](../CHANGELOG.md#021-2026-12-30) too: passkeys on a port
   other than Vespiary's own need that address in `dashboard.origins` first.
5. **Tokens with a role and no person stop working** and get a 401, `/metrics` scrapers and other
   machines' CLIs included. Convert each under **System → API tokens** or with
   `vespiary tokens convert <id>`, or make a new one
   ([how](security.md#converting-an-old-token)), before or after. `vespiary doctor` names them.
6. **No API token changes people or sign-ins any more.** Run scripts that do so with the CLI on the
   server ([what no token changes](security.md#what-no-token-changes)).
7. **Your own tokens can now approve landings as you** where their permissions allow
   ([which](security.md#tokens)). Revoke those you would not trust with that.

Then update: [Update the cluster](#cluster-update), or by hand on
[bare metal](deployment/bare-metal.md#upgrades), [Docker](deployment/docker.md#upgrades),
[Kubernetes](deployment/kubernetes.md#upgrades), [Coder](deployment/coder.md#upgrades),
[macOS](deployment/macos.md#update-and-uninstall) or
[Windows](deployment/windows.md#restart-update-and-uninstall). Update satellites too. With
PostgreSQL shared by several members, stop every member before starting any on 0.3.0.

After the update:

1. [Run `vespiary install service` again](#refresh-systemd-units). Where you installed the
   [system update helper](#system-packages), run `vespiary install system-updates` again too.
2. On runner nodes, run `vespiary install runners` with the options of the first install, then
   restart the idle slots.
3. Sign in once more on each browser and installed app, and reload tabs left open.
4. Make a [backup](deployment/bare-metal.md#backups) and save its key
   (`vespiary backup-key show`). Without the key a backup is lost with the machine.
5. Run `vespiary doctor` on each node.

What happens by itself:

- The first start builds a search index and answers nothing until then: about 20 seconds with
  50,000 jobs, longer on a slow disk. On PostgreSQL the index needs the extension `pg_trgm`, which
  Vespiary adds if its role may. Otherwise `vespiary doctor` says what to do.
- [Private chats](security.md#private-chats) are encrypted. Older ones follow about 10 minutes after
  the start, in a cluster once every running member has the new version and the same
  [master key](configuration.md#the-master-key). **Backups made until then hold them in plain
  text:** delete them when you no longer need them.
- SQLite then rewrites its file once (`VACUUM`), at a moment when no job runs or, where jobs never
  stop, a day later. Meanwhile nothing is written and most requests (CLI, agents, API actions) wait
  until it is done; only some dashboard pages may still load. It needs free space of about twice the
  database's size. The log says when it starts and ends. If it fails, the log says so and the next start tries
  again.
- Follow-up clean-up is on where no agent (`swarm`) setting was ever saved, and uses your
  provider's usage. Turn `swarm.review.autoCleanUp` off to stop it. Where such a setting was saved,
  it stays off.
- A node with less than 5 GiB free (`janitor.minFreeGb`), or than what is left at
  `diskCriticalPct` if that is less, starts no jobs until there is room.

The [changelog](../CHANGELOG.md) lists every change.

### Chat accounts are removed

**The upgrade removes every chat account that nothing shows to be its person's own.** Its notices
and approvals stop until it is linked again. To people without it, a message from it is a
stranger's.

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

## Going back to an older version

### To 0.3.0

Remove the tokens that belong to one project first (the project page, **Remove token**): 0.3.0 does
not know that they do, and lists them with the shared Git accounts.

### To 0.2.2

You can go back without restoring the backup. Keep Node.js 26, or go back to 24 with it. On 0.2.2:

- The removed chat accounts stay removed. Restore the backup to get them back.
- A settings section saved on 0.3.0 with a setting 0.2.2 does not know is read as its defaults.
  Write down `dashboard.origins`, `dashboard.rpId` and `dashboard.sessionTtlHours` first: without
  them a dashboard behind a proxy refuses sign-in, and `vespiary config set` on the server sets them
  again. The same goes for `janitor` and for the merge queue with a local repair model set.
- Remove `store.synchronous` and `store.cache` from `config.yaml`: 0.2.2 does not start with them.
- Role tokens that 0.3.0 stopped work again.
- Private chat text that 0.3.0 encrypted, older chats included, reads as
  `[Encrypted. Update Vespiary to read this.]`, to the person and the orchestrator. An answer not
  yet sent goes out as that notice and counts as sent, so let answers go out first. The text is
  readable again once you update, and what 0.2.2 wrote in plain text is encrypted then. An
  automatic rollback can also happen after new text was encrypted.
- **Allow orchestrator to approve** does nothing. The switch stays saved and works again after you
  upgrade again.

### From 0.2 to 0.1

**0.1 can give a person in no [group](messaging.md#groups) more than 0.2 does.** There they can sign
in again and read what belongs to no project, such as nodes, settings and accounts. Remove them, or
their passkeys, before you go back. An automatic rollback does not wait for that.

- Everybody else keeps working, and gets no more than before. 0.1 knows no groups: somebody in
  groups of your own, or in different groups per project, has only the actions they have in all
  their projects, and shows as `observer`. What you change in 0.1 about somebody's roles or
  permissions counts when you update again.
- 0.1 refuses every [token](security.md#tokens) that acts as its person, so what uses one gets a 401
  until you update again. For what must work in 0.1, make a token with
  `vespiary tokens create --role` on the server once 0.1 runs. It stops working when you update to
  0.3.0 again.
- Encrypted private chat text reads as the notice above.
- Your dashboard conversations show as one thread, with an empty bubble for each message you
  cleared. They are apart again when you update.
- Let running jobs end first: 0.1 pushes the commits their agents made without a signature, which a
  host that requires signed commits refuses.
- 0.1.3 does not know `mergeQueue.checkReaders`, `mergeQueue.firstFixModel` (also in projects) or
  `executor.limits.cpuCores`. Remove them first. With the first two its merge queue fails, and with
  the third it replaces all executor settings with their defaults.

## Move to 0.1.0

The 0.3.0 release candidates (`0.3.0-rc.1` to `rc.12`) came before 0.1.0, where the numbering
started again. You no longer need to stop at 0.1.0: [upgrade to 0.3.0](#upgrade-to-030). Then:

- Check [passkey ownership](security.md#the-dashboard) before letting people sign in.
- On runner hosts, run `vespiary runners doctor`, and
  [reinstall](security.md#remote-runners-are-untrusted) what it flags.
- If Claude Code blocks every Bash call, check for a
  [stale hook](security.md#recovering-a-stale-hook).

## Move to Node.js 26

Vespiary 0.3.0 needs Node.js 26.13 or later. The Docker image has it, so Docker, Compose and Helm
need nothing. Everywhere else, move to Node.js 26 before you update Vespiary.

1. Drain the node with `vespiary nodes drain <id>` on the primary and wait until it runs nothing.
2. Install Node.js 26 the way you installed Node.js 24. The **Update** button for Node.js stays
   within the major version, so it cannot do this. On Debian and Ubuntu, the build from nodejs.org
   also needs `apt-get install -y libatomic1`. If `/usr/local/bin/node` links to a
   [release folder](#nodejs), unpack the new folder beside the old one and point the links for
   `node`, `npm` and `npx` to it.
3. With nvm, or if `readlink -f "$(command -v vespiary)"` names a folder of the old Node.js, that
   folder holds Vespiary too. [Install it again](#vespiary-in-the-folder-of-the-old-nodejs) with
   the new one.
4. If `node` has another path now, repeat what wrote the old one down, with the options you used
   before: `vespiary install service`, and as root `vespiary install system-updates` and the unit of
   the [signer](deployment/bare-metal.md#commit-signing), which
   `vespiary signer setup --print-unit --group vespiary` prints.
5. Restart with `sudo systemctl restart vespiary`, and `vespiary-signer` too if you have it.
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

Without nvm, leave out its two lines. The old copy stays in the old folder. Reinstall agent CLIs you
had there with npm too.

## Where the versions come from

| Component                          | Installed                                                                        | Latest                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code, Codex                 | The package manager, else `<cli> --version`                                      | The package manager’s candidate, else the npm registry (tag `latest`)                                                              |
| git, tmux, bubblewrap, ssh, Docker | The package manager (apt, pacman, rpm), else `--version`                         | The package manager's candidate from local lists, including upgrades available in the dnf cache                                    |
| Node.js                            | The package manager, else the running `node`                                     | The package manager, else the newest release of the same major on nodejs.org                                                       |
| Vespiary                           | The running version, and the one on disk (a restart is pending when they differ) | The latest [GitHub release](https://github.com/ovflowd/vespiary/releases) (never a draft; a pre-release only for one). Not on npm. |
| Ollama                             | The package manager, else `ollama --version`                                     | The package manager, else its latest [GitHub release](https://github.com/ollama/ollama/releases)                                   |

For a CLI owned by pacman, apt, dnf or Homebrew, copy the upgrade command and run it on the node.
**Waiting for the distro package** means npm has a newer release than your local package lists.
For an unrecognized installation, follow the link to the update instructions.

A node checks installed versions a minute after it starts and every 15 minutes, and latest versions
at most every 6 hours. A failed lookup keeps the last answer and shows the error. **Check now**
(`vespiary updates check`) looks everything up again. Lookups send no credentials: a plain `GET`
with a `vespiary/<version>` user agent.

Vespiary's own version comes from
`GET https://api.github.com/repos/ovflowd/vespiary/releases/latest`. A node on a pre-release reads
the list of releases instead, and follows newer candidates of its release line and newer stable
releases. Until something newer is out, it shows as a pre-release, not as up to date.

These calls share GitHub's limit of 60 unauthenticated requests an hour per address. After a `403`
or `429`, the node keeps its last answer and waits as long as GitHub says, also for **Check now**.
A `404` means nothing is released yet. Ollama from its own script or app is compared with its latest
release and shows no command: update it the way you installed it.

## Security advisories

Each node asks which published advisories affect the exact versions it has installed, and shows
only those:

| Component                                                                 | Where                                                                                                                       | Matched by                                                                                    |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Claude Code, Codex                                                        | [OSV](https://osv.dev), ecosystem `npm` (`@anthropic-ai/claude-code`, `@openai/codex`): GitHub's reviewed advisories        | OSV, against the installed version                                                            |
| git, tmux, bubblewrap, ssh, Docker, Node.js from apt, on Debian or Ubuntu | OSV, the release's ecosystem from `/etc/os-release` (such as `Debian:12`), under the source package that `dpkg-query` names | OSV, against the source version, so a fix the distribution backported counts as fixed         |
| Node.js from anywhere else (nvm, a tarball, the image, pacman, dnf)       | The Node.js security working group's [database](https://github.com/nodejs/security-wg/tree/main/vuln/core)                  | Vespiary: in an entry's `vulnerable` range and not in its `patched` one, as semver reads them |

**What is not looked up:**

- Vespiary itself is in no advisory database yet. Its security fixes are in its
  [releases](https://github.com/ovflowd/vespiary/releases) and [SECURITY.md](../SECURITY.md).
- System packages from pacman or dnf, and a container image's.
- Anything from apt on a derivative with no OSV ecosystem, such as Mint.
- Packages from third-party apt repositories (`docker-ce`, Ollama): OSV finds nothing for them.
  NodeSource's Node.js is the exception, matched as upstream's.

A distribution's Node.js build is matched against its distribution's advisories. Debian and Ubuntu
notices (`DSA-…`, `DLA-…`, `USN-…`) are left out, since the per-CVE records cover them. So are
Node.js advisories for other platforms only.

Each advisory has its id and aliases, the database's severity (else from its CVSS 3 score), a
one-line summary, the first version that fixes it, if any, and a link. A component keeps at most 40,
those with a fix and the most severe first.

Where it shows:

- **Updates** lists a component with a fixable advisory even when it is otherwise up to date.
  **Security only** lists the components with advisories, fixed or not, then the nodes that failed
  or skipped the lookup. A node whose lookup failed is never called up to date. A system package
  keeps its command (apt's lists may be stale). An agent CLI says which version fixes it and to
  **Check now**. The Nodes page counts updates only; a node's **Info** has the advisories.
- `vespiary updates ls` has a `SECURITY` column (`3 (2 fixable)`) and lists the fixable advisories.
  `--security` lists every component with an advisory and every advisory, in `--json` too. It cannot
  be combined with `--all`. `--json`, `GET /updates` and the MCP `updates_status` tool have them in
  `items[].advisories`, and `report.advisories` says how the lookup went.
- Doctor's `security advisories` check warns about each one with a fix.
- The Overview raises `updates.security` for a node with new fixable advisories, and
  `updates.security.resolved` when none is left.

A node keeps the answers for 12 hours, and asks at once about a changed version. **Check now** asks
again, at most every 5 minutes. A failed lookup never holds up the updates check: the node keeps its
last answers, says "couldn't check security advisories" with the reason, and tries again later.

Each node sends its package names and versions and its OS release to `api.osv.dev`, and reads the
Node.js database from `raw.githubusercontent.com`
([exactly what](security.md#security-advisory-lookups)). To ask nothing, set `updates.advisories` to
`false` ([configuration](configuration.md#updates)) on each node: the dashboard's setting is the
primary's, and a satellite reads its own.

## What Vespiary updates itself

An agent CLI whose files the daemon's user can write:

- npm installs under a prefix the daemon owns, such as `~/.local` from `vespiary install agents`;
- Claude Code's native install in the daemon's home.

It uses the same install plan as `vespiary install agents`. For npm it runs only the agent
package's own install scripts, and for a native install the vendor's install script. Both get the
daemon's environment without secrets and 10 minutes.

How an update goes:

1. An admin asks for it and types the target (`agent:claude`) to confirm. The CLI asks too, unless
   `--yes`.
2. The node is drained, unless it already was, so it leases no new jobs.
3. With `now` (the CLI's default), the request is refused while a job on that node uses the CLI.
   With `after-drain` (the dashboard always), the node waits until no job uses it. It installs only
   while it is drained as the primary sees it, and undraining it then is refused (`409`): cancel the
   update instead.
4. The node installs the version that was latest when you asked, checks that the binary answers
   `--version` and records the outcome. A failed install is not retried.
5. A node the update drained takes jobs again, whether it worked or not. A node that was already
   drained stays drained, also if you drained it yourself while the update was pending.

A pending update can be cancelled until it starts installing. One update at a time per node. A
version is an exact `x.y.z` or `latest`, or `stable` for Claude Code. Requests and outcomes are
audited (`updates.apply`, `updates.applied`). Orchestrators that run on that node with that CLI keep
the old version until they restart; the outcome names each.

## System packages

Off by default. On a Debian or Ubuntu node outside a container, root can let the daemon upgrade the
system packages Vespiary depends on, with apt, without giving it root:

```sh
sudo vespiary install system-updates      # --user and --vespiary-home if not vespiary and /var/lib/vespiary
sudo vespiary install system-updates --print   # only shows what it writes; with --remove, what it takes out
sudo vespiary install system-updates --remove
```

It writes these root-owned files, and no sudoers entry or setuid binary:

| File                                                    | What it is                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/usr/local/libexec/vespiary/system-update.mjs`         | The entry point. Its imports come from the same root-owned folder.                               |
| `/usr/local/libexec/vespiary/package-release.mjs`       | Vespiary package installation, health watchdog and rollback                                      |
| `/usr/local/libexec/vespiary/release-provenance.mjs`    | The [release check](security.md#release-verification) of that installation                       |
| `/usr/local/libexec/vespiary/system-helper-*.mjs`       | Request validation, downloads and [Node.js updates](#nodejs)                                     |
| `/usr/local/libexec/vespiary/node-release-keys.asc`     | The release keys a Node.js update checks against                                                 |
| `/etc/vespiary/system-update.json`                      | The daemon's user and uid, the request and result files, the keys and the Node.js binary         |
| `/etc/systemd/system/vespiary-system-update.service`    | A oneshot unit, never enabled, that runs the helper as root with a Node.js only root can replace |
| `/etc/polkit-1/rules.d/50-vespiary-system-update.rules` | Lets the daemon's user `start` that unit, and nothing else                                       |

It also makes `/var/lib/vespiary-system-update`, where only root writes the result. It needs polkit
0.106 or later (`polkitd`). Upgrading Vespiary does not change the installed helper: run the install
again. Doctor's `system updates` check says whether it is installed and how its last run went.
[Cluster updates](#cluster-update) refuse a helper that does not check a release's
[build provenance](security.md#release-verification), until you install it again.

A node offers the installed packages with a newer candidate in apt's lists among `bubblewrap`,
`ca-certificates`, `gh`, `git`, `glab`, `libatomic1`, `nodejs`, `openssh-client`, `polkitd`, `tmux`
and `uidmap`. Docker and Ollama are left out: replacing them stops what runs on them. **Updates**
lists them under **System packages**, with **Apply** or the command to install the helper.
Elsewhere (pacman, dnf, a container) it shows the commands.

How a run goes:

1. An admin asks (**Apply**, or `vespiary updates apply system [--node <id>]`) and types
   `system:packages`. Vespiary files an approval, `updates.system`, naming the node and every
   package with its installed and candidate version.
2. Someone approves it with [their passkey](security.md#sensitive-actions) on the dashboard, with
   `vespiary approvals approve <ref>` or with their own [token](security.md#tokens). Chat can only
   deny it. Denying or letting it expire cancels the request.
3. The node is drained and waits until no job runs there at all.
4. The daemon writes `<data folder>/system-update/request.json` (`0600`):
   `{ "version": 2, "id": "<request id>", "packages": ["git", "tmux"] }`. It starts the unit and
   reads the result.
5. The helper takes only a small regular file that the daemon's user owns and no one else can write,
   reached through no link. It refuses other fields and packages off the allowlist. Then it runs
   `apt-get update` and
   `apt-get install --only-upgrade --no-remove --no-install-recommends -y <packages>`, keeping
   changed config files. Output goes to `journalctl -u vespiary-system-update`.
6. The node records the outcome and takes jobs again if the request drained it. A tmux upgrade
   leaves sessions on the old server: restart the orchestrators (`vespiary orchestrator restart`).

apt installs the candidate it has after `apt-get update`, which may be newer than the one approved.
It may install dependencies but never removes a package: the run fails instead. It also fails, with
nothing upgraded, when any apt source of the host cannot be fetched. systemd stops a run after 35
minutes. A satellite runs its own helper, once the primary hands it the approved request.

The install stores the data folder with its links resolved, and refuses a folder that the daemon's
user does not own. **Without an [agent user](security.md#agent-user), agent jobs run as the daemon's
user and could start the helper without an approval.**
[security.md](security.md#system-package-upgrades) has the trust boundary.

## Node.js

The same helper can update a Node.js from a nodejs.org tarball, with the same approval, when it is
unpacked whole into a release folder (`node-v<version>-linux-<arch>`) and reached through a link:
`/usr/local/bin/node` (with `npm` and `npx`) into `/opt/node-v26.14.0-linux-x64`, or a link such as
`/opt/node/current` to the folder. The row then shows **Update**, and
`vespiary updates apply node [--node <id>]` asks for it. It moves only to the newest release of the
same major version, never to an older one.

After the approval, drain and wait, as for system packages:

1. The daemon writes `{ "version": 2, "id": "<request id>", "node": "26.15.1" }`. The helper takes
   nothing else from it.
2. The helper follows the links from the recorded binary. It refuses unless every link, release
   folder and folder above them is root's and writable by no one else, and the release folder holds
   no global npm package besides npm and corepack.
3. It downloads `SHASUMS256.txt` and its signature from nodejs.org and checks them against only the
   installed release keys. Then it downloads the tarball and checks its SHA-256.
4. It unpacks the tarball beside the installed folder and switches the links. If a link does not
   switch or the new binary does not answer, it switches them all back.
5. It removes no release folder. Remove old ones once nothing runs from them. A version whose folder
   already exists is refused: switch to it by hand, or remove it.
6. The daemon and its jobs keep the old Node.js until the restart the row shows
   (`sudo systemctl restart vespiary`).

The row offers no **Update** when:

- the service starts the release folder's own binary, as units from an older `install service` do:
  run `install service` again;
- the release folder holds global npm packages;
- the helper was installed with another `node`: rerun `install system-updates` with `--node` naming
  the same link as the service, and the same `--user` and `--vespiary-home`;
- the tarball was unpacked straight into a prefix (`tar -C /usr/local --strip-components=1`);
- Node.js is from nvm, fnm, Volta, asdf or mise, or from a container image.

The Coder VM template installs its `node_version` on every boot, so raise that instead. The helper
downloads straight from `nodejs.org`, through no proxy.

`scripts/vendor-node-release-keys.mjs [<commit>]` refreshes the vendored keys from
[nodejs/release-keys](https://github.com/nodejs/release-keys). A release signed by a missing key
fails with the key's id: refresh the keys, upgrade Vespiary and install the helper again.

## What it shows a command for

| Installed as                                      | Command                                                                                                                                                                                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent CLI in a prefix root owns                | `sudo env NODE_DISABLE_COMPILE_CACHE=1 npm install --global --prefix <prefix> --no-fund --no-audit --allow-scripts=<package> <package>@<version>`                                                                                      |
| An agent CLI baked into the image (`/opt/agents`) | Rebuild with `--build-arg CLAUDE_CODE_VERSION=<version>` (or `CODEX_VERSION`) and, once you reviewed the terms, `--build-arg ACCEPT_AGENT_TERMS=true`, or install a newer copy into the data volume with `vespiary install agents`     |
| An agent CLI from somewhere else                  | None: update it the way it was installed                                                                                                                                                                                               |
| A system package                                  | `sudo apt-get update && sudo apt-get install --only-upgrade -y <package>`, `sudo pacman -Syu` (Arch does not support partial upgrades) or `sudo dnf upgrade -y <package>`                                                              |
| A runtime from its own installer (Ollama)         | None: update it the way it was installed                                                                                                                                                                                               |
| Node.js unpacked straight into a prefix           | In a new temporary folder: download the tarball and `SHASUMS256.txt` from nodejs.org, verify the tarball, `sudo tar -xJf <tarball> -C <prefix> --strip-components=1 --no-same-owner`, then restart the service                         |
| Node.js from a release folder without the helper  | `sudo vespiary install system-updates`, after which the row has **Update**                                                                                                                                                             |
| Node.js from a version manager                    | None: update it with that manager                                                                                                                                                                                                      |
| Anything in a container                           | Pull a newer Vespiary image                                                                                                                                                                                                            |
| Vespiary from a release tarball, in an npm prefix | Download and verify the release tarball, then `npm install --global --prefix <prefix> ./vespiary-<version>.tgz` (with `sudo env NODE_DISABLE_COMPILE_CACHE=1` when root owns the prefix). Refresh the service units before restarting. |
| Vespiary from a git checkout                      | `git pull --ff-only`, `npm ci --omit=dev`, then refresh the service units before restarting.                                                                                                                                           |
| Vespiary in Compose                               | Persist and verify the new `VESPIARY_IMAGE` pin using the deployment's Compose environment. See [Docker upgrades](deployment/docker.md#upgrades).                                                                                      |
| Vespiary on Kubernetes                            | Upgrade the Helm release using [the deployment's image pin](#upgrade-a-helm-deployment).                                                                                                                                               |

The tarball command checks the exact download against the release's `SHA256SUMS`, not its
[build provenance](security.md#release-verification). With
`--engine-strict`, npm changes nothing if your Node.js is too old. If you run npm yourself, run
`umask go-w` first so Vespiary trusts the installed hooks.

For Compose, use the Compose files from the target release and prepare the host for
[review isolation](deployment/docker.md#review-isolation) before running the command.
Set `VESPIARY_IMAGE` in the deployment's environment file when updating manually.
For a shared PostgreSQL store, stop every Vespiary member across all hosts or releases
and wait for them to exit before starting any upgraded member.

### Upgrade a Helm deployment

For a tag-pinned deployment, run
`helm upgrade <release> <chart> --reuse-values --set-string image.tag=<version>` in the release's
namespace. For a digest-pinned one, also pass `--set-string image.digest=sha256:<digest>`, since the
chart uses the digest whenever it is set. Resolve it with
`docker buildx imagetools inspect --format '{{.Manifest.Digest}}' ghcr.io/ovflowd/vespiary:<version>`.

The generated command reads the current values with Helm and `jq`, and uses Docker Buildx for the
digest.

### Refresh systemd units

After installing a new version, run `vespiary install service` again with the original options: for
a system service `sudo vespiary install service --systemd-system` with the existing `--user`,
`--home` and `--config`, for a user service `vespiary install service --systemd-user` as that user.
If it leaves the old daemon running, restart it with `sudo systemctl restart vespiary` or
`systemctl --user restart vespiary`. Do the same when **Updates** shows a restart pending.

## Cluster update

On the primary, **Updates** shows owners and admins **Update the cluster** while a node runs another
version than the target. **Check all now** refreshes the release. The card shows the target and the
**Planned steps** before anything changes, and **Plan again** remakes them after a rollout.
**Update all** installs the newest release in the primary's report, or brings satellites up to the
primary's version when there is none newer. A node's own **Update** limits it to that node.

```sh
vespiary updates cluster preview
vespiary updates apply vespiary
vespiary updates cluster status
vespiary updates cluster pause
vespiary updates cluster resume
vespiary updates cluster cancel
vespiary updates apply vespiary --node <id>
```

**Members that share PostgreSQL cannot roll to a new release this way.** Drain the cluster, stop all
of them and [upgrade them together](deployment/bare-metal.md#several-nodes).

The primary goes first and must pass health checks even when it needs no install. Satellites follow
one at a time, in node ID order. Current ones are skipped. An offline one is skipped too, so update
it once it is back; one that goes offline during the update has 15 minutes to return. A pause
prevents new installs. Cancel releases a pending drain and ends the plan after any install in
flight. The plan survives restarts and is audited (`updates.cluster.*`).

For each node:

1. The primary drains it and waits up to 15 minutes for its jobs and runner slots. A timeout stops
   the plan without killing work.
2. The node downloads the release tarball, checks it against `SHA256SUMS` and its
   [build provenance](security.md#release-verification), which needs `api.github.com`, installs it
   with npm scripts off and keeps the old tree.
3. The restarted daemon checks its version, runs `vespiary doctor`, checks its connection and takes
   and releases a test lease. No user job is used. Then it returns to its previous drain state.
4. A failed check, or no healthy restart within five minutes, rolls it back and stops the rollout.
   If that is not possible, the node stays drained. After 37 minutes without a result the primary
   stops waiting: check the card, the node's logs and `vespiary doctor`, then start a new preview.
   A rollback does not revert stored data.

### Deployment channels

- **Systemd:** a root-owned global npm install under `/usr/local` or `/usr` with the system service
  and the [helper](#system-packages) (`sudo vespiary install system-updates`, again after each new
  version). The helper installs the release, refreshes the units and restarts the daemon, and a
  rollback restores the saved units. A checkout or user service needs a manual upgrade.
- **Docker:** the official image's supervisor installs the release into the data volume, with no
  Docker socket. It prefers a higher version saved there over the image's. Pull or rebuild the image
  for OS and runtime changes.
- **Coder:** change the version in the workspace template and rebuild the workspace.

A node without one of these cannot be updated this way.

### Automatic satellite updates

Off by default. To have satellites follow the running primary, for example only between 23:00 and
02:00 UTC:

```sh
vespiary config set updates.cluster.window 23:00-02:00
vespiary config set updates.cluster.auto after-primary
```

Equal endpoints allow any time, and a started plan may finish outside the window. A failure or
cancellation stops automatic plans until an admin steps in or the primary changes release.
`updates.cluster.auto off` turns them off.

## Several nodes

Each node inspects itself. Members that share PostgreSQL keep reports and requests in the store. A
satellite sends its report to the primary every 30 seconds and gets back its pending request. It
takes requests only from its primary: its own API refuses to apply, cancel or check another node.

Only a node can say whether it has started installing. Cancelling this node's request closes it at
once. Cancelling another node's (`202`, `{ "cancelling": true }`) leaves the node drained until it
answers. If it had started installing, the install finishes. A node that does not come back keeps
its request and stays drained: remove it (`vespiary nodes rm <id>`, which refuses while it holds
jobs). A satellite then needs a [new token](cluster.md#satellites) to rejoin.

Nodes can show the same version and run different code, such as two checkouts of `main`.
`vespiary nodes ls` then shows `(other build)` and the card **Other build**
(`vespiary version --json` has the id). It is only a warning. A [cluster update](#cluster-update)
does not fix it: install the same code on both, such as with
[`vespiary nodes add <name> --ssh <host>`](cluster.md#adding-a-machine-over-ssh) for a user service.
Older satellites and shared-store members report no build.

A node that says `These settings come from a newer Vespiary. Update this node first` cannot read the
stored chat settings. It connects no chat apps and refuses edits, and `vespiary config export` omits
the section. The stored settings and history stay intact. Update it to the others' version.

**A satellite's report, commands included, is its own word.** The primary checks its shape, not its
content. Read a command before you copy it from a satellite you do not trust as much as the primary.

## Security

- Only admins can check, update or cancel. Readers see the versions.
- The daemon writes only what its user could already write, and never runs `sudo` or a package
  manager's install. With the [system package helper](#system-packages), it may start one root unit
  for approved packages and Node.js upgrades, or [rolling releases](security.md#rolling-releases)
  authorized by the primary.
- An agent CLI update runs the package's install scripts as the daemon's user, from the registry its
  npm is configured for. That is the trust `vespiary install agents` already takes.
- A cluster update and the install scripts check a release's `SHA256SUMS` and
  [build provenance](security.md#release-verification). For the SBOM, or to check a download of
  your own, run `gh attestation verify` ([security.md](security.md#supply-chain)).
- Update commands and probes get the daemon's environment without secrets, never provider
  credentials.
- With an [agent user](security.md#agent-user), jobs see the CLIs under `~/.local` read-only.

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

The routes are in the [API reference](api.md#updates).
