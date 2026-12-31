# Coder

Two [Coder](https://coder.com) templates in [`deploy/coder`](../../deploy/coder) give each workspace
its own Vespiary, or make it [a node of the one you already run](#join-a-vespiary-you-already-run).
They need Terraform 1.9 or later and the `coder` Terraform provider 2.20 or later.

| Template                                  | Where it runs                                | Data                      | Pick it for                                                               |
| ----------------------------------------- | -------------------------------------------- | ------------------------- | ------------------------------------------------------------------------- |
| [`docker`](../../deploy/coder/docker)     | A container on the provisioner's Docker host | A Docker volume           | Trying it, or a host with spare capacity                                  |
| [`vm-azure`](../../deploy/coder/vm-azure) | An Ubuntu 24.04 VM, rebuilt on every start   | A managed disk at `/home` | A dedicated machine per workspace that costs only the disk while it's off |

## Push a template

Before starting Docker workspaces, load the [AppArmor profile](docker.md#review-isolation) on
the provisioner's Docker host if it uses AppArmor.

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
| `docker`   | `image`            | `ghcr.io/ovflowd/vespiary:latest` | Pin an image tag such as `ghcr.io/ovflowd/vespiary:0.2.2` to use a specific release                        |
| `docker`   | `docker_socket`    | empty                             | Empty uses the provisioner's default                                                                       |
| `docker`   | `apparmor_profile` | `vespiary-container`              | Use `docker-default` on workspaces that do not need Bubblewrap                                             |
| `vm-azure` | `vespiary_version` | `latest`                          | A release (`latest` or `0.2.2`), installed from its GitHub release tarball, or `main`, packed from a clone |
| `vm-azure` | `node_version`     | `26.15.1`                         | An exact version, 26.13.0 or later, installed from nodejs.org and checked against its `SHASUMS256.txt`     |

## Parameters

Both templates run `vespiary init` with the workspace's parameters and start the daemon.

| Parameters                                                                             | When they apply                                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Orchestrator and swarm providers and models, orchestrator mode, jobs at once           | Seeded: they fill only settings nobody has written, so later changes stay      |
| Owner name (empty: your Coder name), dashboard URL, projects (`name=git-url[@branch]`) | The first start only                                                           |
| Address of your primary, join code                                                     | The first start only ([below](#join-a-vespiary-you-already-run))               |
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

Register the first passkey in the browser. Under **Integrations**, use **Agents** to sign in
to provider accounts and **Chat** to scan the WhatsApp QR code.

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

### Git keys in Coder

Both templates set `api_key_scope = "no_user_data"` on the Coder agent, so nothing in the workspace
gets your Git SSH key in Coder or the tokens of Git hosts you linked there. This needs Coder 2.22 or
later: `coder gitssh` must fail in the workspace's terminal. Give Vespiary an account of its own for
each Git host ([git.md](../git.md)). In the terminal, use a key of your own in `~/.ssh`, or
`gh auth login` for https.

Coder's [user secrets](https://coder.com/docs/user-guides/user-secrets) still go into every workspace
of yours. In the Docker template jobs can read them: disable them, or use another Coder user for this
workspace.

## Join a Vespiary you already run

A workspace can be a node of the Vespiary you already run, instead of having its own. It must be able
to open your primary at an `https://` address, and needs no open port itself. On the primary, print a
command for each workspace:

```sh
vespiary nodes add --join-url https://vespiary.example.com
```

Create the workspace with that address as **Address of your primary**, and the value of
`VESPIARY_JOIN_CODE` in the command as **Join code**. On its first start it joins as a node with the
workspace's name. Use the primary's dashboard for it: it needs no setup code and no passkey.

**Joining has not been tried on a real Coder yet.** What is tried is the scripts the templates make,
against a test primary.

- **To run jobs**, the workspace needs an agent CLI and a provider account of its own. The Azure
  template installs the CLIs you pick. On Docker, run `vespiary install agents claude,codex` in the
  workspace's terminal; the node notices them within ten minutes. Give the account's credential as a
  parameter, or run `vespiary accounts add` in that terminal.
- **The code** joins one workspace, once, [within 24 hours](../cluster.md#satellites). Coder keeps it
  in that build's Terraform state, where it opens nothing after the join. The workspace needs a
  Vespiary newer than 0.3: an older one would keep the code as the node's token, so the startup script
  stops before it joins. On Docker, `latest` can be such an old one ([Upgrades](#upgrades)).
- **Later starts** need no code. The volume or the data disk keeps the node's own token, so the
  workspace is the same node again.
- **What the other parameters do.** The orchestrator, the owner, the dashboard URL, the projects and
  the chat channels are the primary's, and the ones you give here are not used. The primary also picks
  each job's provider and model. Of the swarm settings, only the jobs at once apply to the node; its
  swarm provider just tells `vespiary doctor` there which agent CLI to expect.
- **Git.** The workspace gets the Git login of each project it works on, like any
  [cloud machine](cloud.md#before-you-start). On Docker, jobs have no user of their own, so they
  can read the node's token. With it, a job can take any other job your primary lets this node run,
  of any project, and its Git login ([security.md](../security.md#agent-user)). On Azure, jobs cannot
  read the token.

If a workspace cannot join, its Vespiary does not start. The log of the startup script on the
workspace's page says why (**Vespiary** on Docker, **Vespiary node** on Azure). Print a new command
and start again with its code:

```sh
CODER_EPHEMERAL_PARAMETER=join_code=<code> coder restart <workspace>
```

Don't use its `--ephemeral-parameter` option: other users of your computer could read the code with `ps`.

If the address was wrong, a new code does not help, because Coder cannot change the address of a
workspace. Join from its terminal, as below, or create the workspace again.

Both parameters count only while the workspace has no Vespiary yet. One that runs its own keeps it, and
the same log says that a code was not used. To join with another address, or again after you removed
the node, run this in the workspace's terminal, paste a new code, and restart the workspace:

```sh
vespiary init --join https://vespiary.example.com --code -
```

## Docker template

- The container runs the Vespiary image as user 10001, with no capabilities and
  `no-new-privileges`. It uses the [same seccomp and AppArmor profiles as Compose](docker.md#review-isolation).
  The Coder agent is the main process.
- The Coder agent, the daemon and the jobs are one user in one container and are not kept apart, nor
  are the credentials given in the current build. Use this template only with repositories and
  people you trust with that. The [Azure VM template](#azure-vm-template) keeps them apart.
- [Your Git keys in Coder](#git-keys-in-coder) stay out of the workspace.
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
- Closes the [cloud metadata service](../security.md#cloud-metadata) to every user but the system's
  and `coder`, with a firewall rule (`vespiary-metadata.service`) that holds for containers and
  processes outside the units too. The VM's identity is what signs the Coder agent in, so neither
  jobs nor the orchestrator may use it. No job starts without the rule.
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
`vespiary init` as `vespiary` with them, passed by `sudo --preserve-env`. On the first boot of a
workspace that joins a primary, cloud-init waits for that script instead: it joins with the code, and
only then does Vespiary start.

In the terminal, `vespiary` is a shell function that runs the CLI as the `vespiary` user, so the
socket and the data stay theirs, with `vespiary.service`'s `PATH` (the agent CLIs are in
`/home/vespiary/.local/bin`) and agent user. The template also sets `executor.agentUser` in
`config.yaml`, so a CLI started any other way knows the agent user too, and `vespiary doctor` checks
with what the running daemon reports either way ([cli.md](../cli.md#commands)). Coder starts a
workspace on the template version it was built with. To apply template changes, choose
**Update** in the dashboard or run `coder update <workspace>`. Sign `--cli-login` accounts in with
`vespiary accounts login <id>` (or the dashboard's Sign in): the daemon runs the provider's login as
`vespiary` and shows you the link and code
([providers.md](../providers.md#signing-in-on-a-headless-server)). By hand, with the agent CLIs on
`PATH` and the folder `vespiary accounts login <id> --print` shows:

```sh
sudo -u vespiary -H sh -c 'PATH=$HOME/.local/bin:$PATH CODEX_HOME=/home/vespiary/accounts/ac_... codex login --device-auth'
```

Stopping the workspace deletes the VM. Running jobs end and go back to the queue. To let them
finish, drain first with `vespiary nodes drain <id>`, and stop Vespiary yourself
([Stopping a workspace](#stopping-a-workspace)).

The store is `/home/vespiary/vespiary.db` on the managed disk. Never open it with `sqlite3` or copy
it while the daemon runs, not even for an upgrade: back it up with
`vespiary backup /home/vespiary/vespiary-$(date +%F).vbak` (the `vespiary` function runs it as
`vespiary`, so the copy is that user's, mode 0600) and restore it as in
[bare-metal.md](bare-metal.md#backups). `vespiary doctor` warns when the daemon holds no lock on
the database, and fails when a file of it was deleted under it: then restart `vespiary.service`
before you stop the workspace, since only a clean stop saves what the daemon wrote there.

The journal shows `utempter: pututline: Permission denied` when the orchestrator's tmux session
starts. It is harmless ([bare-metal.md](bare-metal.md#the-service)): the session is only missing
from `who`.

With **Remote runner slots** above 0 (and the `runner_version` variable for the Claude Code
version), cloud-init installs `polkitd` and `uidmap`, the `claude` binary under
`/opt/vespiary-runner-cli`, and runs `vespiary install runners` with everything under `/home` so a
rebuild keeps the slots' files. Then add a pool and its environment secret over the CLI, never as a
template parameter ([runners.md](../runners.md#coder-azure-vm)). A stop or rebuild ends every
runner session: drain the pool first. The template does not install rootless Docker for the slots.

### Stopping a workspace

To the VM, a stop is a power cut. Terraform first detaches the data disk from the VM while it still
runs, since the attachment depends on the VM, then deletes the VM. Nothing in the VM gets to stop
Vespiary before the disk goes:

- The `azurerm` provider deletes a VM without shutting it down. Since 4.26 it no longer powers the
  VM off first, and 5.0 removed `features.virtual_machine.graceful_shutdown`, which only ever
  applied to that power-off. Whatever Azure's own delete does in the VM comes after the detach.
- Coder doesn't document running the agent's stop scripts (`coder_script` with `run_on_stop`)
  before Terraform. They run when the agent's process is told to stop, which here could only be
  the VM shutting down, if Azure's delete shuts it down at all, and that comes after the detach. A
  proposal to stop agents before Terraform runs was closed as not planned
  ([coder/coder#6175](https://github.com/coder/coder/issues/6175)). The template has none.

What survives anyway is every change Vespiary reported done. Its SQLite store syncs each commit to
the disk (WAL with `synchronous = FULL`), and it syncs `config.yaml` and `master.key` as it writes
them. What else the VM wrote out should be on the disk too: the data disk has no host cache, and
Azure warns of unflushed writes only for a forced detach, which the provider doesn't use. What can
be lost is what the VM still held in memory, written without a sync in about the last 30 seconds:
job output and logs, agent CLI state, the orchestrator's transcript, files a job was writing.
Running jobs go back to the queue anyway. Coder's autostop, or any other stop nobody prepared the
workspace for, loses the same: those last seconds of writes, and the running jobs.

For a planned stop, or a `coder update`, which stops the workspace first:

1. Drain the node on the primary with `vespiary nodes drain <id>`, and wait until
   `vespiary nodes ls` shows it runs nothing. With remote runner slots, drain the pool too
   (`vespiary runners drain <pool>`) and wait until its sessions end.
2. If the workspace is the primary, stop its orchestrator with `vespiary orchestrator stop`, and
   any other with `vespiary orchestrators stop <id>`. The daemon leaves their sessions running when
   it stops, so they would go on writing. They stay stopped until you start them again.
3. In the workspace's terminal, stop the daemon and its socket, which would otherwise start it again
   at the dashboard's next health check, then write everything out:

   ```sh
   sudo systemctl stop vespiary.socket vespiary && sync
   ```

4. Stop or update the workspace. Once it is back, undrain the node with
   `vespiary nodes undrain <id>`, and start the orchestrators again with
   `vespiary orchestrator start` (`vespiary orchestrators start <id>`).

The template attaches the data disk with no host cache (`caching = "None"`). Azure refuses a host
cache on disks over 4095 GB, which the data disk size allows, and supports `ReadWrite` caching only
for programs that write their cached data out themselves, warning that others can lose data if the
VM crashes. Each write, and each read the VM's own page cache misses, goes to the disk at its IOPS
and throughput limits
([Azure managed disk types](https://learn.microsoft.com/azure/virtual-machines/disks-types)). The
cache would help little: it starts empty on every start, since the VM is new each time, and the
page cache already keeps what the VM reads again.

## Upgrades

If you run a 0.3.0 release candidate, start with [Move to 0.1.0](../updates.md#move-to-010).
On Azure, a template that installs Node.js 24 [needs an update first](../updates.md#move-to-nodejs-26).

A workspace installs Vespiary when it starts. On Azure, that is the release `vespiary_version`
names, and `latest` installs the newest one, so a node that restarts for any reason can upgrade
before its primary. The Docker template runs `image` as the Docker host has it, pulling it only when
the host has none, so `latest` there stays the release the host pulled first. In a
[cluster](../cluster.md), pin an exact version. Upgrade the primary or shared-store members
before the satellites. See [Several nodes](bare-metal.md#several-nodes).

1. On the primary, drain every node, the primary included, with `vespiary nodes drain <id>`, and
   wait until they run nothing: an update stops the workspace, which ends the jobs on it, and the
   satellites stop theirs while the primary is away long enough for their [leases](../architecture.md#the-queue) to run out.
2. For a shared PostgreSQL store, pause automatic workspace starts and stop every Vespiary
   member across all templates and hosts.
   On Azure, stop its orchestrators and daemon using [Stopping a workspace](#stopping-a-workspace)
   before stopping the workspace. On Docker, stop each workspace to stop its container. Wait for
   every member to exit before starting any upgraded member. Keep each member stopped until it is
   updated.
3. Push the template with the new version (for Docker, `--variable image=<image>:<version>`):

   ```sh
   coder templates push vespiary-azure --variable azure_subscription_id=<subscription-id> \
     --variable vespiary_version=0.2.2
   ```

   If your workspaces take the active template version whenever they start (automatic updates),
   update the primary right after the push, before a satellite restarts.

4. On a standalone Azure primary, stop the orchestrators and daemon as in
   [Stopping a workspace](#stopping-a-workspace). Run `coder update <workspace>` on the primary
   or on each stopped member to update and start it. Wait for the first upgraded member to be
   ready before starting the next. The drains survive in the store. Undrain the upgraded nodes
   and resume their orchestrators once all members are ready.
5. Update each satellite, then undrain it on the primary. Resume automatic workspace starts.
