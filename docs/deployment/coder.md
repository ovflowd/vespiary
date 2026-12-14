# Coder

Two [Coder](https://coder.com) templates in [`deploy/coder`](../../deploy/coder) give each workspace
its own Vespiary: one runs it in a Docker container on the Coder host, the other on an Azure VM.
Both run `vespiary init` from their parameters and start the daemon. They need Terraform 1.9 or
later and the `coder` Terraform provider 2.20 or later.

| Parameters                                                                             | When they apply                                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Orchestrator and swarm providers and models, orchestrator mode, jobs at once           | Seeded: they fill only settings nobody has written, so later changes stay      |
| Owner name (empty: your Coder name), dashboard URL, projects (`name=git-url[@branch]`) | The first start only                                                           |
| WhatsApp channel, chat groups (`telegram=<id> slack=<id>`)                             | Every start: a channel is added when it is new                                 |
| Claude Code credential (OAuth token or API key), OpenAI, xAI and Perplexity API keys   | Only the build you give them in, which adds them as `default` accounts         |
| Telegram and Discord bot tokens, Slack bot and app tokens                              | Only the build you give them in, which adds the channels                       |
| Azure only: region, VM size, data disk size, agent CLIs (`claude,codex` by default)    | Disk size when the workspace is created; VM size and agent CLIs on every start |

Credentials are ephemeral parameters, so Coder does not carry them to the next build. The template
hands them to the agent with `coder_env`, and `vespiary init` reads them as `env:` references, so
they never land on a command line, in a file or, on Azure, in the VM's custom data. Vespiary keeps
them encrypted in its store; the daemon and its agents never get them in their environment. Coder
still keeps each build's Terraform state, values included. Pass credentials as parameters only if
your Coder admins may see them; otherwise use `vespiary accounts add` or the dashboard. A credential
for a provider that already has a `default` account is skipped; replace it with `vespiary accounts
update`. What needs a person stays in the terminal: CLI logins, the WhatsApp QR code (`vespiary
messaging pair whatsapp`) and the first passkey.

| Template                                  | Where it runs                                | State kept across restarts        | Pick it for                                                                                                 |
| ----------------------------------------- | -------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`docker`](../../deploy/coder/docker)     | A container on the provisioner's Docker host | The Docker volume                 | Trying it, or a host with spare capacity                                                                    |
| [`vm-azure`](../../deploy/coder/vm-azure) | An Ubuntu 24.04 VM, rebuilt on every start   | A managed disk mounted at `/home` | A dedicated machine per workspace; the VM is gone while the workspace is stopped, so it costs only the disk |

## Push a template

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary/deploy/coder/docker
coder templates push vespiary-docker
```

For the Azure template, from the folder you cloned into:

```sh
cd vespiary/deploy/coder/vm-azure
coder templates push vespiary-azure --variable azure_subscription_id=<subscription-id>
```

The Azure template authenticates the way the `azurerm` provider does on the provisioner (managed
identity, a service principal in `ARM_*` variables, or the Azure CLI). Its variables:
`vespiary_package` (default `vespiary@latest`; any npm spec, and until the first release on npm the
URL of a tarball from `npm pack`) and `node_version` (Node.js installed from nodejs.org and checked
against its `SHASUMS256.txt`).

The Docker template's variables are `image` (default `ghcr.io/ovflowd/vespiary:latest`; until the
first release, push your own build and set it here) and `docker_socket` (empty uses the
provisioner's default).

## Use a workspace

Create a workspace from the template, open its terminal, and:

```sh
vespiary setup-code
vespiary status
```

The workspace has a **Vespiary** button, an app on its own subdomain, so it needs a wildcard
access URL on your Coder deployment. The dashboard only accepts passkeys from origins it knows: give
the button's URL (`https://dashboard--main--<workspace>--<you>.<wildcard-domain>`) as the dashboard
URL parameter when you create the workspace, or tell it later:

```sh
vespiary config add dashboard.origins https://dashboard--main--<workspace>--<you>.<wildcard-domain>
```

Without a wildcard access URL, leave the dashboard URL empty and use a port forward, which arrives
on loopback and so works with no further setup:

```sh
coder port-forward <workspace> --tcp 7700:7700
```

Then open `http://localhost:7700`.

## What each template does

**Docker.** The container runs the Vespiary image as user 10001 with no capabilities and
`no-new-privileges`. The Coder agent is the main process. On every start, a startup script runs
`vespiary init` with the parameters, as the table above says, then keeps `vespiary daemon` running in
a restart loop, without the credentials in its environment, logging to
`/var/lib/vespiary/logs/daemon.log`. Change seeded settings later with `vespiary orchestrator use`,
`swarm use`, `swarm max-jobs` and `config set`. Everything lives in the volume at
`/var/lib/vespiary`, which survives restarts and rebuilds. The volume is named after the workspace's
id, so renaming a workspace keeps its data, and a new workspace with an old name starts empty.
Install agent CLIs with `vespiary install agents`; they land in the volume too.

**Azure VM.** cloud-init runs on every boot, because the OS disk is new each time:

- the managed disk (label `vespiary_home`) is formatted once and mounted at `/home`;
- three users: `coder` (the workspace owner, with `sudo`), `vespiary` (runs the daemon and the
  orchestrator, with its data in `/home/vespiary`) and `vespiary-agent` (runs the jobs, in
  `vespiary`'s group, so they cannot read `master.key`, the store, the admin socket or the git
  credentials; [security.md](../security.md#agent-user)). Neither of the last two has `sudo`: an
  agent that can become root defeats the gate and the approvals;
- git, tmux, `bubblewrap` (Codex's sandbox) and the other packages from apt, then Node.js from
  nodejs.org, checked against its checksums, and the `vespiary` package from npm;
- `vespiary init` as `vespiary` with the template's parameters except the credentials, as the
  table above says, the agent CLIs you picked, the agent launcher (`vespiary-agent.socket`, which
  starts each job as `vespiary-agent`) and `vespiary.service`.

Credentials given in a build reach the VM through the Coder agent, not cloud-init: once the daemon
answers, a startup script runs `vespiary init` as `vespiary` with them, passed by `sudo
--preserve-env`.

In the terminal, as `coder`, `vespiary` is a shell function that runs the CLI as the `vespiary`
user, so the socket and the data stay theirs. Logins for `--cli-login` accounts also run as that
user, with the agent CLIs in `~vespiary/.local/bin` on `PATH` and the folder from
`vespiary accounts login <id>`:

```sh
sudo -u vespiary -H sh -c 'PATH=$HOME/.local/bin:$PATH CODEX_HOME=/home/vespiary/accounts/ac_... codex login --device-auth'
```

Stopping the workspace deletes the VM. Running jobs end and go back to the queue; drain first
(`vespiary nodes drain <id>`) if they should finish.
