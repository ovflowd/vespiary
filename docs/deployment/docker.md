# Docker

The image `ghcr.io/ovflowd/vespiary` runs the daemon as user 10001, with its data in the volume
`/var/lib/vespiary`. It works on Docker Engine, Docker Desktop, Rancher Desktop (dockerd or
nerdctl) and OrbStack, on amd64 and arm64.

To build from a clone, run `docker build -t vespiary:local .` in its root and set
`VESPIARY_IMAGE=vespiary:local`.

## Compose

After cloning the release, prepare the Docker host with the
[container profiles](#review-isolation) before running Compose.

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary/deploy/compose
sed 's|^VESPIARY_IMAGE=.*|VESPIARY_IMAGE=ghcr.io/ovflowd/vespiary:0.3.0|' .env.example > .env
docker compose up -d
docker compose exec vespiary vespiary setup-code
```

Open `http://localhost:7700`, enter the code and register a passkey. The setup wizard does the rest,
or use the CLI inside the container:

```sh
alias vsp='docker compose exec vespiary vespiary'
vsp install agents claude,codex
vsp accounts add codex --api-key -
vsp projects add web --git https://github.com/me/web.git
vsp status
```

The Compose file:

- Publishes the port on `127.0.0.1` only. Passkeys work on `http://localhost`. To reach Vespiary
  from other machines, put a TLS reverse proxy in front
  ([dashboard.md](../dashboard.md#reaching-it)).
- Seeds `dashboard.origins` with `http://localhost:7700` from `config.yaml`. Requests through
  Docker's port mapping do not come from loopback, so Vespiary needs the origin spelled out. If you
  change `VESPIARY_PORT` or add a proxy, change the origin too: in `config.yaml` before the first
  start, or with `vespiary config set dashboard.origins` after.
- Runs with a read-only root filesystem, no capabilities, `no-new-privileges` and a 1 GiB `/tmp`.
- Keeps the data of a new installation in PostgreSQL, in a container of its own: `.env.example`
  sets `COMPOSE_PROFILES=postgres` and `VESPIARY_STORE_URL`. The first start makes random passwords,
  kept in the database's volume, and a role that owns one database and nothing else. For SQLite in
  the data volume, comment both lines out before the first start.

An installation from an earlier release keeps its `.env`, and with it its database. Keep that file
when you update, also into a fresh clone: do not add those lines to it, or copy the new
`.env.example` over it. An update moves no data, and Vespiary does not start on an empty database
beside an installation in SQLite.

To move such an installation to PostgreSQL, save a [backup](#things-to-know), start the database alone, and
move while Vespiary is stopped:

```sh
docker compose --profile postgres up -d --wait postgres
docker compose stop vespiary
docker compose run --rm vespiary store move file:/run/vespiary-db/url
```

Only then add the `COMPOSE_PROFILES` and `VESPIARY_STORE_URL` lines of `.env.example` to `.env`, and
run `docker compose up -d`.

`.env.example` documents every variable.

To try a cluster on one machine, set `VESPIARY_MASTER_KEY` in `.env`.
`compose.cluster.yaml` runs two members, on ports 7700 and 7701, with a shared PostgreSQL:

```sh
docker compose -f compose.cluster.yaml up -d
docker compose -f compose.cluster.yaml exec node-a vespiary setup-code
```

### nerdctl

For nerdctl, copy `deploy/compose/.env.example` to `deploy/compose/.env` if you have no
`.env` file yet. Set the absolute path to the shipped seccomp profile in `.env`. Replace
`/absolute/path/to/vespiary` with the checkout path as seen by nerdctl. Within the single quotes,
escape any apostrophe as `\'`. For example, write `a user's checkout` as `a user\'s checkout`.

```text
VESPIARY_SECCOMP_PROFILE='/absolute/path/to/vespiary/deploy/coder/docker/vespiary-seccomp.json'
```

On Rancher Desktop with containerd, nerdctl runs inside the VM and reads `.env` from the
shared checkout. From the repository root, confirm the VM can read the profile.

```sh
rdctl shell test -r "$(pwd -P)/deploy/coder/docker/vespiary-seccomp.json"
```

Clear any earlier shell override with `unset VESPIARY_SECCOMP_PROFILE`. Start a single node
from the repository root.

```sh
nerdctl compose --env-file deploy/compose/.env -f deploy/compose/compose.yaml up -d
```

For the cluster, set `VESPIARY_MASTER_KEY` in `.env` before starting it.

```sh
nerdctl compose --env-file deploy/compose/.env -f deploy/compose/compose.cluster.yaml up -d
```

Use the same `--env-file` and `-f` options for subsequent commands, including `exec vespiary
vespiary setup-code` for a single node or `exec node-a vespiary setup-code` for the cluster.

Rancher Desktop's macOS wrapper drops shell overrides in containerd mode, so keep the
VM-visible path in the shared `.env`. With native nerdctl, the launcher resolves the profile
from the checkout or an exported `VESPIARY_SECCOMP_PROFILE`. Use it for subsequent commands too.

```sh
./deploy/compose/nerdctl-compose.sh --env-file deploy/compose/.env -f deploy/compose/compose.yaml up -d
./deploy/compose/nerdctl-compose.sh --env-file deploy/compose/.env -f deploy/compose/compose.yaml exec vespiary vespiary setup-code
```

## Agent CLIs

The image has no agent CLIs, because their licenses and release pace are their vendors'. Add them
in one of three ways:

- **At runtime**, the simplest: `vespiary install agents claude,codex` in the container installs
  them into the volume (`/var/lib/vespiary/.local`), where they survive restarts and upgrades.
- **Built in:** uncomment `COMPOSE_FILE` in `.env` to add `compose.build.yaml`, set exact versions
  (`CLAUDE_CODE_VERSION=2.1.346`, ...) and run `docker compose up -d`. Compose builds the image as
  `vespiary:local`, which `docker compose pull` never replaces, so the CLIs change only when you
  change their versions. For GitHub Copilot, set `COPILOT_VERSION` in `.env`. The build stops until
  you review the [agents' terms](../legal.md) and set `ACCEPT_AGENT_TERMS=true` in `.env`.
- **Your own image:** `FROM ghcr.io/ovflowd/vespiary:<version>`, install your tools as root, then
  `USER 10001:10001`.

Jobs run inside the container, so it needs whatever your projects need to build and test:
compilers, package managers, browsers for end-to-end tests. A derived image is the usual answer.

Sign `--cli-login` accounts in with `docker compose exec -it vespiary vespiary accounts login <id>`
or the dashboard's Sign in: the daemon runs the provider's login in the container and shows you the
link and code ([providers.md](../providers.md#signing-in-on-a-headless-server)). By hand,
`vespiary accounts login <id> --print` shows the command:

```sh
docker compose exec -it vespiary sh -c 'CODEX_HOME=/var/lib/vespiary/accounts/ac_... codex login --device-auth'
```

## Review isolation

The image includes Bubblewrap. Read-only reviews of completed Git jobs use it to create a private
writable export of the reviewed commit regardless of the agent provider. The container examples
use a [seccomp allowlist](../../deploy/coder/docker/vespiary-seccomp.json) for native amd64 and
arm64, with the namespace and mount calls Bubblewrap needs. They also select the
[`vespiary-container` AppArmor profile](../../deploy/apparmor/vespiary-container), which permits
Bubblewrap's mounts and keeps restrictions on `/proc`, `/sys` and socket families. The daemon
runs as UID 10001 with all container capabilities dropped and `no-new-privileges`.
[Docker seccomp](https://docs.docker.com/engine/security/seccomp/),
[Docker AppArmor](https://docs.docker.com/engine/security/apparmor/)

On an AppArmor-enabled Docker host, install and load the profile before starting or upgrading
Vespiary. Run these commands on the Docker host from the root of the release checkout.

```sh
sudo install -m 0644 deploy/apparmor/vespiary-container /etc/apparmor.d/vespiary-container
sudo apparmor_parser -r /etc/apparmor.d/vespiary-container
```

Docker Engine applies the AppArmor setting on hosts with AppArmor. To use the engine's default
AppArmor profile on Compose nodes that do not need Bubblewrap, set
`VESPIARY_APPARMOR_PROFILE=docker-default` in `.env`. On hosts with SELinux, the active policy
also needs to allow Bubblewrap's mounts. The Linux host must support unprivileged user namespaces
and UID/GID mappings. Run `docker compose exec vespiary vespiary doctor` to check Bubblewrap
inside the container.

## Things to know

- **Jobs end with the container.** Stopping or recreating it stops running jobs, and the queue
  gives them back when it starts again. To let them finish, drain first with
  `vespiary nodes drain <id>`.
- **Codex's sandbox** needs Linux user namespaces, which the default seccomp profile of many
  runtimes blocks. If Codex jobs fail with sandbox errors, use a seccomp profile that allows user
  namespaces, or set `providers.codex.sandbox` to `danger-full-access` and let the container be the
  boundary. Read-only jobs always use Codex's `read-only` sandbox, so only the profile fixes those
  ([providers.md](../providers.md#codex)).
- **Git credentials** come from the projects' URLs, a credential helper, or SSH keys in
  `/var/lib/vespiary/.ssh`. Mount them read-only or create them in the volume. Prefer a
  fine-grained token or a deploy key per repository.
- **No Docker inside jobs.** The image has no Docker CLI or socket. Do not mount the host's Docker
  socket: it gives every agent root on the host.
- **On a cloud VM**, containers reach the VM's
  [metadata service](../security.md#cloud-metadata), and with it the VM's identity. Give the VM no
  role or managed identity, or close the service to containers on the Docker host, as root and again
  after every boot. DNS, which some clouds answer at the same address, stays open:

  ```sh
  for address in 169.254.0.0/16 168.63.129.16 100.100.100.200; do
    iptables -I DOCKER-USER -d "$address" -p tcp ! --dport 53 -j REJECT
  done
  ```

  On AWS, requiring IMDSv2 with a hop limit of 1 does the same.

- **Back up** with `docker compose exec vespiary vespiary backup /var/lib/vespiary/backup.vbak`
  (`docker exec vespiary ...` with `docker run`), `docker compose cp` the copy out, delete it, and
  keep separate copies of the [backup key](bare-metal.md#backups) and of the `master.key` in the data
  volume. The copy is one encrypted file, also with PostgreSQL, whose data is not in that volume. With SQLite you can also copy the volume
  (`vespiary_vespiary-data` with Compose, `vespiary-data` with `docker run`), only while the
  container is stopped: while it runs, nothing else may open or copy `vespiary.db`. To
  [restore](bare-metal.md#restoring) or to
  [move the database](bare-metal.md#moving-between-sqlite-and-postgresql), stop the container and run
  the command in a new one on the same volume, such as
  `docker compose run --rm vespiary restore /var/lib/vespiary/backup.vbak`.
- **Jobs can read the backups.** A container has no [agent user](../security.md#agent-user), so jobs
  run as the daemon's user. They can read `backup.key` and every backup kept in the data volume, as
  they can the database and `master.key`.

## Upgrades

If you run a 0.3.0 release candidate, start with [Move to 0.1.0](../updates.md#move-to-010).

Vespiary no longer starts with the database password `change-me`. Before you upgrade, give its role
another: `docker compose exec postgres psql -U vespiary -c '\password'` asks for it, so that it is in
no process list or shell history. Then put the same one in `POSTGRES_PASSWORD` and
`VESPIARY_STORE_URL` in `.env`.

Use the Compose files from the target release and prepare the Docker host with its
[review isolation profiles](#review-isolation) before recreating services.
With [nerdctl](#nerdctl), update `VESPIARY_SECCOMP_PROFILE` in the `.env` passed to Compose
to point to the profile in the target release checkout.

Before running the generated command, check the pin in `.env` and run `unset VESPIARY_IMAGE`
in your shell so later Compose commands also use the persisted pin.
The generated command supports the default `.env` and explicit `COMPOSE_ENV_FILES` paths
that resolve to that same file. For other files, change the last effective assignment in
your environment files and unset any exported override. If dotenv loading is disabled,
persist the pin wherever you launch Compose. Keep digest pins by resolving the new release
digest before updating.

For a published image, set `VESPIARY_IMAGE=ghcr.io/ovflowd/vespiary:<version>` in the Compose
project's `.env` and update any image override in the shell or your Compose configuration. Verify
the new tag with `docker compose config --images` and pull it with `docker compose pull`.
Use the same Compose files and options for each command, including `-f compose.cluster.yaml`
for the cluster example.

Migrations run on start. For a shared PostgreSQL store, drain the cluster and stop every Vespiary
member across all projects and hosts. Wait for them to exit before starting any upgraded member.
Use `docker compose stop` for the whole project, or `docker compose stop node-a node-b` to leave
PostgreSQL running in the cluster example. Keep the members stopped until their images are updated.
Start the upgraded services with `docker compose up -d`, then undrain the nodes. Upgrade satellites
after the primary or members are ready. See [Several nodes](bare-metal.md#several-nodes).

For a locally built image, run `git pull` and rebuild it using `docker build` or
`docker compose build --pull` with the CLIs built in, then follow the same stop and start order.
For plain Docker, change the image in your run command and use the same data volume when
recreating the container.

## Plain `docker run`

Use the [container profiles](#review-isolation) from the root of the release checkout.

```sh
docker volume create vespiary-data
docker run -d --name vespiary --restart unless-stopped \
  -p 127.0.0.1:7700:7700 -v vespiary-data:/var/lib/vespiary \
  --read-only --tmpfs /tmp:size=1g --cap-drop ALL --security-opt no-new-privileges \
  --security-opt seccomp=deploy/coder/docker/vespiary-seccomp.json \
  --security-opt apparmor=vespiary-container \
  ghcr.io/ovflowd/vespiary:0.3.0
docker exec vespiary vespiary config add dashboard.origins http://localhost:7700
docker exec vespiary vespiary setup-code
```
