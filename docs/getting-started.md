# Getting started

Set up Vespiary on one Linux machine or VM. To use a container instead, see
[Docker](deployment/docker.md) or [Kubernetes](deployment/kubernetes.md).

## What you need

- Linux (x64 or arm64) with Node.js 26.13 or later, Git 2.43 or later (see
  [older distributions](deployment/bare-metal.md#git-version)) and tmux.
- [Bubblewrap](security.md#agent-user) for reviews of finished jobs. Ubuntu 24.04 and later also
  need an [AppArmor profile](deployment/bare-metal.md#codexs-sandbox-on-ubuntu).
- An account for at least one [agent CLI](providers.md).

> [!WARNING]
> The agents run with the files and credentials of Vespiary's user. Give it its own user, or use a
> machine where they may do anything you can. See [security](security.md).

## 1. Install

```sh
curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
```

This installs the latest release and runs `vespiary init`. To pick a version or verify the download
yourself, see [installing on a server](deployment/bare-metal.md).

## 2. Set up

`vespiary init` asks for your providers and accounts, your first project, your name and whether to
install the service. It can also install missing agent CLIs.

It also asks where to keep the data. On Debian and Ubuntu it suggests PostgreSQL, which a command it
shows you sets up, with every root step listed before it runs
([Database](deployment/bare-metal.md#database)). SQLite needs nothing.

To run it unattended, pass the answers as flags, after reading the [terms](legal.md):

```sh
vespiary init --non-interactive --accept-terms \
  --orchestrator claude --swarm codex --max-jobs 3 \
  --project web=https://github.com/me/web.git@main \
  --owner alice \
  --account claude:login --account codex=env:OPENAI_API_KEY
```

**Back up `master.key`** in `~/.local/share/vespiary/`: it encrypts every stored secret.

Without the service, start the daemon with `vespiary daemon`. For an account that signs in through
the provider, run `vespiary accounts login <id>`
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

- [Chat apps](messaging.md): Telegram, Discord, Slack and WhatsApp
- [More machines](cluster.md), which `vespiary nodes add <name> --ssh <host>` sets up for you
- [Command line](cli.md) and [settings](configuration.md)
