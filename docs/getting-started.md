# Getting started

Set up one node on a Linux machine or VM: the daemon, an orchestrator, a swarm, one project, the
dashboard and built-in chat. Connecting a chat app is optional.
For a container or Kubernetes, see [deployment/docker.md](deployment/docker.md) or
[deployment/kubernetes.md](deployment/kubernetes.md).

## What you need

- Linux (x64 or arm64) with Node.js 24.12 or later, Git 2.43 or later and tmux. Ubuntu 22.04 and
  Debian 12 come with an [older Git](deployment/bare-metal.md#git-version)
- Bubblewrap (`bwrap`) for read-only reviews of completed Git jobs, and for every job on an install
  with an [agent user](security.md#agent-user). Ubuntu 24.04 and later also need an [AppArmor
  profile](deployment/bare-metal.md#codexs-sandbox-on-ubuntu) for it
- At least one agent CLI and an account for it ([providers.md](providers.md) lists what each
  provider needs)
- Push access to the repository, if the agents should push branches
- Optional: a Telegram, Discord, Slack or WhatsApp account for the bot

> [!WARNING]
> The agents run with the files and credentials of Vespiary's user. Give it its own user, or use a
> machine where you are fine with the agents doing anything you can. [security.md](security.md)
> explains what the gate and approvals protect and what they do not.

## 1. Install

Vespiary is not on npm: it is installed from the tarball of a
[GitHub release](https://github.com/ovflowd/vespiary/releases), which also has the tarball's SPDX
SBOM, their `SHA256SUMS`, and attestations of the tarball's build provenance and SBOM
([supply chain](security.md#supply-chain)). Pick a version and check the download before you
install it.

Before installing Vespiary by hand with npm, run `umask go-w` so its hooks pass permission checks.

To also verify build provenance for the release workflow and tag, change `verify_provenance`
to `yes` in the block below. This option requires an authenticated GitHub CLI.

```sh
version=0.1.0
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
  NODE_DISABLE_COMPILE_CACHE=1 npm install --global "./$tarball"
```

[`scripts/install.sh`](../scripts/install.sh) does the same for the latest release
(`--version 0.1.0` for another) and then runs `vespiary init`, which is step 3 here:
`curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh`.

For a package update, run `sh install.sh --no-init`. To reapply setup as well, run
`vespiary init --home /var/lib/vespiary` with your service’s data directory, as the user the service
runs as. It reuses current owner acknowledgements there. Updates continue when terms change. The next
attempt to use the affected integration puts **Review terms** in dashboard notifications for
an owner. No installer rerun is needed.

To run `main`, pack a clone and install the tarball, not the folder, which `npm install --global .`
would only link to:

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
export NODE_DISABLE_COMPILE_CACHE=1
npm pack --ignore-scripts
npm install --global ./vespiary-*.tgz
```

If you can't write to npm's global prefix, add `--prefix ~/.local` to `npm install` and put
`~/.local/bin` on your `PATH` (the install script does this by itself). Then check the install:

```sh
vespiary version
vespiary doctor
```

`doctor` lists anything missing, such as tmux or an agent CLI.

## 2. Install the agent CLIs

```sh
vespiary install agents claude,codex
```

This installs Claude Code and Codex from their official npm packages. You add an account for each
in the next step: an API key, a Claude Code OAuth token (`claude setup-token`), or the CLI's own
login.

## 3. Initialize

```sh
vespiary init
```

It asks for the orchestrator and swarm providers, how many jobs run at once, your first project,
your name as the owner, the accounts and the chat platforms. It also offers to install missing
agent CLIs and a systemd user service. Every question is also a flag (`vespiary init --help`), so
you can run it unattended. Review the [terms for the selected integrations](legal.md) before
passing `--accept-terms`.

```sh
vespiary init --non-interactive --accept-terms \
  --orchestrator claude --swarm codex --max-jobs 3 \
  --project web=https://github.com/me/web.git@main \
  --owner alice \
  --account claude:login --account codex=env:OPENAI_API_KEY
```

`init` writes `config.yaml` and `master.key` to `~/.local/share/vespiary/`, then prints the
dashboard URL. If it started the service, it also prints a one-time setup code.

**Back up `master.key`.** It encrypts every secret Vespiary stores.

## 4. Start the daemon

If `init` installed the service, the daemon is already running. Otherwise, run `vespiary daemon` in
a terminal to try it, or install it as a systemd user service to keep it running:

```sh
vespiary install service
loginctl enable-linger "$USER"     # keep it running when you log out
```

`vespiary status` now shows the node, the orchestrator starting and an empty queue.

An account of kind `login` keeps its own CLI login in `$VESPIARY_HOME/accounts/<id>`, apart from
the one in your home directory (except OpenCode, which keeps one login per user). To sign it in,
run `vespiary accounts login <id>`: it prints a link (and, for Codex, a code) to open in any
browser, asks for the code the page shows when the provider needs one, and tests the account when it
is done ([Signing in on a headless server](providers.md#signing-in-on-a-headless-server)).
`vespiary accounts login <id> --print` shows the command to run by hand instead.

## 5. Open the dashboard

Open `http://localhost:7700` on the same machine. Passkeys need HTTPS or `localhost`, so from
another machine, forward the port over SSH:

```sh
ssh -L 7700:127.0.0.1:7700 you@server
```

Enter a setup code, the one `init` or the daemon printed, say who you are, and register a passkey:
the first one is the owner's, so it is yours, as the owner `init` added or by the name you give.
`vespiary setup-code` prints a new code, valid for 30 minutes. After that, setup is closed: add more
passkeys from a logged-in session, or invite someone from the People page
(`vespiary people invite <name>`). A person's roles decide what their passkeys may do: an owner's
is an admin. For a permanent HTTPS address, see [dashboard.md](dashboard.md#reaching-it).

Only owners see the [setup wizard](dashboard.md#first-sign-in). Leave and return at
`#/setup` to resume on any device. Choose **Finish setup** on the summary or confirm
**Skip setup** to close the wizard for the instance. Running `vespiary init` again reports
`setup complete` once the wizard is closed.

## 6. Give it work

For new Git projects, `init --project` checks the host's default Git account. Without a default,
it can map a matching account with push access or try a Git dry run with the daemon user's
credentials. Local paths and sources without push access keep
branches local. Review **Projects → Edit** before starting work. In a cluster, Git jobs still
push branches so other nodes can fetch them. If pushing was off, use
`vespiary jobs push <job-id>` to publish a saved commit later.

```sh
vespiary queue add -p web "The date picker shows the wrong month on the 31st. Find out why, fix it, add a test."
vespiary jobs logs <job-id> -f
```

A worker starts in its own worktree of `web`, on the branch `vespiary/<job-id>`. When it finishes,
[review autopilot](review-autopilot.md) queues a review of its commit by default.
You can also ask the orchestrator to plan work directly.

```sh
vespiary requests add "Look at the open issues in web labelled bug and queue fixes for the easy ones."
```

## 7. Try chat

Open [Chat](dashboard.md#chat) on the leader's dashboard and type `/status`. You can talk to
the orchestrator here without setting up a bot.

For a Telegram group, create a bot with [@BotFather](https://t.me/BotFather), add it to a group
as an administrator, write something in the group, then run:

```sh
vespiary messaging add telegram --bot-token -      # paste the token
vespiary messaging groups telegram
vespiary messaging use-group telegram -1001234567890
vespiary people link alice telegram 123456789      # your Telegram user id
vespiary messaging test telegram
```

People can also link themselves: `vespiary people link-code alice` prints a code, and Alice sends
`/link <code>` to the bot. [messaging.md](messaging.md) has the steps for every platform, including
WhatsApp's QR pairing.

Progress, questions and approvals come by private message, so everyone who should get them must open
the bot and press **Start**. In the group, mention the bot to ask something or send `/status`.

## Next

- [cli.md](cli.md): every command
- [dashboard.md](dashboard.md): the dashboard, and a permanent HTTPS address
- [configuration.md](configuration.md): every setting
- [providers.md](providers.md): what each agent can do, accounts and models
- [cluster.md](cluster.md): more than one machine, which `vespiary nodes add <name> --ssh <host>` sets
  up for you
- [security.md](security.md): before you add real credentials
