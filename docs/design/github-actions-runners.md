# Design: GitHub Actions runners

Status: experimental, including [satellite pools](../runners.md#on-satellites).
Tested only against a fake GitHub API and a fake runner;
see [What was built](#what-was-built) for where the build differs. It builds on the
[remote runners](remote-runners.md) work in `src/runners`: a second runner kind in its registry,
reusing its per-slot users, reset, port protection and unit rendering. Nothing here may be built as
a parallel system. Parts of this page predate the move of remote runners to the vendor's
orchestrator mode; where they differ, remote-runners.md wins.

## What was built

The code is `src/runners/github/`; the user docs are
[runners.md](../runners.md#github-actions-runners). Where it differs from the plan below:

- **Kind, not adapter members.** `RunnerKind` gained `mcp` and `checkSecret`, and its Claude
  members (`orchestratorArgs`, `slotArgs`) became optional. The reconciler sends `github` pools to
  `reconcileGithubPool` (`reconcile.mjs`, `pass.mjs`, `slot.mjs`); the registrar is
  `registrar.mjs` and `client.mjs`.
- **Nodes:** GitHub pools need the `runners` capability. On a node with `agents`, runner slots
  whose unit runs (Claude sessions, GitHub runners idle or busy) count against the node's capacity:
  the executor leases fewer jobs, and the reconciler keeps fewer runners warm. A node without
  `agents` is bounded by the pool's count only.
- **JIT handover:** a 0600 file the daemon writes, which root's `slot-credential`
  (`ExecStartPre=+`) renames into a root-only spool, checks (regular, one link, the daemon's,
  0600, small; the daemon named at install, in a directory root entered once it checked it) and
  copies, at most the size checked, to `/run/vespiary-ci/<n>.start` for the slot user, with the
  checks the Claude and Codex scripts share. Not `LoadCredential=`:
  systemd reads its source as root, following links, from a directory the daemon writes. `slot-run`
  exports only `ACTIONS_RUNNER_INPUT_JITCONFIG` from it and execs the listener. Persistent runners
  get `config.sh` inputs in `/run/vespiary-ci/<n>.register` instead, which `slot-prepare` reads and
  a root `ExecStartPre=+rm` deletes right after, so neither the listener nor any job step can read
  the registration token. Not an `EnvironmentFile=`: systemd reloads one for every command, so
  `ExecStopPost=` failed to spawn once the file was deleted, and a daemon-written one would reach
  root's commands (`LD_PRELOAD`).
- **Manifest:** `/etc/vespiary/runners.json` gained an optional `github` block (slots, Docker
  mode, architecture, limits), and the Claude orchestrator and slots became optional, so a node can
  run only CI. Each install keeps the other kind's part.
- **Job timeout:** enforced by the reconciler (it stops the unit and records the job as cancelled
  by `timeout`), not `RuntimeMaxSec=`, which a pool option cannot set on a shared template. Pool
  `memory` and `cpu` go through `systemctl set-property --runtime` (polkit verb `set-property`).
- **Job hooks:** files in a per-slot drop box (`<root>/ci/events/<n>`, the slot user's, the
  daemon's group) instead of a socket. The daemon reads them without following links, bounded,
  deletes them, and builds run links itself; there is no cross-check with the jobs API yet.
- **Release check:** the archive's SHA-256 against GitHub's `downloads` endpoint for the scope only,
  not also the release asset `digest`.
- **Credentials:** the pool's own Vespiary secret (App JSON or token). Shared GitHub accounts did
  not exist on main when this was built.
- **Satellites, built later:** the primary drives a satellite's slots over its tunnel and pushes
  each start to it ([runners.md](../runners.md#on-satellites)). There is no node-token route for
  JIT configs: the node never asks for one, so it needs no authorization or rate limit of its own.
- **Not built:** autoscaling, the slot table
  for `ExecStopPost`, nftables rules, a read-only tool cache template, the vm-azure template change,
  the 30 s leader poll pushed to nodes (each node polls its own pools).

Facts were checked against `actions/runner` **v2.339.1** (released 2026-12-16; source read, nothing
run) and docs.github.com. Tags: **[V]** verified, with its source in the
[appendix](#appendix-verified-facts), **[U]** unverified.

## The three runner kinds

| Kind     | Who starts the work                            | What it needs                                                         | Isolation                                                                                                   | Status                       |
| -------- | ---------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `claude` | A claude.ai user, in a self-hosted environment | An environment secret; outbound HTTPS                                 | One user per instance, wiped between sessions; sessions can read the secret                                 | Supported (v1)               |
| `codex`  | One paired device of one ChatGPT login         | An interactive ChatGPT login on the host                              | Not achievable to the spec's bar; built as an experimental kind with that said plainly                      | Experimental, off by default |
| `github` | A workflow run in a GitHub repository          | A GitHub App or fine-grained token held by the daemon; outbound HTTPS | One user per slot, wiped after each job; jobs read their own runner's registration, nothing of the daemon's | Designed here, not built     |

## Fitting the adapter

A standalone `RunnerKind` with `provider: null`. It uses the base interface's `prepareStart` to
mint a JIT config before every start, and adds optional members other kinds ignore:

- `registrar`: mints and deletes registrations with the daemon's credential.
- `onExit(code)`: maps exit codes, below.
- `cleanup(slot)`: the per-job cleanup below.

## Model

- **One job per runner.** Just-in-time runners:
  `POST /orgs/{org}/actions/runners/generate-jitconfig` or `/repos/{owner}/{repo}/...` with `name`,
  `runner_group_id` (required on both), `labels` and `work_folder` **[V]**. The runner takes one
  job, deletes its config and exits 0 **[V]**. `--persistent` is an opt-in that has **no per-job
  cleanup** and whose drain cancels a running job; the CLI says so.
- **Fixed warm pool** of `count` idle slots per node. Only outbound HTTPS to github.com,
  api.github.com and `*.actions.githubusercontent.com` is needed **[V]**.
- **No satellites in v1**, as in the base design: the reconciler refuses GitHub pools on satellite
  nodes, and there is no node-token route for JIT configs. A later phase would need a per-node,
  per-pool authorization, a rate limit and an audit entry.
- **Autoscaling later.** The scale set API needs only outbound HTTPS but is an undocumented preview
  API with a Go-only client **[V]**; the pool keeps room for it behind a flag.
- **Settings** (in `runner_pools.options`): `scope` (`org:<org>` or `repo:<owner>/<repo>`), `group`
  (resolved by name), `labels`, `count`, `cpu`, `memory`, `diskFloor`, `jobTimeout`, `docker`
  (`none` or `rootless`), `persistent`, `allowPublic`, `allowInternal`.
- **Names** are `vsp-<node>-<slot>-<random6>`; labels always include `vespiary` and
  `vespiary-node-<node>`, plus `self-hosted`, `linux` and the architecture, because whether GitHub
  adds them to JIT runners is **[U]**.
- **Slots and capacity.** `vespiary install runners --kind github --max-slots N` (root) precreates
  the slot users; `count` is capped at N with a clear error. Each slot reserves `memory` in the
  base design's gate.

## Credentials

- **A GitHub App** with organization **Self-hosted runners: write** (org scope) or repository
  **Administration: write** (repo scope), plus **Metadata: read** **[V]**. Fine-grained tokens with
  the same permissions are the alternative; classic tokens are refused unless forced. The key is a
  Vespiary secret, decrypted only in the daemon. A 403 or 404 names the missing permission.
- **JIT config handover.** `run.sh --jitconfig` puts it in `/proc/*/cmdline` of three processes
  **[V]**. Instead the daemon writes the config to a 0600 file in its own directory, and the slot
  unit loads it with `LoadCredential=`. An `ExecStartPre=` as the slot user decodes it (a base64
  JSON map of `.runner`, `.credentials`, `.credentials_rsaparams` **[U, from `Runner.cs` as read by
  review]**) into the runner root, and `Runner.Listener run` starts with no JIT argument or
  variable, so neither argv nor `environ` carries it. If that fails in testing, the fallback is
  `ACTIONS_RUNNER_INPUT_JITCONFIG` in the unit environment; the listener only clears its managed
  copy **[V]**, so `/proc/<listener>/environ` is expected to keep it.
- **What a job can still read:** its own runner's single-use registration and credentials, already
  bound to this job. The daemon deletes its copy once the unit is active, and `ExecStartPre=`
  refuses a missing or already used one.
- Credentials, JIT configs and registration tokens are never logged, kept after use or returned.

## Isolation

### Public, internal and fork pull requests

A fork's pull request can run arbitrary code, and GitHub says self-hosted runners should almost
never serve public repositories **[V]**. Checks are part of the registrar from its first step, so no
build can register without them:

- Before **every** JIT mint (cached at most 5 minutes) and every 5 minutes: repo scope needs
  `private` visibility; org scope needs the runner group's `allows_public_repositories: false`
  **[V]**. `internal` needs `allowInternal`, since every enterprise member can push to it.
- The org and repo setting that runs workflows from fork pull requests on private repositories is
  read (`GET .../actions/permissions/fork-pr-workflows-private-repos` **[V]**; the permission it
  needs is **[U]**); doctor and the periodic check warn when it is on.
- On a change: no new mints, every **idle** registration of the pool is deleted at once, and an
  alert is raised. `allowPublic: true` overrides, with a warning everywhere.

### Users

One system user per slot (`vespiary-ci-<n>`), none in group `vespiary` or `docker`, with fixed uids
and non-overlapping subordinate ranges. The runner's own cleanup misses volumes, images and
containers steps start themselves, and its process tracking uses a variable steps can unset
**[V]**; with a user per slot, everything the job left belongs to that user.

### Network and local ports

The base design's rules apply unchanged: the same `IPAddressDeny=` list on the slot unit and the
slot user's slice, the default-deny nftables set on `meta skuid` (RFC 1918, `100.64.0.0/10`, the
tailnet, plus an allowlist), no access to `127.0.0.1:7700`, and `SocketBindDeny=` for 7700 and the
runner health ports. `InaccessiblePaths=` covers `VESPIARY_HOME` and the signer and agent sockets.

### Docker

`docker: rootless` gives each slot its own rootless dockerd. The runner hardcodes a
`/var/run/docker.sock` bind mount for container jobs and Docker actions, ignoring `DOCKER_HOST`
**[V]**. Under rootless Docker, container root maps to the slot uid, which is not in group `docker`,
so even a present rootful socket should refuse it **[U]**; container jobs, `services:` and Docker
actions likely fail either way. Rootful and rootless-only nodes are both tested on Ubuntu 24.04
before the docs list what works. A node-level pull-through registry mirror, read-only to jobs,
keeps per-job image pruning within pull limits. A VM per job is the stronger option, later.

### Cleanup after each job

Root does only what needs root, and reads nothing the job or the daemon wrote:

- `ExecStopPost=+` runs `systemctl kill user@<uid>.service` and `loginctl terminate-user` for the
  slot's uid, taken from a root-owned slot table that `vespiary install` writes.
- Everything else runs as the slot user (`setpriv --reuid --regid --clear-groups`, `rm -rf
  --one-file-system`), so symlinks and races cannot make it touch other users' files: the runner
  root, the work directory, `~/.config/systemd/user`, the home (reset from a root-owned skeleton,
  so dotfiles, `~/.docker/config.json`, `~/.npmrc`, `~/.git-credentials` and caches go), the per-job
  Docker data root, and files of that uid in `/tmp`, `/var/tmp`, `/dev/shm` and `/dev/mqueue`.
  Slot users are in `/etc/cron.deny` and `/etc/at.deny`.
- The fresh runner copy is made as the slot user from a cache the daemon owns and slot users can
  only read (`cp --reflink=auto`).
- The polkit rule accepts only instance names in the slot table, with verbs `start`, `stop`, `kill`
  and `reset-failed`.
- Any failure takes the slot out of service and alerts; it does not come back by itself. Before
  each mint the reconciler checks free space against `diskFloor` and refuses below it.
- `RUNNER_TOOL_CACHE` is per slot and writable, seeded from a read-only template, and discarded
  after the job, so `actions/setup-*` can download on a miss. `actions/cache` is the cross-job
  cache.

## Lifecycle

- **Install.** Download `actions-runner-linux-<x64|arm64>-<version>.tar.gz` and check its SHA-256
  against the release asset `digest` and the `downloads` endpoint **[V]**. The daemon keeps the
  verified cache and refreshes it.
- **Starts are daemon-driven.** Slot units have `Restart=no`: every start needs a fresh JIT config
  from `prepareStart`. While the daemon is down or upgrading, slots are not replaced and the warm
  pool drains to zero; running jobs are unaffected. The docs say so.
- **Updates.** JIT runners cannot turn auto-update off **[V]**. A runner that updates exits 3 or 4;
  Vespiary deletes the old registration by id, refreshes the slot copy and replaces it.
  `ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1` goes in the slot unit's `Environment=` so a
  too-old runner exits 7 instead of 1 **[V]**. Deprecation dates come from
  `GET .../actions/runners/deprecations/{version}`; doctor warns 14 days ahead.
- **Exit codes** (supervising `Runner.Listener` directly keeps them **[V]**): 0 replace; 1 and 2
  retry with backoff; 3 and 4 delete, refresh and replace; 5 session conflict, alert; 6
  configuration refreshed, refresh and replace; 7 refresh the cache, then replace. **Any** exit
  within 60 s of start backs the slot off exponentially up to 15 minutes, whatever the code, so a
  firewall or broker problem cannot become a mint loop.
- **Job timeout.** `jobTimeout` becomes `RuntimeMaxSec=` on the slot unit. Reaching it sends
  SIGTERM, which cancels the job **[V]**; the history records it as cancelled by Vespiary.
- **Adoption after a daemon restart.** The reconciler lists its units and the GitHub runners whose
  names carry its node prefix. Before each POST it stores the intended name, so a registration whose
  id was never stored is still matched and cleaned up by name.
- **Drain.** SIGTERM cancels a running job **[V]**, so a runner is never signalled while it may
  hold one. Drain stops replacing slots, then for each idle runner deletes the registration. REST
  documents DELETE as forcing the removal, with only 204 and 422 listed **[V]**; whether it refuses
  a busy runner is **[U]**. So a successful DELETE does not lead to a stop: the unit keeps running
  until local evidence shows no job (no job-started marker, no `Runner.Worker` child) and GitHub
  reports `busy: false`, or the listener exits by itself. A 422 or unknown error means "busy, let it
  finish". Unresolved until tested against real GitHub.
- **Back-off.** On 403 or 429 use `retry-after`, then `x-ratelimit-reset`, else at least a minute,
  then exponential **[V]**. JIT mints count against the secondary limits **[V]**.

## Status

- No health endpoint. State combines the unit, the exit code and GitHub's runner list (`status`,
  `busy`, `version`) **[V]**. The leader polls each scope at most every 30 s with `If-None-Match`
  and pushes status to nodes; nodes do not poll GitHub themselves.
- **Job details** come from a root-owned, read-only job-started and job-completed hook that runs as
  the slot user and writes one size-limited JSON line to a per-slot socket the daemon owns. Its
  content is untrusted: the daemon keeps only owner, repo and numeric run and job ids that validate,
  builds `https://github.com/<owner>/<repo>/actions/runs/<run_id>/job/<job_id>` itself, and
  cross-checks with the jobs API when the credential has Actions read. Hook strings never go into
  alerts or orchestrator input.
- Per runner: node, state, labels, version, repository, workflow, job link, duration, memory; the
  last 50 jobs per pool.
- Alerts per pool and node, with the base design's hysteresis: cannot register; a runner offline
  after being idle longer than 2 minutes (never one that just ran a job); version within 14 days of
  deprecation; cleanup failed; disk below `diskFloor`; a visibility or fork-setting change.
- Commands are the shared ones: `vespiary runners add github --scope org:<org> --group <group>
  --labels <labels> --count <n>`, plus `ls`, `show`, `set`, `drain`, `stop`, `rm`, `logs`,
  `doctor`. `doctor` checks the permission, visibility and fork settings, outbound access, Docker
  sockets, free disk and the cached version.

## Workflows

Jobs select these runners with `runs-on: [self-hosted, vespiary, <label>]` or a group. Vespiary
never edits workflows. These machines lack most tools of GitHub-hosted images; operators install
them in the VM template, or rely on the per-slot tool cache.

## Test plan

- A **fake GitHub API** (JIT, runners list and delete, groups, visibility, fork settings,
  deprecations, rate-limit headers, ETags) and a **fake runner** that takes one job from a control
  file, exits with a chosen code and cancels on SIGTERM.
- Cases: registration; one job then replacement; daemon restart mid-job; drain with a job delivered
  after DELETE was accepted (not cancelled) and with DELETE refused; exits 1, 3, 6 and 7 including
  the fast-exit backoff; cleanup failure takes the slot out; a planted user unit, crontab entry,
  dotfile and Docker image must not survive cleanup; 403 and 429 back-off; missing permission
  named; public and internal refused, overrides, and an idle registration deleted on a change; the
  JIT config and credential absent from argv, environ, logs, API and audit; hook output with a
  `javascript:` URL and oversized strings.
- **Real:** one private repository on an Ubuntu 24.04 VM with a plain job, a container job and a
  `services:` job, if credentials are available. Until then the docs say it is untested.

## Implementation plan

After the remote-runners work is merged:

1. `src/runners/kinds/github/`: the kind, `registrar.mjs` (App tokens, JIT, delete, back-off,
   **visibility, group and fork checks as preconditions of every mint**), `release.mjs`, the fake
   API and runner. Tests include the public refusal from here on.
2. `deploy/systemd/vespiary-ci@.service`, the cleanup, `install runners --kind github --max-slots`
   (users, slot table, skeleton, cron and at deny, rootless Docker), the polkit entries.
3. Reconciler support: daemon-driven starts, exit codes and backoff, adoption, drain.
4. Job hook channel, job history, alerts.
5. CLI options, API validation, dashboard columns.
6. vm-azure template and docs.

## Appendix: verified facts

Sources: **R** `actions/runner` v2.339.1 source; **G** docs.github.com (REST self-hosted runners
and Actions permissions, permissions for Apps and fine-grained tokens, self-hosted runner
reference, rate limits) and the 2026-06-12 changelog; **S** `actions/scaleset` v0.5.0.

| Fact                                                                                                | Source                           |
| --------------------------------------------------------------------------------------------------- | -------------------------------- |
| JIT endpoints, body `name`, `runner_group_id` (required on both), `labels` 1 to 100, `work_folder`  | G                                |
| Org: Self-hosted runners write; repo: Administration write; Metadata read for visibility            | G                                |
| `ACTIONS_RUNNER_INPUT_*` read, then cleared with `Environment.SetEnvironmentVariable(key, null)`    | R                                |
| `run.sh` passes arguments on to `Runner.Listener` via `run-helper.sh`                               | R                                |
| `.runner`, `.credentials`, `.credentials_rsaparams` written into the runner root                    | R                                |
| After one job the runner deletes its session and config and exits 0                                 | R                                |
| Exit codes 0 to 7, including 6 `RunnerConfigurationRefreshed`; 7 only with the variable set, else 1 | R (`Constants.cs`, `Program.cs`) |
| SIGTERM and SIGINT both cancel the running job                                                      | R                                |
| `DELETE .../actions/runners/{id}` "forces the removal"; responses 204 and 422                       | G                                |
| `fork-pr-workflows-private-repos` settings at org and repo level                                    | G                                |
| Offline ephemeral runners removed after 1 day                                                       | G                                |
| No `disable_update` in the JIT body; deprecations endpoint gives dates                              | G, R                             |
| Release assets linux x64 and arm64; SHA-256 in the asset `digest` and `downloads`                   | G                                |
| Runner list fields `status`, `busy`, `ephemeral`, `version`, `runner_group_id`; no current job      | G                                |
| Runner group `allows_public_repositories` (default false)                                           | G                                |
| Job containers and Docker actions bind `/var/run/docker.sock`                                       | R                                |
| Rate limits 5,000 per hour (Apps more); secondary limits, POST 5 points                             | G                                |
| Scale set API: preview, long poll, Go client                                                        | S                                |

## Unverified

- Default labels on JIT runners.
- Whether REST DELETE refuses a busy runner; the drain race as a whole.
- Writing the decoded JIT files directly and starting the listener without the config.
- `/proc/<listener>/environ` keeping the JIT config (expected) in the fallback.
- The permission needed to read the fork PR settings.
- Rootless Docker with container jobs, `services:` and Docker actions, with and without rootful
  Docker present.
- nftables `skuid` rules for rootless container egress.
- Anything live against a real organization or repository. No credentials were used.
