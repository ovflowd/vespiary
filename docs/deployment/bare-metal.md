# Bare metal and VMs

Vespiary on a Linux machine you control: a home server, a VM, a cloud instance. This page sets it
up as a system service under its own user, which is the setup we recommend for anything long-lived.
For a quick personal setup under your own user, [getting-started.md](../getting-started.md) is
enough.

## Why a dedicated user

A `vespiary` user with no `sudo`, owning only its own data, keeps your account, your SSH keys and
your other projects out of reach of the daemon and the orchestrator. Jobs run as a second user,
`vespiary-agent`, which cannot read `master.key`, the store, the admin socket or the git
credentials ([security.md](../security.md#agent-user)). Give `vespiary` its own git credentials,
scoped to the repositories it works on.

## Install

As root (or with `sudo`), once:

```sh
# Node.js 24.12 or later from your distribution or nodejs.org, then:
apt-get install -y git tmux                  # or your distribution's equivalent
npm install --global vespiary
useradd --system --home-dir /var/lib/vespiary --create-home --shell /bin/bash vespiary
useradd --system --no-create-home --home-dir /nonexistent --gid vespiary --shell /usr/sbin/nologin vespiary-agent
```

`vespiary-agent` is in the `vespiary` group and has no home or shell of its own: it reaches only
what the daemon opens to the group for a job.

Install Vespiary globally (under `/usr/local`) rather than in the user's home, so the service and the
optional signer can both run it and an agent cannot replace it.

Then, as the `vespiary` user:

```sh
sudo -iu vespiary
echo 'export VESPIARY_HOME=/var/lib/vespiary' >> ~/.profile && . ~/.profile
vespiary install agents claude,codex         # into ~/.local
vespiary init                                # or with flags, see vespiary init --help
```

`VESPIARY_HOME` puts the data in `/var/lib/vespiary` itself, where the unit below expects it, and lets
the CLI find the daemon's socket. `init` writes `config.yaml` and `master.key` there.

## The service

As root, write the units for the Node.js and the package npm installed. This writes and enables
the agent launcher (`vespiary-agent.socket`, which starts one `vespiary-agent@.service` per job, as
`vespiary-agent`), then the daemon's unit, and starts it:

```sh
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary
journalctl -u vespiary -f
```

It runs the daemon as `vespiary` with `VESPIARY_HOME=/var/lib/vespiary`, with systemd's sandboxing
(`NoNewPrivileges`, `ProtectSystem=full` and the rest) and a raised open-file limit. Add `--print`
to see it first. [`deploy/systemd/vespiary.service`](../../deploy/systemd/vespiary.service) is the
same unit for configuration management, starting `vespiary` from `PATH`. Three settings in it
matter:

- `VESPIARY_AGENT_USER=vespiary-agent` and `UMask=0007`: jobs go through the launcher socket, and
  what the daemon makes for them stays open to its group. Until the launcher answers as
  `vespiary-agent`, the daemon leases no jobs and logs why ("executor not ready"). Removing the
  line runs jobs as `vespiary` again, with nothing between them and `master.key`.
  `vespiary install service` writes both only when the `vespiary-agent` user and
  `vespiary-agent.socket` already exist, and otherwise warns; run it again after setting them up.
  `vespiary doctor` fails the executor check until then, with the reason.

- `KillMode=process`: stopping or restarting the daemon (an upgrade, a crash) leaves jobs and the
  orchestrator's tmux session running. The daemon finds them again when it starts.
- Without the agent user, lingering (`loginctl enable-linger vespiary`) lets the executor start
  each job as a transient unit of the `vespiary` user's service manager (`executor.launcher: auto`
  or `systemd`), for per-job CPU and memory accounting and a clean stop; it finds that manager at
  `/run/user/<uid>`. Without lingering, jobs run as detached process groups. With the agent user,
  each job is a `vespiary-agent@` unit of the system manager instead, and `executor.launcher` does
  not apply.

For a single user without root, `vespiary install service` writes a user unit, the same as
[`deploy/systemd/vespiary-user.service`](../../deploy/systemd/vespiary-user.service). It has no
sandboxing, which a user manager cannot apply.

## Using the CLI

As `vespiary` (`sudo -iu vespiary`), the CLI reaches the daemon over its unix socket. From your own
account, use a token instead, so you never need the `vespiary` user's files:

```sh
sudo -iu vespiary vespiary tokens create --role admin --label me --ttl 90d
# save the token it prints in ~/.config/vespiary-token (mode 0600), then:
export VESPIARY_URL=http://127.0.0.1:7700 VESPIARY_TOKEN="$(cat ~/.config/vespiary-token)"
vespiary status
```

## Git credentials

Vespiary clones, fetches and pushes as `vespiary`. Options, from narrowest:

- a deploy key per repository in `~vespiary/.ssh`, with `git@github.com:...` project URLs;
- a fine-grained GitHub token limited to the repositories and to contents and pull requests, in a
  credential helper (`git config --global credential.helper store`, as `vespiary`);
- `gh auth login` as `vespiary`, with `gh auth setup-git`.

The daemon clones, fetches and pushes a job's branch at the end of the job, so with the agent user
the jobs never see these credentials: they get a scratch `HOME`, and `~vespiary` is closed to them.
An agent that should push or open pull requests on its own needs its own credential for that. Under
a single user, the gate still denies `gh auth token`, credential helpers and credential files.
Protect the default branch on the remote so a merge always needs a human.

## Commit signing

The executor commits what a job leaves uncommitted, and agents commit on their own. To sign those
commits without ever giving the agents the key, run the signer: a separate system user holds an SSH
key and answers signing requests over a socket that only the `vespiary` group can open.

As root (Vespiary installed where the signer's user can read it, such as npm's global prefix):

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin vespiary-signer
vespiary signer setup --email vespiary@example.com --print-unit --group vespiary
```

`signer setup` creates the key in `/var/lib/vespiary-signer` (or `--key-dir`), prints the public key,
an `allowed_signers` line for `--email`, the settings to use it, and with `--print-unit` a systemd unit
for the signer. Save that unit as `/etc/systemd/system/vespiary-signer.service`
([`deploy/systemd/vespiary-signer.service`](../../deploy/systemd/vespiary-signer.service) is the same),
then `systemctl daemon-reload && systemctl enable --now vespiary-signer`. systemd hands the key folder
to the signer's user when the unit starts.

As `vespiary`, turn it on with the public key it printed:

```sh
vespiary config set executor.signing.publicKey 'ssh-ed25519 AAAA... vespiary-signer'
vespiary config set executor.signing.enabled on
vespiary signer status
```

Add the public key as a signing key to the account the commits are pushed as. The executor writes a
small `gpg.ssh.program` into its runtime folder and passes the signing configuration to every
read-write job's git (as `GIT_CONFIG_*` variables) and to its own end-of-job commit, so nothing in the
`vespiary` user's git config changes. Git calls `vespiary sign` as if it were `ssh-keygen`: signing goes
to the socket (`executor.signing.socket`, `/run/vespiary-signer/sign.sock` by default), and everything
else, such as verification, runs the real `ssh-keygen`. The signer signs only in git's namespace. The
gate denies reading `/var/lib/vespiary-signer`, and the `vespiary` user could not read it anyway.

## Backups

Back up `VESPIARY_HOME`, or at least:

- `master.key`, separately from everything else (it decrypts the secrets);
- `vespiary.db`, with `sqlite3 vespiary.db ".backup backup.db"` while the daemon runs, or after
  stopping it. With PostgreSQL, the database's own backups.
- `config.yaml`.

Clones and worktrees can be fetched again, and the janitor removes old job files anyway.

## Upgrades

```sh
npm install --global vespiary@<version>
systemctl restart vespiary
```

When the release notes say the units changed, run
`vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary` again as root
instead of the restart: it rewrites the daemon's unit and the two `vespiary-agent` units.

Jobs keep running through the restart, and migrations run when the daemon starts. Upgrade agent CLIs
with `vespiary install agents <name>@<version>` as `vespiary`.
