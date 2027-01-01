# Design: unified nodes

Status: built as of 0.3.0, mainly in `src/cluster`: capabilities, `nodes add`, the tunnel and
reverse proxy, and file sharing with local confirmation, queued drops and expiry. See
[tunnel status](../cluster.md#tunnel-status) and [timing settings](../cluster.md#tunnel-settings).
Per-user packages run at login on [macOS](../deployment/macos.md) and
[Windows](../deployment/windows.md).

A node is any machine that runs Vespiary and is part of one instance. What it does is a set of
**capabilities**, each optional and each switched on or off later without joining again:

| Capability | What the node does                                              | Platforms             |
| ---------- | --------------------------------------------------------------- | --------------------- |
| `agents`   | Leases jobs and runs agent CLIs (Claude Code, Codex, OpenCode…) | Linux, macOS          |
| `runners`  | Hosts [remote runner](remote-runners.md) instances              | Linux                 |
| `files`    | Shares folders the node's own config names, through the primary | Linux, macOS, Windows |

This replaces two ideas: satellites that always run agents, and a separate "devices" noun for
machines that only share files. A laptop that only shares a folder, a GPU box that only runs jobs
and a VM that only hosts runners are the same thing with different capabilities.

## Capabilities

- They live in the store, on the node's row (`nodes.capabilities`), next to `draining`. A node
  declares the set it starts with (`cluster.capabilities` in its config, `init --capabilities`),
  and the store keeps it from then on, so an admin's change survives restarts.
- Admins change them from the primary: `vespiary nodes capabilities <node> --enable files`,
  `PATCH /api/v1/nodes/:id/capabilities` or the dashboard's Nodes page. A capability the node's
  platform cannot serve is refused (`E_CONFLICT`); the node reports its platform when it registers.
- **No `agents` means no jobs, by design.** The queue never leases to such a node, its executor
  reports capacity 0, and nothing treats it as broken: doctor and the providers page skip the
  login warnings, as they already do for capacity 0. Draining stays a separate, temporary switch.
- A satellite mirrors its capabilities from the primary on every heartbeat, as it mirrors draining.
- `vespiary install agents` and an agent login are only needed on nodes with `agents`. Init asks
  what a joining node does and skips the agent questions when the answer leaves `agents` out.

## Joining

`vespiary nodes add <name> [--capabilities agents,files]` on the primary, or Add node on the
Nodes page, prints the one command to run on the machine, once. As built, the command carries a
join code: `init --join` swaps it for the node's own `node` token, and the code ends when the node
first joins, or after 24 hours. The token is not bound up front: the first node that joins with it
binds it, as any node token does, since the joining machine picks its own node id. The node agent
is the same package on all three platforms. On Windows it runs only the `files` capability, and
on macOS `files` and `agents` for local-model jobs only (built later, for MLX). `runners` stays
Linux-only because the runner supervisor relies on systemd and POSIX users, and other providers'
jobs stay on Linux, where the executor has the agent user and systemd units.

## The tunnel

Each satellite opens one outbound WebSocket to `/api/v1/cluster/tunnel` using its node token,
the one `init --join` got for the join code and stored.
It needs no incoming port. The [tunnel guide](../cluster.md#the-tunnel) lists the calls in
each direction and the [timing settings](../cluster.md#tunnel-settings).

- The first join uses HTTPS. The primary accepts a tunnel only from a joined node.
  Satellite API calls fall back to HTTPS when the tunnel is down. Workers reach MCP on
  the primary directly, at the address the node joined with.
- `src/cluster/tunnel/protocol.mjs` defines JSON frames. After `hello` and `welcome`, the
  satellite sends `request` and the primary sends `call`. Both answer with `response`.
  The primary runs satellite requests through its API with `inject` for the same
  authentication, validation and rate limits as HTTPS.
- WebSocket pings test the connection. Heartbeats tell the primary whether the node is
  active. A disconnected file-only node can sleep without raising an alert.
- The session id survives reconnects. The primary can resend a call within its timeout.
  Satellite requests in flight fail as a dropped HTTPS request would. Callers handle retries.
- A PostgreSQL member can only call its own connected satellites. Asking another member
  returns `E_UNAVAILABLE`.

## File sharing

- **The node's config is the ceiling.** `files.roots` in the node's own config names each shared
  folder with a mode: `read` (list, stat, fetch), `outbox` (files the human drops for Vespiary) or
  `inbox` (create-only writes). Fixed deny globs (`.ssh`, `*.pem`, `*.key`, `.env*`, `.gnupg`,
  `.aws`, keychains, browser profiles, password vaults) can't be removed. The primary can only
  narrow this, never widen it, and nothing on the primary can edit the node's config.
- Operations name a root and a relative path. The node rejects `..`, absolute paths and, on
  Windows, drive-relative paths, alternate data streams, device names and 8.3 names, then resolves
  symlinks and junctions and checks containment again.
- Writes only create new files in `inbox` roots: no overwrite, delete, rename or executables, and
  drops get Mark of the Web on Windows and `com.apple.quarantine` on macOS.
- Fetched files land in `files/nodes/<node>/` as untrusted data.

### Implementation

- The node's ceiling is the `files` section of its bootstrap `config.yaml` (roots, extra deny
  patterns, limits), served only while the store says the node has `files`. The code is
  `src/cluster/files/`: `guard.mjs` (pure path rules, tested with every platform's rules on any
  OS), `roots.mjs`, `drops.mjs` and `share.mjs` (the node side, plain `node:fs`), `primary.mjs`
  and `transfer.mjs` (the primary side), `routes.mjs` (admin API).
- No separate `files` stream: six more tunnel ops (`files.roots`, `files.ls`, `files.stat`,
  `files.read`, `files.write`, `files.commit`) carry 1 MiB chunks as base64 in the JSON frames,
  under the existing 4 MiB and 16 MiB frame limits. Each is safe to resend: reads change nothing,
  a chunk is written at its own offset, and the node remembers a finished drop for an hour.
  The primary is a node too, and answers its own share without a tunnel.
- MCP tools are `nodes_files_list`, `node_ls`, `node_stat`, `node_fetch` and `node_put`.
  Approval kinds `node.files.fetch` and `node.files.put` are SYSTEM kinds, bound to node, root,
  path or name and sha256, and spent once. Admins on the CLI, API and dashboard act at once.
- The primary's narrowing is a per-node policy in the store's kv (`node-files`): `outboxFetch`
  (`auto`, `ask`, `deny`), `readFetch` and `writes` (`ask`, `deny`), `disabledRoots`.
- Local confirmation on the node is `files.confirm` in its config: `drops` (on unless the config
  turns it off) holds every drop, `fetches` (off unless turned on) holds fetches from `read`
  roots. A held drop is checked against its sha256, counted against the day's budget and the inbox
  quota, and kept in `files/staging/held/` until the person on the node accepts or rejects it with
  `vespiary nodes files held|accept|reject`, `/api/v1/files/held` or the node's own dashboard. No
  tunnel op reaches these, so the primary can't forge the answer. A held fetch fails with
  `E_CONFLICT` at the hash the approval would be bound to, before anyone on the primary is asked;
  an allowed fetch stays allowed for 25 hours (the longest approval wait, and an hour) while the
  file is unchanged, kept in the daemon's memory only. Each hold is decided once: a decision first
  renames its record. Holds go after a week, and the janitor sweeps the ones nobody listed. The
  hold protects only a node where nothing from the primary runs as the daemon's user.
  Use the local CLI on a machine without a desktop session.
- `queueWhileAsleep` is in the primary's per-node policy, on by default: a drop for a satellite
  whose tunnel is down waits under `files/staging/queued/` (and in the kv namespace
  `node-files-queue`) for up to a week. The member that queued it keeps the bytes and alone sends
  it, checked again against the node, its policy, its root and the requester, once the node's
  tunnel to that member is back (it looks every 30 seconds). Admins list and cancel queued drops
  (`vespiary nodes files queue|unqueue`); one being sent can't be cancelled.
- The janitor expires copies fetched into `files/nodes/` after `janitor.nodeFilesRetentionDays`
  (30, at most 7 under pressure and 2 at critical), files staged for drops that were never sent,
  and the bytes of queued drops the queue no longer knows.

## Security model

- **The orchestrator never holds node credentials.** A node token lives only on its node. The
  primary authenticates the tunnel; it never sends the token anywhere, and no MCP tool returns it.
- **The node's own config is the ceiling** for files, and the platform for agents and runners. A
  compromised primary or a prompt-injected orchestrator can switch capabilities only within that.
- **Capabilities are admin-only.** Changing them needs an admin (owner passkey session, admin token or the
  local socket), never the `orchestrator` or `agent` role, and every change is audited
  (`node.capabilities`) and emits a `node.capabilities` event.
- **Approvals** cover orchestrator fetches from `read` roots, orchestrator puts and jobs requested
  by runner sessions. The system supplies the approval text and each approval is spent once.
- **Audit** on both sides: the primary's audit log for every capability change, approval and file
  operation, and the node's own JSONL log of what it served.
- A stolen node token can only act as that node: answer for it with untrusted data, lease jobs if
  it has `agents`. `vespiary nodes rm` and `vespiary tokens revoke` cut it off.
