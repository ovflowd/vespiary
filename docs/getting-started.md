# Getting started

This sets up one node on a Linux machine or VM: the daemon, an orchestrator, a swarm, one project,
the dashboard, and a chat group. It takes about fifteen minutes, most of it creating a chat bot.
For a container, see [deployment/docker.md](deployment/docker.md); for Kubernetes,
[deployment/kubernetes.md](deployment/kubernetes.md).

## What you need

- Linux (x64 or arm64) with Node.js 24.12 or later, git and tmux
- At least one agent CLI and an account for it: [providers.md](providers.md) lists what each
  provider needs
- Push access to the repository you want the agents to work on, if they should push branches
- Optional: a Telegram, Discord, Slack or WhatsApp account for the bot

Run Vespiary as its own user, or on a machine where you are fine with the agents doing anything you
can: they run with that user's files and credentials. [security.md](security.md) explains what the gate and
approvals protect and what they do not.

## 1. Install

There is no release yet, so install from a clone:

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
npm ci --omit=dev
npm install --global .
```

If you can't write to npm's global prefix, add `--prefix ~/.local` to the last command and put
`~/.local/bin` on your `PATH`. Check the result:

```sh
vespiary version
vespiary doctor
```

`doctor` lists what is missing, for example tmux or an agent CLI.

## 2. Install the agent CLIs

```sh
vespiary install agents claude,codex
```

This installs Claude Code and Codex from their official npm packages. Each needs an account, which
you add in the next step: an API key, a Claude Code OAuth token (`claude setup-token`), or the CLI's
own login.

## 3. Initialize

```sh
vespiary init
```

It asks for the orchestrator and swarm providers, the jobs to run at once, your first project, your
name as the owner, the accounts and the chat platforms. It also offers to install missing agent CLIs
and a systemd user service. Every question is also a flag (`vespiary init --help`), so the
same setup runs unattended:

```sh
vespiary init --non-interactive \
  --orchestrator claude --swarm codex --max-jobs 3 \
  --project web=https://github.com/me/web.git@main \
  --owner alice \
  --account claude:login --account codex=env:OPENAI_API_KEY
```

`init` writes `~/.local/share/vespiary/config.yaml` and `master.key`. **Back up `master.key`**: it
encrypts every secret Vespiary stores. `init` ends by printing the dashboard URL. If it started the
service, it also prints a one-time setup code.

## 4. Start the daemon

If `init` installed the service, the daemon already runs. Otherwise, to try it, run it in a
terminal:

```sh
vespiary daemon
```

To keep it running, install it as a systemd user service:

```sh
vespiary install service
loginctl enable-linger "$USER"     # keep it running when you log out
```

Then `vespiary status` shows the node, the orchestrator starting, and an empty queue.

An account of kind `login` uses the CLI's own login, kept in `$VESPIARY_HOME/accounts/<id>`, apart
from the login in your home. OpenCode is the exception: it keeps one login per user. Once the daemon
runs, `vespiary accounts login <id>` prints the command to log in there, for example
`CLAUDE_CONFIG_DIR=~/.local/share/vespiary/accounts/ac_... claude auth login`, and
`vespiary accounts test <id>` checks that it works.

## 5. Open the dashboard

Open `http://localhost:7700` on the same machine. From another machine, forward the port over SSH,
because passkeys need HTTPS or `localhost`:

```sh
ssh -L 7700:127.0.0.1:7700 you@server
```

Enter a setup code (`vespiary setup-code` prints a new one, valid for 30 minutes) and
register a passkey. After that, setup is closed: more passkeys come from a logged-in session or an
invite (`vespiary auth invite`). For a permanent address with HTTPS, see
[dashboard.md](dashboard.md#reaching-it).

## 6. Give it work

```sh
vespiary queue add -p web "The date picker shows the wrong month on the 31st. Find out why, fix it, add a test."
vespiary jobs logs <job-id> -f
```

A worker starts in its own worktree of `web`, on a branch `vespiary/<job-id>`. When it finishes, the
orchestrator reads the result, may queue a review by another agent, and reports. Or skip the queue
and ask the orchestrator directly:

```sh
vespiary requests add "Look at the open issues in web labelled bug and queue fixes for the easy ones."
```

## 7. Add a chat channel

Telegram is the quickest: create a bot with [@BotFather](https://t.me/BotFather), add it to a
group as an administrator, write something in the group, and:

```sh
vespiary messaging add telegram --bot-token -      # paste the token
vespiary messaging groups telegram
vespiary messaging use-group telegram -1001234567890
vespiary people link alice telegram 123456789      # your Telegram user id
vespiary messaging test telegram
```

Or let people prove their own identity: `vespiary people link-code alice` prints a code, and Alice
sends `/link <code>` to the bot. [messaging.md](messaging.md) has the steps for every platform,
including WhatsApp's QR pairing.

From now on, the group gets progress, questions and approvals, and anything you write to the bot
reaches the orchestrator.

## Next

- [cli.md](cli.md): every command
- [dashboard.md](dashboard.md): the dashboard, and a permanent HTTPS address
- [configuration.md](configuration.md): every setting
- [providers.md](providers.md): what each agent can do, accounts and models
- [cluster.md](cluster.md): more than one machine
- [security.md](security.md): before you add real credentials
