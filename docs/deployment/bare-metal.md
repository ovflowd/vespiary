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
version=0.2.2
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

For SQLite, `vespiary backup` asks the daemon for a copy made through its own connection (`VACUUM INTO`, a
consistent snapshot) and checked with `PRAGMA quick_check`, and writes it atomically, owner-only
(mode 0600). It refuses to replace a file unless you pass `--force`, and each backup is audited as
`store.backup`. The daemon makes and checks the copy on a thread of its own, so its other work goes
on meanwhile. As root:

```sh
install -d -o vespiary -g vespiary -m 0700 /var/backups/vespiary
sudo -iu vespiary vespiary backup /var/backups/vespiary/vespiary-$(date +%F).db
```

From another machine, it works over `--url` with a token that can do everything an owner can
(`GET /api/v1/backup`).

### Publishing a backup file

Define this function in the shell that will run the backup. It captures the backup in a private
staging directory and publishes the completed file with a hard link in the current directory.
Use a private backup directory on a filesystem that supports hard links. If the day's backup
already exists, the command fails and preserves it.

```sh
backup_once() (
  umask 077
  backup=$1
  shift
  staging=$(mktemp -d .vespiary-backup.XXXXXXXXXX) || exit 1
  trap 'rm -f -- "$staging/$backup"; rmdir -- "$staging"' EXIT
  trap 'exit 1' HUP INT TERM
  "$@" > "$staging/$backup" && ln -- "$staging/$backup" .
)
```

For PostgreSQL, configure a libpq connection service called `vespiary` for the database Vespiary
uses. See the [`pg_dump` documentation](https://www.postgresql.org/docs/current/app-pgdump.html).

```sh
(
  export PGSERVICE=vespiary
  backup_once "vespiary-$(date +%F).dump" pg_dump --format=custom
)
```

Back up as well:

- `master.key`, or the configured key source. Keep a copy of the key apart from the database
  backups because it decrypts the secrets in them.
- `config.yaml`.

Clones and worktrees can be fetched again.

To restore a SQLite copy, stop the daemon first, and remove the `-wal` and `-shm` of the database it
replaces, which SQLite would otherwise apply to the copy. Both folders belong to `vespiary`, so the
copy is made as that user:

```sh
systemctl stop vespiary.socket vespiary
runuser -u vespiary -- install -m 0600 /var/backups/vespiary/vespiary-2026-12-18.db /var/lib/vespiary/vespiary.db
runuser -u vespiary -- rm -f /var/lib/vespiary/vespiary.db-wal /var/lib/vespiary/vespiary.db-shm
systemctl start vespiary.socket vespiary
```

The folders of jobs newer than the copy stay in `jobs/`, but the dashboard no longer lists those jobs
([configuration.md](../configuration.md#janitor)).

If you restore on another machine, the old daemon has to stay off. Two that hold the same
[SSH connections to nodes](../cluster.md#a-primary-that-its-nodes-cannot-open) keep ending each other's.

The copy also brings back what was removed after it was made: people, passkeys, API tokens, and the
credentials of Git accounts, Vespiary's and [people's own](../security.md#peoples-own-git-accounts).
Remove them again, and delete at its host any token that must not work any more. The files that
removed people sent in the dashboard chat do not come back with it: they were deleted from
`files/web/`, so back that folder up too if you need them.

## Upgrades

If you run a 0.3.0 release candidate, start with [Move to 0.1.0](../updates.md#move-to-010).
If the machine has Node.js 24, first [move to Node.js 26](../updates.md#move-to-nodejs-26).

Back up the database, key and configuration first as in [Backups](#backups). Use `pg_dump` for
PostgreSQL. For SQLite use `vespiary backup`, since the running daemon owns the database files.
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
