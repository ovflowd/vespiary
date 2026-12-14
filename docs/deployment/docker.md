# Docker

The image `ghcr.io/ovflowd/vespiary` runs the daemon as user 10001 with its data in the volume
`/var/lib/vespiary`. It works the same on Docker Engine, Docker Desktop, Rancher Desktop (with the
dockerd engine or nerdctl) and OrbStack, on amd64 and arm64.

There is no published image before the first release. Until then, build it in the root of a clone
and use `vespiary:local` wherever this page says `ghcr.io/ovflowd/vespiary`:

```sh
docker build -t vespiary:local .
```

With Compose, set `VESPIARY_IMAGE=vespiary:local` in `.env`.

## Compose

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary/deploy/compose
cp .env.example .env
docker compose up -d
docker compose exec vespiary vespiary setup-code
```

Open `http://localhost:7700`, enter the code and register a passkey. The setup wizard does the rest,
or the CLI inside the container:

```sh
docker compose exec vespiary vespiary install agents claude,codex
docker compose exec vespiary vespiary accounts add codex --api-key -
docker compose exec vespiary vespiary projects add web --git https://github.com/me/web.git
docker compose exec vespiary vespiary status
```

An alias saves typing: `alias vsp='docker compose exec vespiary vespiary'`.

What the Compose file sets up:

- the port on `127.0.0.1` only. Passkeys work on `http://localhost`; anything reachable from other
  machines belongs behind a TLS reverse proxy ([dashboard.md](../dashboard.md#reaching-it)).
- `config.yaml` as the bootstrap config, which seeds `dashboard.origins` with
  `http://localhost:7700`. Docker's port mapping means requests do not come from loopback inside the
  container, so Vespiary needs the origin spelled out. If you change `VESPIARY_PORT`, or put a
  proxy in front, change the origin too, either in `config.yaml` before the first start or with
  `vespiary config set dashboard.origins` after.
- a read-only root filesystem, no capabilities, `no-new-privileges`, and a 1 GiB `/tmp`.
- SQLite in the volume. For PostgreSQL, uncomment the three lines in `.env` (`COMPOSE_PROFILES`,
  `POSTGRES_PASSWORD`, `VESPIARY_STORE_URL`) and start again.

`.env.example` documents every variable. To try a cluster on one machine,
`compose.cluster.yaml` runs two members on ports 7700 and 7701 with a shared PostgreSQL:

```sh
docker compose -f compose.cluster.yaml up -d     # needs POSTGRES_PASSWORD and VESPIARY_MASTER_KEY in .env
docker compose -f compose.cluster.yaml exec node-a vespiary setup-code
```

Then open `http://localhost:7700` (node A) or `http://localhost:7701` (node B).

## Agent CLIs

The published image has no agent CLI, because their licenses and release pace are their vendors'.
Three ways to add them:

- **At runtime:** `vespiary install agents claude,codex` inside the container installs them into the
  volume (`/var/lib/vespiary/.local`), so they survive restarts and image upgrades. This is the
  simplest.
- **Built in:** uncomment `COMPOSE_FILE` in `.env`, which adds `compose.build.yaml`, set exact
  versions (`CLAUDE_CODE_VERSION=2.1.346`, ...) and `docker compose up -d`. Compose builds the image
  from the checkout under the local name `vespiary:local`, so `docker compose pull` never replaces
  it with the published image. The CLIs then move only when you change their versions.
- **Your own image:** `FROM ghcr.io/ovflowd/vespiary:<version>` plus your tools (language runtimes,
  build dependencies your projects need), installed as root and then `USER 10001:10001`.

Jobs run inside the container, so the image (or the volume) needs whatever your projects need to
build and test: compilers, package managers, browsers for end-to-end tests. A derived image is the
usual answer.

Log in `--cli-login` accounts inside the container, in the account's folder. `vespiary accounts
login <id>` prints the command. Device-code logins need no browser:

```sh
docker compose exec -it vespiary sh -c 'CODEX_HOME=/var/lib/vespiary/accounts/ac_... codex login --device-auth'
```

## Things to know

- **Jobs end with the container.** Stopping or recreating it stops running jobs; the queue gives
  them back when it starts again. Drain first (`vespiary nodes drain <id>`) to let them finish.
- **Codex's sandbox** needs Linux user namespaces, which the default seccomp profile of many
  runtimes blocks for unprivileged containers. If Codex jobs fail with sandbox errors, run the
  container with a seccomp profile that allows user namespaces, or set `providers.codex.sandbox` to
  `danger-full-access` and let the container be the boundary. Read-only jobs always use Codex's
  `read-only` sandbox, so only the profile fixes them ([providers.md](../providers.md#codex)).
- **Git credentials** come from the projects' URLs, a credential helper, or SSH keys in
  `/var/lib/vespiary/.ssh`; mount them read-only or create them in the volume. Prefer a fine-grained
  token or a deploy key per repository.
- **Docker inside jobs** is not available: the image has no Docker CLI and no socket. Mounting the
  host's Docker socket gives every agent root on the host; do not.
- **Back up** the data volume (`vespiary_vespiary-data` with Compose, `vespiary-data` with plain
  `docker run`), and `master.key` in it separately.
- **Upgrades:** `docker compose pull && docker compose up -d`. With an image built from the
  checkout, update the checkout instead (`git pull`) and build again: `docker build` as above, or
  `docker compose build --pull` with the agent CLIs built in, then `docker compose up -d`.
  Migrations run on start.

## Plain `docker run`

```sh
docker volume create vespiary-data
docker run -d --name vespiary --restart unless-stopped \
  -p 127.0.0.1:7700:7700 -v vespiary-data:/var/lib/vespiary \
  --read-only --tmpfs /tmp:size=1g --cap-drop ALL --security-opt no-new-privileges \
  ghcr.io/ovflowd/vespiary:latest
docker exec vespiary vespiary config add dashboard.origins http://localhost:7700
docker exec vespiary vespiary setup-code
```
