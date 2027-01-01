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

To also verify build provenance, set `verify_provenance` to `yes` below. This needs an
authenticated GitHub CLI. To check the [SBOM attestation](../security.md#supply-chain) instead, also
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

Then create the service users.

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

For PostgreSQL, which Vespiary suggests on Debian and Ubuntu, set it up first, as root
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
`~/.bash_profile` and `~/.profile` it finds, and Arch and CachyOS create a `.bash_profile`.

`vespiary install agents` works with npm 12 as is: it lets only each agent's package run its own
install script.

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
`vespiary doctor` warns: the merge queue cannot land work. Before Git 2.38, finished work whose
target branch moved is not pushed either, and its reviews fail.

## Database

Cluster members share a PostgreSQL database. For a new standalone primary, `vespiary init` suggests
PostgreSQL on Debian and Ubuntu. Otherwise a node uses SQLite, a file in its data directory, unless
you choose PostgreSQL. An existing installation stays as it is until you
[move it](#moving-between-sqlite-and-postgresql).

On Debian, Ubuntu and Arch, `vespiary install postgres` sets PostgreSQL 14 or later up for the
daemon's user. It lists every command, asks, and only then runs them as root:

```sh
vespiary install postgres --print              # the commands, without running any
vespiary install postgres --user vespiary      # list, ask, run
```

Where others than root can change Node.js or Vespiary, such as with an installation in a home,
`vespiary init` shows the command with `--print` instead: run the listed steps as root, since root
should not run those files.

- Where there is no server it installs the distribution's package, initializes it on Arch, and
  closes its TCP port (`listen_addresses = ''`).
- A server that is there already is left as it is. It is refused with a `trust` line, since that
  lets every program log in, jobs included. One that is stopped, moved, or removed with its data
  kept counts as there: start it first, or keep SQLite.
- It creates a role named like the daemon's user, without superuser, `CREATEDB`, `CREATEROLE` or
  `REPLICATION`, and the database `vespiary`, which that role owns and `PUBLIC` cannot reach. A role
  or database of that name that is more, or somebody else's, is left alone and refused.

The daemon logs in over the socket in `/var/run/postgresql` as its system user (`peer`), so there is
no password to keep or leak. Jobs that run as [`vespiary-agent`](../security.md#agent-user) have no
role and do not see the socket. **Without an agent user, jobs run as the daemon's user and can log in
as the daemon**, as they can read a SQLite file.

`vespiary init` then offers PostgreSQL, and takes it without a question with `--store postgres`.
With `--non-interactive` and no `--store`, it uses SQLite. It does not switch an installation that
has its data in SQLite: [`vespiary store move`](#moving-between-sqlite-and-postgresql) does.

The distribution updates the server. On Arch a new major version of PostgreSQL does not read the old
one's data until you run
[`pg_upgrade`](https://wiki.archlinux.org/title/PostgreSQL#Upgrading_PostgreSQL), so `init` suggests
SQLite there.

Elsewhere, keep SQLite, or give `init` the URL of a PostgreSQL you set up and update yourself:
`--store env:VESPIARY_STORE_URL`. [`vespiary backup`](#backups) covers it too. Over a network, see
the [TLS rules](../configuration.md#bootstrap-config).

## Codex's sandbox on Ubuntu

Ubuntu 24.04 and later let only programs with an AppArmor profile create user namespaces, and
bubblewrap has none. Every Codex command then fails with
`bwrap: setting up uid map: Permission denied`. `vespiary doctor` prints the two commands that
install the profile [`deploy/apparmor/bwrap`](../../deploy/apparmor/bwrap) from the installed
package. Run them as root. The profile lets `/usr/bin/bwrap` create user namespaces and changes
nothing else. It needs AppArmor 4, which every distribution with the restriction has.

With the agent user, the daemon's Git [needs bubblewrap
too](../security.md#git-on-the-work-of-jobs): no job starts on the node until the profile is there.
`vespiary doctor` runs bubblewrap as the agent user and says whether it works.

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
  `nvidia-container-toolkit` and runs `nvidia-ctk runtime configure`. With `--docker rootless` it
  writes the runtime into the user's `~/.config/docker/daemon.json` and sets `no-cgroups`, which
  rootless containers need. That setting is host-wide: rootful Docker's GPU containers on the same
  machine then get no device cgroup rules either, which can make them fail with
  `Failed to initialize NVML` on cgroup v2. Pick one Docker per machine for GPU jobs.
- **AMD**: ROCm needs no runtime. It checks that the `amdgpu` driver created `/dev/kfd`. For
  rootless Docker it adds the user to the groups that own it and `/dev/dri` (`render` or `video`).
  AMD with rootless Docker is untested: a container that doesn't run as root may still be refused
  `/dev/kfd`. `vespiary doctor` opens the devices in a container and tells you.
- **macOS**: Docker runs containers in a Linux VM that gets no GPU. Run GPU work natively (Metal,
  MLX) instead.

It never asks for a password. As root it runs every step; as anyone else it runs what that user
may and prints the rest. Reboot after a driver install, then run it again. It skips what is already
done, and restarts Docker only to register the runtime, since a restart stops every running
container.

Then give the node the `gpu` label (`cluster.labels: [gpu]` or `VESPIARY_NODE_LABELS=gpu`) and
restart the daemon. `vespiary doctor` on a node with the label runs a GPU container as the agent
user and fails if it can't see the GPU.
A satellite that has already joined also needs `vespiary nodes labels <node-id> --set gpu` on the primary,
with the other labels it keeps ([cluster.md](../cluster.md)).

A job asks for the GPU with `vespiary queue add --gpu`, the GPU box when queuing in the dashboard,
`gpu: true` in `queue_enqueue` or `POST /api/v1/queue`, or the `gpu` label on the job or its
project. It then runs only on a node with the label, at most `cluster.gpuCapacity` (default 1) at
once. Its agent gets `VESPIARY_GPU` (`nvidia`, `amd` or `none`) and `VESPIARY_DOCKER_GPU_ARGS`
(`--gpus all`, or the ROCm `--device` and `--group-add` flags) for `docker run`. Read
[security.md](../security.md#gpu-access) before giving jobs Docker.

### Docker for jobs

The agent user gets no Docker as installed, and **should never join the `docker` group: that makes
every job root on the machine.** Give it its own rootless Docker instead. The user created above has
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

Pick a subordinate id range no other user has (`/etc/subuid`). A distribution's Docker package may
keep `dockerd-rootless-setuptool.sh` off `PATH` or leave it out. If the tool stops with a message
about AppArmor, add the profile it prints and run it again.

The drop-in goes on `vespiary-agent@.service`, not `vespiary.service`: jobs and doctor's GPU check
run in the agent unit, and the daemon needs no Docker. It reaches every job. Without an agent user
(`executor.agentUser` unset), jobs use whatever Docker the daemon's user reaches. Reviews run in a
[sandbox](../providers.md) that hides this socket, so their checks cannot start containers.

Whether an agent's commands reach the socket depends on its provider's sandbox:

- **Claude Code** jobs run with permission modes, not a sandbox, so their commands can reach it.
- **Codex** in `workspace-write` (the default) leaves `/run/user` readable, and with
  `providers.codex.networkAccess` on (the default) filters no sockets; with it off, its seccomp
  filter may refuse the connection. `danger-full-access` reaches it.
- **GitHub Copilot** and **OpenCode** (including Perplexity, Ollama and MLX) have no sandbox.
  **Grok Build** uses permission modes.

This is not verified end to end for every provider: after setting it up, queue a short `--gpu` job
that runs `docker run --rm $VESPIARY_DOCKER_GPU_ARGS ubuntu:24.04 true` and check that it passes.

## The service

As root, install and start the units:

```sh
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
journalctl -u vespiary -f
```

Add `--print` to see the unit first, and `--print socket` for its socket. Without `--user` it keeps
the installed unit's account, or takes the owner of the data directory, and never root. The unit
runs the daemon with systemd's sandboxing and enables `vespiary-agent.socket`, which starts each job
as a `vespiary-agent@.service` unit. [`deploy/systemd`](../../deploy/systemd) has the same units for
configuration management. Where a `vespiary-review` user exists, it also installs that user's launcher. No review runs there yet
([review user](../security.md#review-user)).

These settings in them matter:

- `vespiary.socket` binds the API address (`listen.host` and `listen.port`, `127.0.0.1:7700` by
  default) and hands it to the daemon. It stays bound across restarts and upgrades, so no other
  local process can take the address, and requests wait meanwhile
  ([security.md](../security.md#the-api-port)). After changing `listen`, run `install service`
  again. A host name in `listen.host` (`localhost` becomes `127.0.0.1`) or `listen.port: 0` gets no
  socket unit, and the daemon binds the address itself.
- `SocketBindDeny=` in `vespiary-agent@.service` keeps jobs from listening on `listen.port`.
  `install service` puts the same line on the agent user's slice, for its rootless
  [Docker](#docker-for-jobs). If you keep the units yourself, add it to that slice's drop-in
  ([where](#cloud-vms)). A job that wants this port gets `EPERM`.

  A job or container that already listens there keeps the port. Look with
  `ss -ltnp 'sport = :7700'` as root, and stop it before you open `http://localhost:7700` again.

  systemd applies the line with BPF and cgroup v2. **Without them it leaves the line out**, and says
  so only in its debug log, as on Ubuntu 24.04. The daemon tests the port at each start, raises an
  alert when jobs can have it, and `vespiary doctor` says so. Neither checks Docker for jobs.

- `VESPIARY_AGENT_USER=vespiary-agent` and `UMask=0007` run jobs as `vespiary-agent`. **Without
  them, jobs run as `vespiary`, with nothing between them and `master.key`.** `install service`
  writes them only when the `vespiary-agent` user exists. The daemon leases no jobs until the agent
  launcher answers, and `vespiary doctor` says why. A CLI you start yourself doesn't get the unit's
  environment: set `executor.agentUser` in `config.yaml` too if you run the CLI without the daemon.
- Neither unit sets `RestrictSUIDSGID=yes`: it makes isolated jobs and the agents' sandboxes fail
  ([security.md](../security.md#agent-user)).
- `KillMode=process` keeps jobs and the orchestrator's tmux session running when the daemon stops
  or restarts. The daemon finds them again.
- `NoNewPrivileges=yes` makes the journal show `utempter: pututline: Permission denied` when the
  orchestrator's session starts. It is harmless: the session is only missing from `who`. On systemd
  253 or later, `systemctl edit vespiary` with `LogFilterPatterns=~pututline` under `[Service]`
  hides it.

The data directory can be in the home of the daemon's user, such as `~/.local/share/vespiary`. The
agent user has to pass through every folder above it, Node.js and Vespiary. Where it cannot,
`install service` stops and prints the command, such as `chmod g=x` on a private home. The group
still cannot list such a folder, but it can open a file there by name where the file's mode allows
it, so look at what is there first.

A node has the agent user open a test launch file before it leases. Where that fails, or three jobs
in a row do not start, it leases nothing, raises an alert and tries again at growing pauses.
`vespiary doctor` shows what does not work under `job start`.

Without the agent user, run `loginctl enable-linger vespiary`: jobs then run as transient units with
per-job CPU and memory accounting and a clean stop (`executor.launcher: auto` or `systemd`). Without
lingering, they run as detached process groups.

Without root, `install service` writes a user unit with **no sandboxing**
([`deploy/systemd/vespiary-user.service`](../../deploy/systemd/vespiary-user.service)) and the same
`vespiary.socket`.

To stop the daemon for good, stop both units (`systemctl stop vespiary.socket vespiary`): the next
request to the port starts it again otherwise.

### Cloud VMs

The system units reach no [cloud metadata service](../security.md#cloud-metadata), nor anything else
in `169.254.0.0/16`. A satellite joined over a direct cable needs another address. Two more things
follow on a cloud VM.

**Names.** Google Cloud and Oracle Cloud (169.254.169.254), AWS (169.254.169.253) and Azure
(168.63.129.16) answer DNS at such addresses too. That works where systemd-resolved asks them and
programs ask it on 127.0.0.53, as on Ubuntu. Where `/etc/resolv.conf` names only the cloud's
address, the daemon and its jobs would find no host, so `vespiary install service --systemd-system`
stops and `vespiary doctor` fails. Put systemd-resolved in between, as root, then run the install
again. This is for Debian. Use `dnf install` on Fedora and RHEL, and leave that line out where
systemd-resolved is part of systemd, as on Arch:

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
`/etc/resolv.conf`, have it hand its servers to systemd-resolved. Any other resolver on 127.0.0.1
does as well.

**Processes outside the units.** The install puts the rule on the `vespiary-agent` user's slice and
adds that user to `/etc/cron.deny`. Run it again after you install cron or `at`. **What the daemon's
user runs outside `vespiary.service` is not covered**: jobs without an agent user and with lingering
on, a user unit, its own cron jobs. Put the line on that user's slice, as root, and on
`vespiary-agent`'s if you installed the units by hand. It then holds for everything the user runs, a
login included:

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
log out and in.

For cron, list the user in `/etc/cron.deny`, on Debian and Ubuntu also when the file is missing. Do
not create `/etc/at.deny`: without it only root may use `at`, and a new one opens it to everybody it
doesn't list. Or match the users in the host's firewall (`meta skuid` in nftables), which covers
both.

### A daemon that runs as root

**Everybody who may use such a daemon, its orchestrator and its jobs has root's rights.** To give it
an account of its own, create the user as in [Install](#install), without `--create-home` when its
home is to be the data directory. Then, as root, with the present data directory in place of
`/root/.local/share/vespiary`:

```sh
systemctl stop vespiary.socket vespiary vespiary-agent.socket 'vespiary-agent@*'
mv /root/.local/share/vespiary /var/lib/vespiary   # an account cannot use a folder below /root
chown -R --from=root vespiary: /var/lib/vespiary   # only what is root's
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
```

The first line also stops the jobs, which otherwise go on without the daemon and could slip a file
of their own in while `chown` works. If systemd knows no `vespiary-agent.socket`, it says so and
stops the rest.

`/var/lib/vespiary` must not exist before the move. Change paths in `config.yaml` that name the old
folder. What jobs made as an [agent user](../security.md#agent-user) stays that user's: Vespiary
tells by the owner what a job left, so do not give those files to the daemon's user.

## System package updates

Vespiary shows the commands that upgrade the system packages it depends on. To let it run them
itself, each run approved, install the root helper once:

```sh
vespiary install system-updates --print   # what it writes
vespiary install system-updates           # as root; --remove takes it out
```

It needs apt, polkit 0.106 or later and a Node.js that is root's. **Set up the
[agent user](../security.md#agent-user) first: without it, agent jobs run as `vespiary` and could
start the helper without an approval.** Run the install again after each upgrade of Vespiary.
[updates.md](../updates.md#system-packages) has how it works, its [Node.js
updates](../updates.md#nodejs) included, and
[security.md](../security.md#system-package-upgrades) what the daemon can and can't do with it.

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

With a token, some actions are refused, such as [changing people](../security.md#what-no-token-changes)
or [making tokens](../security.md#sensitive-actions). Use the dashboard, or the CLI as `vespiary`.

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

`--default` lets every project on that host without an explicit mapping use the account. For
per-project access, omit it and run `vespiary git map set <project> --account <name>`.

You can also use a deploy key, token or GitHub App ([CLI](../cli.md#git)). Jobs themselves get no
gh or glab login: Vespiary pushes and opens pull requests for them. Protect the default branch on
the remote to require review.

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
warn about it. Set the email on each satellite that signs.

The signer signs a job's [final commits](../architecture.md#final-commits) when it has ended. On a
satellite, the job's own Git signs as it goes. The signer signs only in Git's namespace, and neither
agents nor `vespiary` can read its key.

## Backups

No other program may open a live `vespiary.db`; use `vespiary backup`. That rules out `sqlite3`,
database browsers, and `cp`, `rsync` or a backup agent copying the file while the daemon runs: a
copy misses what is still in `vespiary.db-wal`, and another program's connection can hold up or
crash the daemon's writes.

**Every backup is encrypted** with the backup key, a key of its own, and one that was changed or cut
short is refused. The key is made at the first backup and kept in `backup.key` in the data directory
(mode 0600). **Save it somewhere else than the backups: without it a backup is lost** when this
machine is. `vespiary backup` shows it once on a terminal, `vespiary backup-key show` shows it
again, and `vespiary backup-key change` makes a new one. Older backups still open only with the old
key.

`vespiary backup` asks the daemon for a copy of the database, checks it, encrypts it and writes one
owner-only file, with SQLite and PostgreSQL. It replaces a file only with `--force`. The daemon keeps
working meanwhile. `vespiary doctor` says how old the last one is. There is no scheduled backup: run
it from a timer of your own. As root:

```sh
install -d -o vespiary -g vespiary -m 0700 /var/backups/vespiary
sudo -iu vespiary vespiary backup /var/backups/vespiary/vespiary-$(date +%F).vbak
```

From another machine, it works over `--url` with a token that can do everything an owner can
(`GET /api/v1/backup`).

The copy holds every table of the database: people, passkeys, the hashes of tokens and sessions,
stored secrets and private chats (both also encrypted with the master key), prompts, results, events
and the audit log ([what stays plain](../security.md#private-chats)). It does not hold
`master.key`, `backup.key`, `config.yaml`, files that jobs or chats made, repositories, logs, the
search index, or anything of a PostgreSQL server besides Vespiary's own tables.

Back up as well:

- the backup key (`vespiary backup-key show`);
- `master.key`, or the configured key source. Keep it apart from the backups and their key: it
  decrypts the secrets in them;
- `config.yaml`.

Clones and worktrees can be fetched again.

### Restoring

`vespiary restore <file>` puts a backup in place of the database. It runs on the server only, as the
daemon's user, while Vespiary is stopped:

```sh
systemctl stop vespiary.socket vespiary
sudo -iu vespiary vespiary restore /var/backups/vespiary/vespiary-2026-12-18.vbak
systemctl start vespiary.socket vespiary
```

A backup made with another key asks for that key. Without a terminal, pass `--key-file <file>`; a
key is never given on the command line. A backup from before 0.3.0 is a plain SQLite file that
Vespiary cannot check, so it takes one only with `--plain`. Where members share one PostgreSQL
database, stop all of them and add `--members-stopped`.

**Restore only a backup that you made and that nobody else could change.** It is the whole database:
whoever has its key can edit it, and decides what Vespiary holds. A restore guards against the worst
of it, not against all.

It needs the master key that the backup was made with. A backup from an older version is brought up
to date first. The database as it was is kept, encrypted, as `before-restore-<time>` in `backups/`
in the data directory. A restore that fails changes nothing, and an interrupted one can be run
again.

A backup brings back what was taken away after it was made, and misses what was done since. So a
restore ends access, holds work and says what it did:

- **All sign-ins, tokens and open invites end,** people's own tokens too. Sign in again and make new
  tokens. Other nodes must join again.
- **Approvals that wait or that nothing has used yet expire,** and standing approvals are revoked.
- **Jobs that were queued or running are parked,** as they may have run or landed since. **Merge
  queues are paused** and keep no approval; [verify](../merge-queue.md#recover-a-queue) a landing
  that was under way. Writes back to a file source and upgrades that waited are dropped.
- **Runner pools are stopped,** and an update of the cluster that was under way is cancelled.
  [Start](../runners.md) the pools you still want.
- **Review loops are paused.** Every open request waits for you, and none goes to a chat or back to
  the orchestrator. The sender of a private one has to write again. No follow-up clean-up queues
  itself until you have started one.
- **People and passkeys removed since stay removed,** and people keep the rights they have now.
  Passkeys registered since still sign in. That holds also where the backup has nobody who is there
  now: the owners in use stay, and the backup's people get no rights. Only an installation with no
  job, no stored credential and nobody but the owner it was set up with takes the backup's people as
  they were.
- **Settings that run a program, decide who signs in or protect something stay** as they are now:
  those [for owners](../security.md#who-can-do-what), chat channels and landing rules, with their
  secrets, and the switches for the orchestrator, providers, agent limits, review loops, chat and
  standing answers. `restore` lists what the backup had otherwise. Other settings are the backup's.
- **Stored credentials and where they are sent stay** as they are now: provider and Git accounts,
  commit profiles, file remotes and runner pools, and which of them a project uses. A token never
  moves to another address. Ones only the backup has come back without their credential: enter it
  again. A project only the backup has uses no Git account, profile or file remote in use, so remove
  and add such a file project again. Stored credentials that only the backup has do not come back,
  unless you [keep them on an empty installation](#keeping-the-credentials-on-an-empty-installation).
- **Projects keep their settings** as they are now: source, default branch, labels, setup command,
  overrides and checks, sync, review install and branch pushing. So do MCP servers and skills of the
  catalog, what nodes share, node drains and where the orchestrator may approve. Merge queues keep
  what was left out of a standing approval.
- **What was seen at the Git hosts is read again,** and what tells a node what to do or whom to ask,
  such as messages waiting to be sent, stays as it is now.
- **What only the backup has comes back switched off.** A project's merge queue is paused, the
  orchestrator approves nothing there, its [CI is not watched](../ci-observe.md), and it pushes and
  removes no branches. Its setup command, overrides and review install are left out: `restore` lists
  them with the repository and asks whether to keep them (`--accept-settings` answers; the API never
  keeps them). MCP servers come back unapproved, skills off, notes for agents archived, and catalog
  hubs and node file rules not at all.

Where the database holds no person, job or stored credential, `restore` lists the backup's settings
and asks. `--yes` does not answer that: look, then pass `--accept-settings`. To take the backup's
settings over a database in use, move that one away first.

#### From the API

An owner signed in to the dashboard can restore a kept or uploaded backup under
[System → Backups](../dashboard.md#backups), after a passkey
(`POST /api/v1/backups/:id/restore`); no token can. The daemon verifies the file, stops, and applies
it as its service starts it again. It waits at most five minutes for that start and tries once: a
restore that fails leaves the database as it was, and owners are told. A daemon that nothing starts
again restores when you start it within those minutes.

It refuses while a job runs or another node uses the database. It always ends sign-ins and tokens,
keeps the owners and their passkeys, and switches off what only the backup has. An upload needs room
on the data directory's disk, and a restore three times the backup plus 256 MiB.
[Linked Git accounts](../security.md#linked-git-accounts) stay as they are now.
`GET /api/v1/backups/status` says afterwards what came back without a credential or switched off.

#### Keeping the credentials on an empty installation

Onto an installation with **no job, no stored credential and nobody but you** (on the server, at most
the owner who set it up), a restore can keep the backup's credentials. Copy the backup's
`master.key` over first.

It first lists each credential with every address it can be sent to: a Git account's API and host, a
file server and its port, a provider's base URL and proxy, chat and voice servers, and an MCP
server's command. **Read the addresses: whoever could edit the backup chose them.** An address is
shown without its login, query and fragment, and no host is hidden. Only what you saw comes back.
A sign-in through `gh` or `glab` is not in a backup: sign in again.

The people of the backup come back too. On the server, where you are not one of them, they take the
place of the owner who set the installation up, and can use what you keep: the question names them
and their roles. From the API you stay the owner, and they come back without any role, right or
passkey.

What you keep stays unused until you turn it on: accounts are disabled, the orchestrator, providers,
chat channels and voice transcription are off, runner pools and merge queues wait, MCP servers need
approval, and no project uses a kept Git account before you choose it again
(`vespiary git accounts`).

- **On the server,** `vespiary restore` asks, and the answer is no unless you say yes. `--yes` does
  not say it; `--keep-credentials` does. It refuses that option where the installation is not empty.
- **On the Backups page or from the API,** only the dashboard session that uploaded the file can,
  with a passkey confirmation: `POST /api/v1/backups/:id/restore/credentials` returns the list, and
  the restore takes its digest as `keepCredentials`.

Accounts, file remotes, MCP servers and skills that you removed since are listed again, without
their credential, unapproved or off.

`--keep-access` restores the backup's sign-ins, tokens and rights instead; approvals, jobs, merge
queues and runner pools are held all the same. Without the database in place, nothing can tell what
was taken away since, and `restore` says so: every account, profile and file remote then comes back
without its credential. It refuses a database that it cannot read until you pass
`--discard-current`, one that Vespiary moved away from, and a backup with a `-wal` or `-journal`
file beside it.

Chat uploads in `files/web/` are kept, whatever the backup says. Files of removed people were
deleted from it and do not come back, so back that folder up too if you need them. Folders of jobs
newer than the copy stay in `jobs/` ([configuration.md](../configuration.md#janitor)).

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

`<to>` is `sqlite`, a path, a `postgres://` URL, or `env:NAME` or `file:/path` that holds one. A URL
with a password comes from a file or a variable only. Elsewhere, give the URL of an empty database
that the daemon's role owns; it needs no other rights.

- `--check` does all of it and keeps nothing: run it first.
- The copy is compared table by table, and every encrypted value is opened once with the master key.
  Any failure leaves both databases as they were.
- If it is interrupted, run the same command again, or `vespiary store undo`. Until then at most one
  of the two databases starts.
- PostgreSQL cannot store NUL or half a character. Such text is cleaned and listed; in a hash, a
  token, an encrypted value or the audit log it stops the move.
- The old database stays, marked (a SQLite file is renamed to `vespiary.db.moved-<time>`), and
  Vespiary refuses to start on it, so it does not bring old tokens back. Delete it when you no longer
  need it.
- `vespiary store undo` goes back, as long as Vespiary has not run on the new database. Later, move
  back the same way, with `--replace-old` to empty a PostgreSQL database that was moved away from.
- Where the environment names the store (`VESPIARY_STORE_URL`), as in containers, or `config.yaml`
  is not the daemon user's file, the command says what to set instead.
- Members that share one PostgreSQL database must be stopped. Then pass `--members-stopped` and set
  the new database on each.

## Upgrades

For 0.3.0, follow [Upgrade to 0.3.0](../updates.md#upgrade-to-030) too, and on Node.js 24 first
[move to Node.js 26](../updates.md#move-to-nodejs-26).

Back up the database, key and configuration first ([Backups](#backups)). Before 0.3.0,
`vespiary backup` covers SQLite only: use `pg_dump` for PostgreSQL. As root, install the new
release's tarball as in [Install](#install), checked against its `SHA256SUMS` (from a clone of
`main`: `git pull`, then pack and install it again). Then refresh the units with your existing
service options and restart. These commands do that for a default system install:

```sh
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
systemctl restart vespiary
```

Jobs keep running through the restart, migrations run when the daemon starts, and requests wait at
the port until it is up. To upgrade an agent CLI, run `vespiary install agents <name>@<version>` as
`vespiary`. Then run `vespiary doctor`: its `store files` check says whether the daemon holds
SQLite's locks and whether a database file was deleted under it, which only a restart mends.

### Several nodes

Upgrade the primary or shared-store members of a [cluster](../cluster.md) before its satellites:

1. On the primary, drain the satellites with `vespiary nodes drain <id>`, the primary too if its
   machine will reboot, and every member, since step 2 stops them all. Wait until
   `vespiary nodes ls` shows they run nothing.
2. With a shared PostgreSQL store, stop every Vespiary member across all hosts with
   `systemctl stop vespiary.socket vespiary` and wait for them to exit before starting any upgraded
   member. The first upgraded member migrates the database on startup. Then upgrade them one at a
   time and undrain them when ready. With a standalone primary, upgrade it as above and undrain it
   if you drained it.
3. Upgrade each satellite, then undrain it on the primary with `vespiary nodes undrain <id>`.

The satellites drain first because their jobs outlive a short absence of the primary, not a long
one. A satellite starts stopping a job after 4 minutes 47 seconds without a lease renewal, or 47
seconds if either side still uses one-minute leases
([architecture.md](../architecture.md#the-queue)). A longer outage can cost every running job. A
drain survives the primary's restart and the satellite's next join.

Releases are tested with every node on the same version, so keep them that way.
