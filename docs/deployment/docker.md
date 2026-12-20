# Docker

The image `ghcr.io/ovflowd/vespiary` runs the daemon as user 10001, with its data in the volume
`/var/lib/vespiary`. It works on Docker Engine, Docker Desktop, Rancher Desktop (dockerd or
nerdctl) and OrbStack, on amd64 and arm64.

To build from a clone, run `docker build -t vespiary:local .` in its root and set
`VESPIARY_IMAGE=vespiary:local`.

## Compose

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary/deploy/compose
sed 's|^VESPIARY_IMAGE=.*|VESPIARY_IMAGE=ghcr.io/ovflowd/vespiary:0.1.0|' .env.example > .env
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
- Keeps SQLite in the volume. For PostgreSQL, uncomment `COMPOSE_PROFILES`, `POSTGRES_PASSWORD`
  and `VESPIARY_STORE_URL` in `.env` and start again.

`.env.example` documents every variable.

To try a cluster on one machine, set `POSTGRES_PASSWORD` and `VESPIARY_MASTER_KEY` in `.env`.
`compose.cluster.yaml` runs two members, on ports 7700 and 7701, with a shared PostgreSQL:

```sh
docker compose -f compose.cluster.yaml up -d
docker compose -f compose.cluster.yaml exec node-a vespiary setup-code
```

## Agent CLIs

The image has no agent CLIs, because their licenses and release pace are their vendors'. Add them
in one of three ways:

- **At runtime**, the simplest: `vespiary install agents claude,codex` in the container installs
  them into the volume (`/var/lib/vespiary/.local`), where they survive restarts and upgrades.
- **Built in:** uncomment `COMPOSE_FILE` in `.env` to add `compose.build.yaml`, set exact versions
  (`CLAUDE_CODE_VERSION=2.1.346`, ...) and run `docker compose up -d`. Compose builds the image as
  `vespiary:local`, which `docker compose pull` never replaces, so the CLIs change only when you
  change their versions. For GitHub Copilot, set `COPILOT_VERSION` in `.env`.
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
writable export of the reviewed commit regardless of the agent provider. The Linux host must
allow unprivileged user namespaces and UID/GID mappings, and the container's seccomp and AppArmor
or SELinux profiles must permit Bubblewrap's nested namespaces and mounts. Docker's default
[seccomp profile](https://docs.docker.com/engine/security/seccomp/) can block these calls. Use a
runtime with compatible profiles for these reviews. Run `docker compose exec vespiary vespiary
doctor` to check Bubblewrap inside the container.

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
- **Back up** the data volume (`vespiary_vespiary-data` with Compose, `vespiary-data` with
  `docker run`) only while the container is stopped, and keep a separate copy of the `master.key`
  in it. While it runs, nothing else may open or copy `vespiary.db`: run
  `docker exec vespiary vespiary backup /var/lib/vespiary/backup.db`, `docker cp` the copy out and
  delete it. For PostgreSQL use `pg_dump` as in the [backup guide](bare-metal.md#backups).
- **Upgrade** with `docker compose pull && docker compose up -d`. Migrations run on start. With an
  image built from the checkout, run `git pull`, build again (`docker build` as above, or
  `docker compose build --pull` with the CLIs built in), then `docker compose up -d`.

## Plain `docker run`

```sh
docker volume create vespiary-data
docker run -d --name vespiary --restart unless-stopped \
  -p 127.0.0.1:7700:7700 -v vespiary-data:/var/lib/vespiary \
  --read-only --tmpfs /tmp:size=1g --cap-drop ALL --security-opt no-new-privileges \
  ghcr.io/ovflowd/vespiary:0.1.0
docker exec vespiary vespiary config add dashboard.origins http://localhost:7700
docker exec vespiary vespiary setup-code
```
