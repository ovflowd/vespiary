# Getting started

Set up Vespiary on one Linux machine or VM and run a first job. For containers, see
[Docker](deployment/docker.md) or [Kubernetes](deployment/kubernetes.md).

## What you need

- Linux (x64 or arm64) with Node.js 26.13 or later, tmux and Git 2.43 or later
  ([older distributions](deployment/bare-metal.md#git-version)).
- [Bubblewrap](security.md#agent-user) for reviews of finished jobs. Ubuntu 24.04 and later also
  need an [AppArmor profile](deployment/bare-metal.md#codexs-sandbox-on-ubuntu).
- An account for at least one [agent CLI](providers.md).

> [!WARNING]
> The agents run with the files and credentials of Vespiary's user. Give it its own user, or use a
> machine where they may do anything you can. Read [Running it safely](security.md#running-it-safely).

## 1. Install

```sh
curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
```

This installs the latest release and runs `vespiary init`. To pick a version or verify the download
yourself, [install by hand](../README.md#quick-start) or
[as a system service](deployment/bare-metal.md).

## 2. Set up

`vespiary init` asks for your agents and accounts, your first project and your name. It offers to
install missing agent CLIs and a service. On Debian and Ubuntu it suggests
[PostgreSQL](deployment/bare-metal.md#database) and shows the command that sets it up. SQLite needs
nothing.

To run it unattended, read the [terms](legal.md) and pass the answers as flags. This uses SQLite:

```sh
vespiary init --non-interactive --accept-terms \
  --orchestrator claude --swarm codex --max-jobs 3 \
  --project web=https://github.com/me/web.git@main \
  --owner alice \
  --account claude:login --account codex=env:OPENAI_API_KEY
```

**Back up `master.key`** in `~/.local/share/vespiary/`: it encrypts every stored secret. Your first
`vespiary backup <file>` shows a second key, which opens your
[backups](deployment/bare-metal.md#backups): save it too.

Without a service, start the daemon with `vespiary daemon`. To sign an account in through its
provider, run `vespiary accounts login <id>`
([headless servers](providers.md#signing-in-on-a-headless-server)).

## 3. Open the dashboard

Open `http://localhost:7700`, enter the setup code and register a passkey. `vespiary setup-code`
prints a new code. From another machine, forward the port first, or set up a
[permanent address](dashboard.md#reaching-it):

```sh
ssh -L 7700:127.0.0.1:7700 you@server
```

## 4. Give it work

```sh
vespiary queue add -p web "The date picker shows the wrong month on the 31st. Fix it and add a test."
vespiary jobs logs <job-id> -f
```

The job works on its own branch, `vespiary/<job-id>`, and
[review autopilot](review-autopilot.md) reviews the result. To let the orchestrator plan the work
instead, use `vespiary requests add "…"` or the dashboard's [Chat](dashboard.md#chat).

## Next

- [Merge queue](merge-queue.md): check and land reviewed work
- [Chat apps](messaging.md): Telegram, Discord, Slack and WhatsApp
- [More machines](cluster.md), which `vespiary nodes add <name> --ssh <host>` sets up for you
- [Command line](cli.md) and [settings](configuration.md)
