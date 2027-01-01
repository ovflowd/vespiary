# Bare metal and VMs

Run Vespiary as a system service on a Linux machine you control: a home server, a VM or a cloud
instance. For a quick setup under your own user, [getting-started.md](../getting-started.md) is
enough.

The service uses two users, neither with `sudo`. `vespiary` runs the daemon and the orchestrator
and owns the data. `vespiary-agent` runs the jobs and cannot read `master.key`, the store, the
admin socket or the git credentials ([security.md](../security.md#agent-user)). Your own account,
SSH keys and other projects stay out of the agents' reach.

## Install

As root, download the tarball from the [GitHub release](https://github.com/ovflowd/vespiary/releases)
and check its checksum before installing it.

Before installing Vespiary by hand with npm, run `umask go-w` so its hooks pass permission checks.
Set `NODE_DISABLE_COMPILE_CACHE=1` when root runs npm. With `--engine-strict`, npm changes nothing
if your Node.js is too old.

To also verify build provenance for the release workflow and tag, change `verify_provenance`
to `yes` in the block below. This option requires an authenticated GitHub CLI.
To check the [SBOM attestation](../security.md#supply-chain) in place of build provenance, also
add `--predicate-type https://spdx.dev/Document/v2.3` to the `gh` command.

```sh
# Node.js 26.13 or later from your distribution or nodejs.org, then:
export NODE_DISABLE_COMPILE_CACHE=1
apt-get install -y git tmux bubblewrap       # Git 2.43 or later; Bubblewrap for its sandbox, reviews and Codex
apt-get install -y libatomic1                # Node.js 26 from nodejs.org needs it
version=0.3.0
verify_provenance=no
tarball="vespiary-$version.tgz"
release="https://github.com/ovflowd/vespiary/releases/download/v$version"
work=$(mktemp -d) &&
  cd "$work" &&
  curl -fsSLO "$release/$tarball" &&
  curl -fsSLO "$release/SHA256SUMS" &&
  awk -v file="$tarball" 'substr($0, 67) == file' SHA256SUMS | sha256sum --check --strict &&
  { [ "$verify_provenance" = no ] ||
    gh attestation verify "$tarball" --repo ovflowd/vespiary \
      --signer-workflow ovflowd/vespiary/.github/workflows/release.yml \
      --source-ref "refs/tags/v$version"; } &&
  npm install --global --engine-strict "./$tarball"
```

The tarball puts a copy under `/usr/local`, where the service and the signer can run it and an
agent cannot replace it.

After Vespiary installs, create the service users.

```sh
useradd --system --home-dir /var/lib/vespiary --create-home --shell /bin/bash vespiary
useradd --system --no-create-home --home-dir /nonexistent --gid vespiary --shell /usr/sbin/nologin vespiary-agent
```

To run `main`, pack a clone and install that tarball, not the folder: `npm install --global .`
only links to the clone.

```sh
git clone https://github.com/ovflowd/vespiary.git /usr/local/src/vespiary
cd /usr/local/src/vespiary
export NODE_DISABLE_COMPILE_CACHE=1
npm pack --ignore-scripts && npm install --global --engine-strict ./vespiary-*.tgz && rm vespiary-*.tgz
```

A new primary keeps its data in PostgreSQL on Debian and Ubuntu: set it up first, as root
([Database](#database)). Skip this for SQLite.

```sh
vespiary install postgres --user vespiary
```

Then, as `vespiary`:

```sh
sudo -iu vespiary
for f in ~/.profile ~/.bash_profile; do echo 'export VESPIARY_HOME=/var/lib/vespiary' >> "$f"; done
. ~/.profile
vespiary install agents claude,codex         # into ~/.local
vespiary init                                # answer No to the service: the system unit comes next
```

`init` writes `config.yaml` and `master.key` to `/var/lib/vespiary`. `VESPIARY_HOME` also lets the
CLI find the daemon's socket. It goes in both files because a login shell reads only the first of
`~/.bash_profile` and `~/.profile` it finds: `useradd --create-home` copies a `.bash_profile` from
`/etc/skel` on Arch and CachyOS, and none on Debian and Ubuntu. The service itself takes it from its
unit, not from either file.

`vespiary install agents` works with npm 12 as is: it lets each agent's package run its own install
script, which npm 12 otherwise blocks, and no other.

### Git version

The primary, every member and every satellite that runs jobs need Git 2.43 or later. Ubuntu 24.04
and Debian 13 have it. On Ubuntu 22.04, which has 2.34, install the current version from the
[Git maintainers' PPA](https://git-scm.com/install/linux) as root:

```sh
apt-get install -y software-properties-common
add-apt-repository -y ppa:git-core/ppa
apt-get install -y git
systemctl restart vespiary
```

Debian 12 has 2.39 and no newer package, so upgrade it to Debian 13.

With an older Git the daemon still starts, runs jobs and takes updates, but it raises an alert and
`vespiary doctor` warns, because the merge queue cannot land work. Before Git 2.38, finished work
whose target branch moved is not pushed either, and its reviews fail.

## Database

The nodes that can lead, a primary or the members of a cluster, keep their data in PostgreSQL on a new
installation. Every other node uses SQLite, a file in its data directory. You choose at
installation. An existing installation stays as it is until you
[move it](#moving-between-sqlite-and-postgresql).

On Debian, Ubuntu and Arch, `vespiary install postgres` sets PostgreSQL 14 or later up for the
daemon's user. It lists every command, asks, and only then runs them as root:

```sh
vespiary install postgres --print              # the commands, without running any
vespiary install postgres --user vespiary      # list, ask, run
```

Where others than root can change Node.js or Vespiary, such as with an installation in a home,
`vespiary init` shows the command with `--print` instead: run the steps it lists as root, since root
should not run those files.

- Where there is no server it installs the distribution's package, initializes it on Arch, and
  closes its TCP port (`listen_addresses = ''`).
- A server that is there already is left as it is: no setting, `pg_hba.conf` line or restart. It is
  refused with a `trust` line, since that lets every program log in, jobs included. One that is
  stopped, moved, or removed with its data kept counts as there: start it first, or keep SQLite.
- It creates a role named like the daemon's user, without superuser, `CREATEDB`, `CREATEROLE` or
  `REPLICATION`, and the database `vespiary`, which that role owns and `PUBLIC` cannot reach. A role
  or database of that name that is more, or somebody else's, is left alone and refused.

The daemon logs in over the socket in `/var/run/postgresql` as its system user (`peer`), so there is
no password to keep or leak. Jobs that run as [`vespiary-agent`](../security.md#agent-user) have no
role and do not see the socket. **Without an agent user, jobs run as the daemon's user and can log in
as the daemon**, as they can read a SQLite file.

`vespiary init` then offers PostgreSQL, and takes it without a question with `--store postgres`.
With `--non-interactive` and no `--store`, it uses SQLite. An installation that has its data in
SQLite is not switched: the daemon and `init` refuse an empty PostgreSQL beside its `vespiary.db`.
[`vespiary store move`](#moving-between-sqlite-and-postgresql) moves it.

The distribution updates the server. On Arch a new major version of PostgreSQL does not read the old
one's data until you run
[`pg_upgrade`](https://wiki.archlinux.org/title/PostgreSQL#Upgrading_PostgreSQL), so `init` suggests
SQLite there.

Elsewhere (macOS, Windows, other distributions), keep SQLite, or give `init` the URL of a PostgreSQL
you set up and update yourself: `--store env:VESPIARY_STORE_URL`. [`vespiary backup`](#backups)
covers it too. Over a
network, see the TLS rules in [configuration.md](../configuration.md#bootstrap-config).

## Codex's sandbox on Ubuntu

Ubuntu 24.04 and later let only programs with an AppArmor profile create user namespaces
(`kernel.apparmor_restrict_unprivileged_userns=1`), and bubblewrap has none. Every Codex command
then fails with `bwrap: setting up uid map: Permission denied`. Run `vespiary doctor`: where that
happens, it prints the two commands that install the profile
[`deploy/apparmor/bwrap`](../../deploy/apparmor/bwrap) from the installed package. Run them as root.
The profile lets `/usr/bin/bwrap` create user namespaces and changes nothing else.

With the agent user, the daemon's Git [needs bubblewrap
too](../security.md#git-on-the-work-of-jobs): no job starts on the node until the profile is there.

The profile needs AppArmor 4 (`abi <abi/4.0>`), which every distribution with the restriction has.
`vespiary doctor` runs bubblewrap as the agent user, through the agent launcher, and says whether
it works.

## GPU containers

Jobs can give the containers they start a GPU. Docker needs NVIDIA's container toolkit for that, or
for AMD GPUs access to `/dev/kfd` and `/dev/dri`. `vespiary install gpu` finds the GPU, the driver,
the distribution and Docker, and sets up what is missing:

```sh
vespiary install gpu --print                        # what it would run
vespiary install gpu --user vespiary-agent --docker rootless  # as root: runs it all
```

- **NVIDIA**: it checks the driver (`nvidia-smi`; on Ubuntu it installs one with `ubuntu-drivers`,
  elsewhere it says how), adds NVIDIA's repository for apt, dnf, zypper or pacman, installs
  `nvidia-container-toolkit` and runs `nvidia-ctk runtime configure`. For rootless Docker
  (`--docker rootless`) it writes the runtime into the user's own `~/.config/docker/daemon.json`
  and sets `no-cgroups`, which rootless containers need. That setting is host-wide: rootful Docker's
  GPU containers on the same machine then get no device cgroup rules either, which can make them
  fail with `Failed to initialize NVML` on cgroup v2. Pick one Docker per machine for GPU jobs.
- **AMD**: ROCm needs no runtime. It checks the `amdgpu` driver created `/dev/kfd`. For rootless
  Docker it adds the user to the groups that own it and `/dev/dri` (`render` on current
  distributions, `video` on older ones); rootful Docker opens the devices itself, so it leaves the
  user out of them. AMD with rootless Docker is untested: inside the user namespace,
  `--group-add` gives the container a mapped gid, not the host group that owns the devices, so a
  container that doesn't run as root may still be refused `/dev/kfd`. `vespiary doctor` opens the
  devices in a container and tells you.
- **macOS**: Docker runs containers in a Linux VM that gets no GPU, so an Apple GPU can't be given
  to a container. Run GPU work natively (Metal, MLX) instead.

It never asks for a password. As root it runs every step; as anyone else it runs what that user
may and prints the rest as commands to run as root. Reboot after a driver install, then run it
again. It skips what is already done: the runtime is registered and Docker restarted only when
`daemon.json` doesn't list `nvidia` yet, since a restart stops every running container.

Then give the node the `gpu` label (`cluster.labels: [gpu]` or `VESPIARY_NODE_LABELS=gpu`) and
restart the daemon. `vespiary doctor` on a node with the label runs `docker run --gpus all` (or the
ROCm devices) as the agent user, through the agent launcher, and fails if the container can't see
the GPU.

A job asks for the GPU with `vespiary queue add --gpu`, the GPU box when queuing a job in the
dashboard, `gpu: true` in `queue_enqueue` or
`POST /api/v1/queue`, or the `gpu` label on the job or its project. It then runs only on a node
with the label, at most `cluster.gpuCapacity` (default 1) at once. Its agent gets
`VESPIARY_GPU` (`nvidia`, `amd` or `none`) and `VESPIARY_DOCKER_GPU_ARGS` (`--gpus all`, or the
ROCm `--device` flags, with `--group-add` for the gids that own the devices) and is told to add
them to `docker run`. Read [security.md](../security.md#gpu-access) before giving jobs Docker.

### Docker for jobs

The agent user gets no Docker as installed, and should never join the `docker` group: that makes
every job root on the machine. Give it its own rootless Docker instead. The user created above has
no home and no session of its own, which rootless Docker needs, so as root:

```sh
apt-get install -y uidmap dbus-user-session docker-ce-rootless-extras   # from Docker's apt repository
uid=$(id -u vespiary-agent)
install -d -o vespiary-agent -g vespiary -m 0700 /var/lib/vespiary-agent
usermod --home /var/lib/vespiary-agent vespiary-agent      # images and containers live here
grep -q '^vespiary-agent:' /etc/subuid || usermod --add-subuids 300000-365535 --add-subgids 300000-365535 vespiary-agent
loginctl enable-linger vespiary-agent                      # its user manager runs without a login
runuser -u vespiary-agent -- env HOME=/var/lib/vespiary-agent XDG_RUNTIME_DIR=/run/user/$uid \
  dockerd-rootless-setuptool.sh install
mkdir -p /etc/systemd/system/vespiary-agent@.service.d
printf '[Service]\nEnvironment=DOCKER_HOST=unix:///run/user/%s/docker.sock\n' "$uid" \
  > /etc/systemd/system/vespiary-agent@.service.d/docker.conf
systemctl daemon-reload
vespiary install gpu --user vespiary-agent --docker rootless
```

Reviews run in a [sandbox](../providers.md) that hides this socket, because Docker leads out of it.
Their checks cannot start containers.

Docker's own packages put `dockerd-rootless-setuptool.sh` on `PATH`; a distribution's Docker
package may keep it elsewhere or leave it out. Pick a subordinate id range no other user has
(`/etc/subuid`). If the setup tool stops with a
message about AppArmor (Ubuntu 24.04 and later restrict user namespaces), add the profile it prints
and run it again. The drop-in goes on `vespiary-agent@.service`, not `vespiary.service`: jobs and
`vespiary doctor`'s GPU check run in the agent unit, and the daemon itself needs no Docker. The
agent launcher puts its own `DOCKER_HOST` over the environment the daemon sends with each job, so
the drop-in reaches every job. Without an agent user (`executor.agentUser` unset), jobs use whatever
Docker the daemon's user reaches.

Whether an agent's commands reach the socket depends on its provider's sandbox:

- **Claude Code** jobs run with permission modes, not a sandbox, so their commands can reach it.
- **Codex** in `workspace-write` (the default) leaves `/run/user` readable, and with
  `providers.codex.networkAccess` on (the default) filters no sockets; with it off, its seccomp
  filter may refuse the connection. `danger-full-access` reaches it.
- **GitHub Copilot** and **OpenCode** (including Perplexity, Ollama and MLX) have no sandbox. **Grok Build** uses permission modes.

This has not been verified end to end for every provider: after setting it up, queue a short
`--gpu` job that runs `docker run --rm $VESPIARY_DOCKER_GPU_ARGS ubuntu:24.04 true` and check it
passes.

## The service

As root, install and start the units:

```sh
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
journalctl -u vespiary -f
```

Add `--print` to see the unit first, and `--print socket` for its socket. Without `--user` it keeps
the installed unit's account, or takes the owner of the data directory, and never root. It runs the
daemon as `vespiary` with systemd's sandboxing and a raised open-file limit, and enables
`vespiary-agent.socket`, which starts each job as a `vespiary-agent@.service` unit.
[`deploy/systemd`](../../deploy/systemd) has the same units for configuration management, starting
`vespiary` from `PATH`. These settings in them matter:

- `vespiary.socket` binds the API address (`listen.host` and `listen.port`, `127.0.0.1:7700` by
  default) and hands it to the daemon at each start. It stays bound while the daemon restarts or
  is upgraded, so no other local process can take this address in between, and requests wait in its
  queue instead of failing ([security.md](../security.md#the-api-port)). The socket unit follows
  the `listen` setting: after changing it, run `install service` again, which rewrites the unit and
  moves the socket. The daemon logs a warning when the socket it was given is not where `listen`
  says. A `listen.host` systemd can't bind (a host name, not an IP address) or `listen.port: 0` gets
  no socket unit, and the daemon binds the address itself. `localhost` becomes `127.0.0.1`.
- `SocketBindDeny=` in `vespiary-agent@.service` keeps jobs from listening on `listen.port` at any
  address. `install service` puts the same line on the slice of the agent user, for its rootless
  [Docker](#docker-for-jobs). If you keep the units yourself, add it to that slice's drop-in
  ([where](#cloud-vms)). A job that wants exactly this port for a server of its own gets `EPERM`
  (operation not permitted): give it another one. The line follows `listen` too.

  A job that already listens there keeps the port until it ends, and a container that already
  publishes it until it stops. So look for one, or cancel the running jobs, before you open
  `http://localhost:7700` on that machine again. As root: `ss -ltnp 'sport = :7700'`. The line with
  the address from `listen` is the daemon's own.

  systemd applies the line with BPF and cgroup v2. Without them it leaves the line out, and says so
  only in its debug log. Ubuntu 24.04's is built without BPF, by its build flag. So the daemon has
  the agent unit try the port at each start. One alert says when jobs can have it, and
  `vespiary doctor` says so each time. Neither checks Docker for jobs.

- `VESPIARY_AGENT_USER=vespiary-agent` and `UMask=0007` run jobs as `vespiary-agent`. Without them,
  jobs run as `vespiary`, with nothing between them and `master.key`. `install service` writes them
  only when the `vespiary-agent` user exists, and otherwise prints the `useradd` command to run. The
  daemon leases no jobs until the launcher answers, and `vespiary doctor` says why. A CLI you start
  yourself doesn't get the unit's environment: `vespiary doctor` asks the running daemon for its
  agent user and `PATH`, and anything else reads `executor.agentUser` in `config.yaml`, so set it
  there too if you run the CLI without the daemon.
- Neither unit sets `RestrictSUIDSGID=yes`. In the daemon's it makes every isolated job fail with
  `EPERM` on `fchmod` (the daemon sets the setgid bit on the directories it shares with
  `vespiary-agent`), and in the agent's it makes bubblewrap, Codex's and Claude Code's sandbox, fail
  with `Function not implemented` ([security.md](../security.md#agent-user)).
- `KillMode=process` keeps jobs and the orchestrator's tmux session running when the daemon stops
  or restarts. The daemon finds them again when it starts.
- `NoNewPrivileges=yes` also keeps tmux's utmp helper (`utempter`, which Debian's and Ubuntu's tmux
  run for every new pane) from gaining the `utmp` group, so the journal shows
  `utempter: pututline: Permission denied` when the orchestrator's session starts. It is harmless:
  the session is only missing from `who`. On systemd 253 or later, `systemctl edit vespiary` with
  `LogFilterPatterns=~pututline` under `[Service]` hides it.

The data directory can also be in the home of the daemon's user, such as
`~/.local/share/vespiary`. The agent unit then makes its `jobs`, `worktrees` and `repos` writable
again inside the read-only `~/.local`, which `install service` writes into the unit. The agent user
has to pass through every folder above the data directory, Node.js and Vespiary. Where it cannot,
`install service` stops and prints the command, such as `chmod g=x` on a private home. The group
can then still not list such a folder, but it can open a file there by its name where the file's
mode allows it, and write one that is group-writable, so look at what is there first. A review's
sandbox shows of that home only what it runs and reads.

Before it leases, a node has the agent user open a launch file in a job folder made for this. Where
that fails, or three jobs in a row do not start, the node leases nothing, raises an alert and tries
again at growing pauses. `vespiary doctor` shows under `job start` what does not work: that check,
the review sandbox, the agent CLIs and the hook paths.

Without the agent user, run `loginctl enable-linger vespiary`. Jobs then run as transient units of
the `vespiary` user's service manager (`executor.launcher: auto` or `systemd`), with per-job CPU
and memory accounting and a clean stop. Without lingering, they run as detached process groups.
With the agent user, `executor.launcher` does not apply.

Without root, `install service` writes a user unit with no sandboxing, the same as
[`deploy/systemd/vespiary-user.service`](../../deploy/systemd/vespiary-user.service), and the same
`vespiary.socket` in `~/.config/systemd/user`.

To stop the daemon for good, stop both units (`systemctl stop vespiary.socket vespiary`): with the
socket still up, the next request to the port starts the daemon again. Without systemd (Docker,
Kubernetes, a shell), the daemon binds the address itself, as before.

### Cloud VMs

The system units reach no [cloud metadata service](../security.md#cloud-metadata), nor anything else
in `169.254.0.0/16`. A satellite joined over a direct cable needs another address. Two more things
follow on a cloud VM.

**Names.** Google Cloud and Oracle Cloud (169.254.169.254), AWS (169.254.169.253) and Azure
(168.63.129.16) answer DNS at such addresses too. That works where systemd-resolved asks them and
programs ask it on 127.0.0.53, as on Ubuntu. Where `/etc/resolv.conf` names only the cloud's address,
the daemon and its jobs would find no host, so `vespiary install service --systemd-system` stops and
`vespiary doctor` fails. Put systemd-resolved in between, as root, then run the install again. This
is for Debian. Use `dnf install` on Fedora and RHEL, and leave that line out where systemd-resolved
is part of systemd, as on Arch:

```sh
server=$(awk '$1 == "nameserver" && $2 !~ /^127/ { print $2; exit }' /etc/resolv.conf) &&
  [ -n "$server" ] &&
  mkdir -p /etc/systemd/resolved.conf.d &&
  printf '[Resolve]\nDNS=%s\n' "$server" > /etc/systemd/resolved.conf.d/cloud.conf &&
  apt-get install -y systemd-resolved &&
  systemctl enable systemd-resolved &&
  systemctl restart systemd-resolved &&
  resolvectl query github.com &&
  ln -sf /run/systemd/resolve/stub-resolv.conf /etc/resolv.conf
```

The last line switches the machine over, so it runs only once systemd-resolved has answered. Names
from a `search` line go into `cloud.conf` as `Domains=`. If a DHCP client keeps rewriting
`/etc/resolv.conf`, have it hand its servers to systemd-resolved instead. Any other resolver on
127.0.0.1 does as well.

**Processes outside the units.** The install bounds what `vespiary-agent` starts there: the line is
on the user's slice, and the user is in `/etc/cron.deny`. Run it again after you install cron or
`at`. What the daemon's user runs outside `vespiary.service` is not covered: jobs without an agent
user and with lingering on, a user unit, its own cron jobs. Put the line on that user's slice, as
root, and on `vespiary-agent`'s if you installed the units by hand. It then holds for everything the
user runs, a login included:

```sh
uid=$(id -u vespiary) &&
  mkdir -p "/etc/systemd/system/user-$uid.slice.d" &&
  cat > "/etc/systemd/system/user-$uid.slice.d/vespiary.conf" <<'END' &&
[Slice]
IPAddressDeny=169.254.0.0/16 fe80::a9fe:a9fe/128 fd00:ec2::254/128 fd20:ce::254/128 fd00:c1::a9fe:a9fe/128 100.100.100.200/32 168.63.129.16/32
END
  systemctl daemon-reload
```

What already runs on such a slice still reaches the service until it starts again: run
`systemctl restart user@<uid>.service`, which also restarts rootless Docker and its containers, or
log out and in. The installer says so where that is needed for `vespiary-agent`.

For cron, list the user in `/etc/cron.deny`, on Debian and Ubuntu also when the file is missing. Do not
create `/etc/at.deny`: without it only root may use `at`, and a new one opens it to everybody it
doesn't list. Or match the users in the host's firewall (`meta skuid` in nftables), which covers both.

### A daemon that runs as root

Everybody who may use such a daemon, its orchestrator and its jobs has root's rights. To give it an
account of its own, create the user as in [Install](#install), without `--create-home` when its home
is to be the data directory. Then, as root, with the present data directory in place of
`/root/.local/share/vespiary`:

```sh
systemctl stop vespiary.socket vespiary vespiary-agent.socket 'vespiary-agent@*'
mv /root/.local/share/vespiary /var/lib/vespiary   # an account cannot use a folder below /root
chown -R --from=root vespiary: /var/lib/vespiary   # only what is root's
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
```

The first line also stops the jobs, which otherwise go on without the daemon. One that runs could put a
file of its own in the place of one of root's while `chown` works, and `--from=root` does not notice.
If systemd knows no `vespiary-agent.socket`, it says so and stops the rest.

`/var/lib/vespiary` must not exist before the move. Paths in `config.yaml` that name the old folder
need the new one. With `--from=root`, what jobs made as an [agent user](../security.md#agent-user)
stays that user's. Vespiary tells by the owner what a job left, so do not give those files to the
daemon's user.

## System package updates

Vespiary shows the commands that upgrade the system packages it depends on (git, tmux,
bubblewrap and the rest). To let it run them itself, each run approved on the dashboard, the CLI or
in chat, install the root helper once:

```sh
vespiary install system-updates --print   # what it writes
vespiary install system-updates           # as root; --remove takes it out
```

It needs apt and polkit 0.106 or later (`polkitd`), and runs the helper with this Node.js, which
must be root's (the tarball from nodejs.org unpacked as root, or a package). Set up the
[agent user](../security.md#agent-user) first: without it, agent jobs run as `vespiary` and could
start the helper without an approval. Run it again after an upgrade of Vespiary, to take the newer
helper. [updates.md](../updates.md#system-packages) has how a run goes, and
[security.md](../security.md#system-package-upgrades) what the daemon can and can't do with it.
The helper also updates a Node.js from nodejs.org when it is unpacked whole into its release folder,
such as `/opt/node-v26.14.0-linux-x64`, with `node`, `npm` and `npx` linked from `/usr/local/bin`;
one unpacked straight into `/usr/local` gets the commands to update it by hand
([updates.md](../updates.md#nodejs)). `install service` names that `node` link in the unit, so a
restart runs the new release; a unit written before names the release folder itself, so run
`install service` again first.

## The dashboard and the CLI

As `vespiary`, run `vespiary setup-code` for the one-time code that registers the first passkey. To
open the dashboard from another machine, use an SSH tunnel
(`ssh -N -L 7700:127.0.0.1:7700 you@server`, then `http://localhost:7700`), or a TLS reverse proxy
with `instance.publicUrl` and `dashboard.origins` set ([dashboard.md](../dashboard.md#reaching-it)).

As `vespiary`, the CLI talks to the daemon over its unix socket. From your own account, use a token:

```sh
sudo -iu vespiary vespiary tokens create --allow owner --label my-account
# save the token it prints in ~/.config/vespiary-token (mode 0600), then:
export VESPIARY_URL=http://127.0.0.1:7700 VESPIARY_TOKEN="$(cat ~/.config/vespiary-token)"
vespiary status
```

With a token, some [sensitive actions](../security.md#sensitive-actions) are refused, such as adding
people, making tokens or adding Git accounts. Those need the dashboard, or the CLI as `vespiary`.

## Git credentials

The daemon clones, fetches and pushes as `vespiary`. Give it access only to the repositories
it needs. Under **Integrations → Git → Add account**, choose **Sign in with device code** for
GitHub or GitLab. Install gh or glab on the daemon's node first. To sign in from the CLI,
run the pair for your host as `vespiary`.

```sh
# GitHub.com
vespiary install tools gh
vespiary git accounts add mine --type github --cli-login --default

# GitLab.com
vespiary install tools glab
vespiary git accounts add lab --type gitlab --cli-login --default
```

`--default` lets every project on that host without an explicit mapping use the account.
For per-project access, omit `--default` and run `vespiary git map set <project> --account <name>`
with the account name (`mine` or `lab`).

The account has its own login directory. You can also use a deploy key, token or GitHub App
([CLI](../cli.md#git)). Jobs themselves get no gh or glab login: Vespiary pushes and opens pull
requests for them. Protect the default branch on the remote to require review.

## Commit signing

To sign the commits jobs make without giving agents the key, run the signer: a separate system user
that holds an SSH key and signs over a socket only the `vespiary` group can open. As root, with
Vespiary installed where the signer's user can read it, such as npm's global prefix:

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin vespiary-signer
vespiary signer setup --email vespiary@example.com --print-unit --group vespiary
```

This creates the key in `/var/lib/vespiary-signer` (or `--key-dir`) and prints the public key, an
`allowed_signers` line, the settings to use and a systemd unit. Save the unit as
`/etc/systemd/system/vespiary-signer.service`, the same as
[`deploy/systemd/vespiary-signer.service`](../../deploy/systemd/vespiary-signer.service), and run
`systemctl daemon-reload && systemctl enable --now vespiary-signer`. Then, as `vespiary`:

```sh
vespiary config set executor.signing.publicKey 'ssh-ed25519 AAAA... vespiary-signer'
vespiary config set executor.signing.enabled on
vespiary config set executor.gitUser.email vespiary@example.com
vespiary signer status
```

Add the public key as a signing key to the account the commits are pushed as, and use one of its
verified emails for `--email` and `executor.gitUser.email`. Without that email, commits are signed
as `vespiary@localhost`, which no forge verifies: a branch rule that requires verified signatures
rejects the push, and the job shows "branch not pushed". `vespiary doctor` and the daemon's log
warn about it. A satellite has its own settings, so set the email on each one that signs.

When a job has ended, the daemon has the signer sign its
[final commits](../architecture.md#final-commits). A satellite passes the signing settings to the
git of each read-write job and to its own end-of-job commit instead, so the `vespiary` user's git
config never changes. The signer signs only in git's namespace, and neither agents nor `vespiary`
can read its key.

## Backups

No other program may open a live `vespiary.db`; use `vespiary backup`. That rules out `sqlite3`
(`.backup`, `-readonly` and plain queries alike), database browsers, and `cp`, `rsync` or a backup
agent copying the file while the daemon runs: a copy of the file misses what is still in
`vespiary.db-wal`, and another program's connection holds the daemon's writes up or, on a daemon
that lost its locks, crashes it or deletes the
write-ahead log under it.

**Every backup is encrypted** with the backup key, a key of its own, and one that was changed or cut
short is refused. The key is made at the first backup and kept in `backup.key` in the data directory
(mode 0600). **Save it somewhere else than the backups: without it a backup is lost** when this
machine is. `vespiary backup` shows it once on a terminal, and `vespiary backup-key show` shows it
again. `vespiary backup-key change` makes a new one; backups made before still open only with the
old one, so keep that as long as you keep them.

`vespiary backup` asks the daemon for a copy of the database, checked with `PRAGMA quick_check`,
encrypts it and writes it atomically, owner-only (mode 0600). It is one file, whether Vespiary uses
SQLite or PostgreSQL, so PostgreSQL needs no programs of its own for it. It refuses to replace a file
unless you pass `--force`, and each backup is audited as `store.backup`. `vespiary doctor` says how
old the last one is. There is no scheduled backup: run it from a timer of your own. As root:

```sh
install -d -o vespiary -g vespiary -m 0700 /var/backups/vespiary
sudo -iu vespiary vespiary backup /var/backups/vespiary/vespiary-$(date +%F).vbak
```

From another machine, it works over `--url` with a token that can do everything an owner can
(`GET /api/v1/backup`).

The daemon keeps working while the copy is made: with SQLite it makes and checks it through a
connection of its own (`VACUUM INTO`) on a thread of its own. The copy holds the database as it was
when the copy began. The plain copy that is encrypted is in `run/`, which only the daemon's user
reads, and is removed right after.

The copy holds the data: every table, so people, passkeys, the hashes of tokens and sessions, stored
secrets and private chats (both also encrypted with the master key), prompts, results, events and the
audit log ([what stays plain](../security.md#private-chats)). It does not hold `master.key`,
`backup.key`, `config.yaml`, files that jobs or chats made, repositories or logs on disk, or anything
of a PostgreSQL server besides Vespiary's own tables, such as roles. The search index is not in it
either: a restore builds it again.

Back up as well:

- the backup key (`vespiary backup-key show`),
- `master.key`, or the configured key source. Keep it apart from the backups and their key: it
  decrypts the secrets in them.
- `config.yaml`.

Clones and worktrees can be fetched again.

### Restoring

`vespiary restore <file>` puts a backup in place of the database, with SQLite and with PostgreSQL.
It runs on the server only, as the user of the daemon, while Vespiary is stopped:

```sh
systemctl stop vespiary.socket vespiary
sudo -iu vespiary vespiary restore /var/backups/vespiary/vespiary-2026-12-18.vbak
systemctl start vespiary.socket vespiary
```

A backup made with another key, as on another machine, asks for that key. Without a terminal, put
it in a file that only you read and pass `--key-file <file>`; a key is never given on the command
line.

A backup from before 0.3.0 is a plain SQLite file. Vespiary cannot check that nobody changed it, so
it takes one only with `--plain`.

Where nodes share one PostgreSQL database (`member` mode), stop all of them and add
`--members-stopped`. It refuses while one of them was seen in the last half minute. An interrupted
restore can be run again.

**Restore only a backup that you made and that nobody else could change.** It is the whole database:
whoever has its key can edit it, and decides what Vespiary holds. A restore guards against the worst
of it, not against all.

It needs the master key that the backup was made with, and checks that it opens what is stored
encrypted. A backup from an older version of Vespiary is brought up to date first. The database as
it was is kept, encrypted, as `before-restore-<time>` in `backups/` in the data directory. A restore
that fails changes nothing.

#### From the API

An upload is refused where the data directory's disk has too little room for it, and a restore
where it has less than three times the backup and 256 MiB free. `GET /api/v1/backups/status` says
afterwards what came back without a credential or switched off.

An owner signed in to the dashboard can restore a kept or uploaded backup under
[System → Backups](../dashboard.md#backups), after a passkey
(`POST /api/v1/backups/:id/restore`); no token can. The daemon verifies the whole file, stops, and
applies it as its service starts it again, before it opens the database. It waits at most five
minutes for that start and tries once: a restore that fails leaves the database as it was, and
owners are told. It refuses while a job runs or another node uses the database. It always ends
sign-ins and tokens, keeps the owners and their passkeys also against a backup from another server,
and switches off what only the backup has. A daemon that nothing starts again, such as one run by
hand, stops and restores when you start it within those minutes.

A backup brings back what was taken away after it was made, and what has been done since is not in
it. So a restore ends access and holds work, and says what it did:

- **All sign-ins, tokens and open invites end,** people's own tokens too, and it says so before it
  asks. Sign in again and make new tokens. Other nodes must join again.
- **Approvals that wait, and approvals that nothing has used yet, expire,** and standing approvals
  are revoked. Ask again for what you still want.
- **Jobs that were queued or running are parked,** as they may have run or landed since. Look, then
  resume them. **Merge queues are paused** and keep no approval; a landing that was under way is to
  be [verified](../merge-queue.md#recover-a-queue) first. Writes back to a file source and upgrades that waited are
  dropped.
- **Runner pools are stopped,** as one may have been removed since. Look, then
  [start](../runners.md) those you still want.
- **An update of the cluster that was under way is cancelled.**
- **People and passkeys removed since stay removed,** and people keep the rights they have now, with
  the passkeys as they are now. Passkeys registered since still sign in. That holds also where the
  backup has nobody who is there now: the owners in use stay, and the backup's people get no rights.
  Only an installation with no job, no stored credential and nobody but the owner it was set up with
  takes the backup's people as they were.
- **Review loops are paused,** every open request waits for you, whoever it waited for, and no
  reply of then is sent to a chat. The orchestrator takes none of them back. No owner can read a
  private chat among them, so its sender has to write again. No clean-up of follow-ups queues itself
  until you have started one.
- **The settings that run a program, decide who signs in or protect something stay** as they are now:
  those [for owners](../security.md#who-can-do-what), the chat channels and the landing rules, with
  the secrets they name. So do the switches: whether the orchestrator and each provider are on, the
  extra orchestrators, the rules for jobs that agents queue, how many jobs run at once, how often a
  job is tried, the rounds of review loops and whether they go on by themselves, answering approvals
  in chat, the dashboard chat and standing answers. `restore` lists what the backup had otherwise.
  Other settings are the backup's.
- **Stored credentials and where they are sent stay** as they are now: provider accounts, Git
  accounts, commit profiles and which of them a project uses, file remotes and runner pools. A token
  never moves to another address. Ones only the backup has come back without their credential:
  accounts are off, a profile neither signs nor is a default, a runner pool names no Git account,
  and you enter the credential again. A project only the backup has uses no Git account, profile or
  file remote in use: a file project of that kind has to be removed and added again. Stored
  credentials that only the backup has do not come back, unless you
  [keep them on an empty installation](#keeping-the-credentials-on-an-empty-installation).
- **Projects keep their name, source, default branch, labels, setup command, provider overrides**
  (with the checks and rules in them), sync settings, and whether they install for reviews and push
  branches, as they are now. MCP servers and skills of the catalog, what nodes share, which nodes
  drain, how far the setup got and where the orchestrator may approve stay as they are now. So do,
  for each merge queue, what was left out of a standing approval and whether work joins it by itself.
- **What was seen at the Git hosts is read again:** CI results and CI repairs of the backup are not
  used. The same is true of other records that tell a node what to do or whom to ask, such as
  messages that wait to be sent and channel sign-ins: those in use stay.
- **What only the backup has comes back switched off.** A project has its merge queue paused, the
  orchestrator approves nothing there, its [CI is not watched](../ci-observe.md) until you turn that
  on, and it has no setup command, overrides or review install: `restore` lists those, with the
  repository of each project, and asks whether to keep them (`--accept-settings` answers; the API
  never keeps them). Whatever you answer, it pushes no branches and removes none there: turn pushing
  on once you have seen where it goes. MCP servers come back unapproved, skills off, notes for
  agents archived, and catalog hubs and node file rules not at all.

Where the database holds nothing yet, with no person, job or stored credential, there are no
settings to keep:
`restore` lists those settings of the backup and asks. `--yes` does not answer that; look at the
list, then pass `--accept-settings`. To take the backup's settings over a database in use, move that
one away first. Its projects then count as ones only the backup has.

#### Keeping the credentials on an empty installation

Onto an installation with **no job, no stored credential and nobody but you** (on the server, at most
the owner who set it up), a restore can keep the backup's credentials. It needs the backup's master
key, as every restore does, so copy `master.key` over first.

It first lists each credential with every address it can be sent to: a Git account's API and host, a
file server and its port, a provider with the base URL, proxy and other settings that apply to it,
chat and voice servers, and the command of an MCP server. Read the addresses: whoever could edit the
backup chose them. An address is shown as Vespiary reads it, without its login, query and fragment,
and no host is hidden. Only what you saw comes back, as you saw it. A sign-in through `gh` or `glab`
is not in a backup: sign in again.

The people of the backup come back too. On the server, where you are not one of them, they take the
place of the owner who set the installation up, and can use what you keep: the question names them
and their roles. From the API you stay the owner, and they come back without any role, right or
passkey.

What you keep stays unused until you turn it on. Accounts are disabled, the orchestrator, every
provider, the backup's chat channels and voice transcription are off, runner pools and merge queues
wait, MCP servers need approval, and no project or host uses a kept Git account before you choose it
again (`vespiary git accounts`).

- **On the server,** `vespiary restore` asks, and the answer is no unless you say yes. `--yes` does
  not say it; `--keep-credentials` does, and prints the list. It refuses that option where the
  installation is not empty.
- **On the Backups page or from the API,** only the dashboard session that uploaded the file can,
  with a passkey confirmation: `POST /api/v1/backups/:id/restore/credentials` returns the list, and
  the restore takes its digest as `keepCredentials`. The daemon checks again at its start that the
  installation is still empty, and restores nothing if it is not.

Accounts and file remotes that you removed since are listed again, without their credential. MCP
servers and skills of the catalog that you removed since are listed again, unapproved or off. `--keep-access` restores the backup's sign-ins, tokens and rights instead; approvals, jobs,
merge queues and runner pools are held all the same.

Without the database in place, nothing can tell what was taken away since: `restore` then says so.
Every account, profile and file remote then comes back without its credential, so enter each again.
It refuses a database that it cannot read until you pass `--discard-current`, and one that Vespiary
moved away from. It refuses a backup with a `-wal` or `-journal` file beside it, and keeps the files
of chat uploads in `files/web/`, whatever the backup says. The folders of jobs newer than the
copy stay in `jobs/`, but the dashboard no longer lists those jobs
([configuration.md](../configuration.md#janitor)). The files that removed people sent in the
dashboard chat do not come back: they were deleted from `files/web/`, so back that folder up too if
you need them.

If you restore on another machine, the old daemon has to stay off. Two that hold the same
[SSH connections to nodes](../cluster.md#a-primary-that-its-nodes-cannot-open) keep ending each
other's.

### Moving between SQLite and PostgreSQL

`vespiary store move <to>` copies the whole database into an empty one and switches `config.yaml` to
it: from SQLite to PostgreSQL, back, or to another database of the same kind. Stop Vespiary first,
with no job running (`vespiary nodes drain <id>` before you stop it, `undrain` after).

For PostgreSQL on this machine, [set it up](#database) first, which makes an empty database for the
daemon's user. As root:

```sh
vespiary install postgres --user vespiary
systemctl stop vespiary.socket vespiary
sudo -iu vespiary vespiary store move "postgres:///vespiary?host=/var/run/postgresql&user=vespiary" --check
sudo -iu vespiary vespiary store move "postgres:///vespiary?host=/var/run/postgresql&user=vespiary"
systemctl start vespiary.socket vespiary
```

Elsewhere, give `store move` the URL of an empty database that the daemon's role owns.

`<to>` is `sqlite`, a path, a `postgres://` URL, or `env:NAME` or `file:/path` that holds one. A URL
with a password comes from a file or a variable only. The role needs no rights but to own its
database.

- `--check` does all of it and keeps nothing: run it first.
- The copy is compared table by table, and every encrypted value is opened once with the master key.
  Any failure leaves both databases as they were.
- If it is interrupted, by a power cut for example, run the same command again, or
  `vespiary store undo`. Until then at most one of the two databases starts.
- PostgreSQL cannot store NUL or half a character. Such text is cleaned and listed; in a hash, a
  token, an encrypted value or the audit log it stops the move.
- The old database stays. A SQLite file is renamed to `vespiary.db.moved-<time>` and a note takes
  its place; a PostgreSQL database is marked. Vespiary of any version refuses to start on either,
  so it does not bring old tokens back. `vespiary doctor` names the old files. Delete them when you
  no longer need them.
- `vespiary store undo` goes back, as long as Vespiary has not run on the new database. Later, move
  back the same way, with `--replace-old` to empty a PostgreSQL database that was moved away from.
- Where the environment names the store (`VESPIARY_STORE_URL`), as in containers, or `config.yaml`
  is not the daemon user's file, the command says what to set instead.
- Nodes that share one PostgreSQL database (`member` mode) must be stopped, then pass
  `--members-stopped` and set the new database on each.

## Upgrades

If you run a 0.3.0 release candidate, start with [Move to 0.1.0](../updates.md#move-to-010).
If the machine has Node.js 24, first [move to Node.js 26](../updates.md#move-to-nodejs-26).

Back up the database, key and configuration first as in [Backups](#backups), with `vespiary backup`.
As root, install the new release's tarball as in [Install](#install), checked against its
`SHA256SUMS` (from a clone of `main`: `git pull`, then pack and install it again). When the release
changes the units, refresh them with your existing service options before restarting. These commands
refresh and restart a default system install.

```sh
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
systemctl restart vespiary
```

Jobs keep running through the restart, and migrations run when the daemon starts. The port stays
bound through it, and requests sent meanwhile are answered once the new daemon is up. To upgrade
an agent CLI, run `vespiary install agents <name>@<version>` as `vespiary`. Then run
`vespiary doctor`: on Linux its `store files` check says whether the daemon holds SQLite's locks on
its database and whether a file of it was deleted under it, which only a restart mends.

### Several nodes

Upgrade the primary or shared-store members of a [cluster](../cluster.md) before its satellites:

1. On the primary, drain the satellites with `vespiary nodes drain <id>`, the primary too if its
   machine will reboot, and every member, since step 2 stops them all. Wait until
   `vespiary nodes ls` shows they run nothing.
2. With a shared PostgreSQL store, stop every Vespiary member across all hosts with
   `systemctl stop vespiary.socket vespiary` and wait for them to exit before starting any upgraded
   member. The first upgraded member migrates the database on startup. Keep members stopped
   until they are upgraded, then upgrade them one at a time and undrain them when ready. With a
   standalone primary, upgrade it as above and undrain it if you drained it.
3. Upgrade each satellite, then undrain it on the primary with `vespiary nodes undrain <id>`.

Update the primary first so it recognizes the fields in satellite requests.

The satellites drain first because their jobs outlive a short absence of the primary, not a long
one. A satellite starts stopping a job after 4 minutes 47 seconds without a lease renewal,
or 47 seconds if either side still uses one-minute leases
([architecture.md](../architecture.md#the-queue)). A longer outage can cost every running job.
A drain is kept in the primary's store, so it survives the
primary's restart and the satellite's next join. The primary refuses a drained node's lease
requests itself, and each satellite keeps the primary's last answer while the primary is away.

Keep all nodes on the same version after the upgrade.
Releases are tested with every node on the same version.
