# Coder

Two [Coder](https://coder.com) templates in [`deploy/coder`](../../deploy/coder) give each workspace
its own Vespiary. They need Terraform 1.9 or later and the `coder` Terraform provider 2.20 or later.

| Template                                  | Where it runs                                | Data                      | Pick it for                                                               |
| ----------------------------------------- | -------------------------------------------- | ------------------------- | ------------------------------------------------------------------------- |
| [`docker`](../../deploy/coder/docker)     | A container on the provisioner's Docker host | A Docker volume           | Trying it, or a host with spare capacity                                  |
| [`vm-azure`](../../deploy/coder/vm-azure) | An Ubuntu 24.04 VM, rebuilt on every start   | A managed disk at `/home` | A dedicated machine per workspace that costs only the disk while it's off |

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

The Azure template authenticates the way the `azurerm` provider does on the provisioner: managed
identity, a service principal in `ARM_*` variables, or the Azure CLI. Other variables:

| Template   | Variable           | Default                           | Notes                                                                                                      |
| ---------- | ------------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `docker`   | `image`            | `ghcr.io/ovflowd/vespiary:latest` | No image is published before the first release: push your own build and set it here                        |
| `docker`   | `docker_socket`    | empty                             | Empty uses the provisioner's default                                                                       |
| `vm-azure` | `vespiary_version` | `latest`                          | A release (`latest` or `0.1.0`), installed from its GitHub release tarball, or `main`, packed from a clone |
| `vm-azure` | `node_version`     | `24.24.0`                         | An exact version, 24.12.0 or later, installed from nodejs.org and checked against its `SHASUMS256.txt`     |

## Parameters

Both templates run `vespiary init` with the workspace's parameters and start the daemon.

| Parameters                                                                             | When they apply                                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Orchestrator and swarm providers and models, orchestrator mode, jobs at once           | Seeded: they fill only settings nobody has written, so later changes stay      |
| Owner name (empty: your Coder name), dashboard URL, projects (`name=git-url[@branch]`) | The first start only                                                           |
| WhatsApp channel, chat groups (`telegram=<id> slack=<id>`)                             | Every start: a channel is added when it is new                                 |
| Claude Code credential (OAuth token or API key), OpenAI, xAI and Perplexity API keys   | Only the build you give them in, which adds them as `default` accounts         |
| Telegram and Discord bot tokens, Slack bot and app tokens                              | Only the build you give them in, which adds the channels                       |
| Azure only: region, VM size, GPU, data disk size, agent CLIs (`claude,codex` default)  | Disk size when the workspace is created; VM size, GPU, the CLIs on every start |

Change seeded settings later with `vespiary orchestrator use`, `swarm use`, `swarm max-jobs` and
`config set`.

Credentials are ephemeral parameters, so Coder does not carry them to the next build:

- The template hands them to the agent with `coder_env`, and `vespiary init` reads them as `env:`
  references. They never land on a command line, in a file or, on Azure, in the VM's custom data.
- Vespiary keeps them encrypted in its store. The daemon and its agents never get them in their
  environment.
- Coder still keeps each build's Terraform state, values included. Pass credentials as parameters
  only if your Coder admins may see them. Otherwise use `vespiary accounts add` or the dashboard.
- A credential for a provider that already has a `default` account is skipped. Replace it with
  `vespiary accounts update`.

What needs a person stays in the terminal: CLI logins, the WhatsApp QR code
(`vespiary messaging pair whatsapp`) and the first passkey.

## Use a workspace

Create a workspace from the template, open its terminal and run `vespiary setup-code` for the
one-time code that registers the first passkey.

The workspace's **Vespiary** button opens the dashboard on its own subdomain, so it needs a wildcard
access URL on your Coder deployment. The dashboard only accepts passkeys from origins it knows: give
the button's URL as the dashboard URL parameter when you create the workspace, or add it later:

```sh
vespiary config add dashboard.origins https://dashboard--main--<workspace>--<you>.<wildcard-domain>
```

Without a wildcard access URL, leave the dashboard URL empty, run
`coder port-forward <workspace> --tcp 7700:7700` and open `http://localhost:7700`. A port forward
arrives on loopback, so it needs no further setup.

## Docker template

- The container runs the Vespiary image as user 10001, with no capabilities and
  `no-new-privileges`. The Coder agent is the main process.
- On every start, a startup script runs `vespiary init`, then keeps `vespiary daemon` running in a
  restart loop without the credentials in its environment. It logs to
  `/var/lib/vespiary/logs/daemon.log`.
- Everything lives in the volume at `/var/lib/vespiary`, including the agent CLIs you install with
  `vespiary install agents claude,codex`. The volume is named after the workspace's id: renaming a
  workspace keeps its data, and a new workspace with an old name starts empty.

## Azure VM template

cloud-init runs on every boot, because the OS disk is new each time. It:

- Formats the managed disk (label `vespiary_home`) once and mounts it at `/home`.
- Creates three users:
  - `coder`, the workspace owner, with `sudo`.
  - `vespiary`, which runs the daemon and the orchestrator from `/home/vespiary`.
  - `vespiary-agent`, which runs the jobs and cannot read `master.key`, the store, the admin socket
    or the git credentials ([security.md](../security.md#agent-user)).
- Installs git, tmux, `bubblewrap` (Codex's sandbox), `libatomic1` (for Node.js 26) and other
  packages from apt, Node.js from nodejs.org, checked against its checksums, and Vespiary from
  its GitHub release tarball, checked against the release's `SHA256SUMS` (`main` is packed from a
  clone instead).
- Loads the AppArmor profile [`deploy/apparmor/bwrap`](../../deploy/apparmor/bwrap), so bubblewrap
  may create user namespaces under Ubuntu 24.04's restriction
  ([bare-metal.md](bare-metal.md#codexs-sandbox-on-ubuntu)).
- Runs `vespiary init` as `vespiary` with the parameters except the credentials, installs the agent
  CLIs you picked, and starts the agent launcher (`vespiary-agent.socket`), `vespiary.socket`, which
  keeps `127.0.0.1:7700` bound while the daemon restarts, and `vespiary.service`.

`vespiary` and `vespiary-agent` have no `sudo`, because an agent that can become root defeats the
gate and the approvals.

The **GPU** parameter, with an NC-series VM size (it needs GPU quota in the region), also installs
Docker and runs `vespiary install gpu` as root on every boot: the NVIDIA driver through
`ubuntu-drivers`, the container toolkit and its Docker runtime. Building the driver makes every
start several minutes slower. It gives jobs no Docker: the `docker` group would let every job
become root on the VM and undo what the agent user protects
([security.md](../security.md#gpu-access)). Give `vespiary-agent` its own rootless Docker
([bare-metal.md](bare-metal.md#docker-for-jobs)), then add `gpu` to `cluster.labels` in
`/home/vespiary/config.yaml` and restart `vespiary.service`, so jobs queued with `--gpu` run there
([bare-metal.md](bare-metal.md#gpu-containers)). The template doesn't add the label itself: GPU
jobs would land on a node where they can't use the GPU yet.

Credentials skip cloud-init. Once the daemon answers, a startup script in the Coder agent runs
`vespiary init` as `vespiary` with them, passed by `sudo --preserve-env`.

In the terminal, `vespiary` is a shell function that runs the CLI as the `vespiary` user, so the
socket and the data stay theirs. Sign `--cli-login` accounts in with `vespiary accounts login <id>`
(or the dashboard's Sign in): the daemon runs the provider's login as `vespiary` and shows you the
link and code ([providers.md](../providers.md#signing-in-on-a-headless-server)). By hand, with the
agent CLIs on `PATH` and the folder `vespiary accounts login <id> --print` shows:

```sh
sudo -u vespiary -H sh -c 'PATH=$HOME/.local/bin:$PATH CODEX_HOME=/home/vespiary/accounts/ac_... codex login --device-auth'
```

Stopping the workspace deletes the VM. Running jobs end and go back to the queue. To let them
finish, drain first with `vespiary nodes drain <id>`.

The store is `/home/vespiary/vespiary.db` on the managed disk. Never open it with `sqlite3` or copy
it while the daemon runs, not even for an upgrade: back it up with
`vespiary backup /home/vespiary/vespiary-$(date +%F).db` (the `vespiary` function runs it as
`vespiary`, so the copy is that user's, mode 0600) and restore it as in
[bare-metal.md](bare-metal.md#backups). `vespiary doctor` warns when the daemon holds no lock on
the database, and fails when a file of it was deleted under it: then restart `vespiary.service`
before you stop the workspace, since only a clean stop saves what the daemon wrote there.

A workspace on 0.3.0-rc.1 or earlier has no `vespiary backup`, and its daemon may have lost its
locks. Before you update or stop it, stop the daemon cleanly in its terminal, which writes the
write-ahead log back into `vespiary.db`, and copy the file only then:

```sh
sudo systemctl stop vespiary.socket vespiary
sudo install -o vespiary -g vespiary -m 0600 /home/vespiary/vespiary.db /home/vespiary/vespiary-$(date +%F).db
```

The journal shows `utempter: pututline: Permission denied` when the orchestrator's tmux session
starts. It is harmless ([bare-metal.md](bare-metal.md#the-service)): the session is only missing
from `who`.

With **Remote runner slots** above 0 (and the `runner_version` variable for the Claude Code
version), cloud-init installs `polkitd` and `uidmap`, the `claude` binary under
`/opt/vespiary-runner-cli`, and runs `vespiary install runners` with everything under `/home` so a
rebuild keeps the slots' files. Then add a pool and its environment secret over the CLI, never as a
template parameter ([runners.md](../runners.md#coder-azure-vm)). A stop or rebuild ends every
runner session: drain the pool first. The template does not install rootless Docker for the slots.
