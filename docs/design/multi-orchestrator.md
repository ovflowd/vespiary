# Several orchestrators

Status: built in `src/orchestrator` as of 0.3.0. User documentation lives in
[architecture.md](../architecture.md#several-orchestrators),
[configuration.md](../configuration.md#orchestrator), [cli.md](../cli.md#orchestrators) and
[mcp.md](../mcp.md).

## Why

One orchestrator is one provider account. When that account hits its usage limit, nothing is
planned until it resets, and a busy instance waits on a single agent. Several orchestrators, each on
its own account, share the work and the limits.

## Shape

- **Configuration.** `orchestrator.instances` lists the extra orchestrators (`id`, `provider`,
  `model`, `account`, `mode`, `enabled`). The section's own fields configure `main`,
  the default for `vespiary orchestrator`. The
  prompt, the guard settings and `orchestrator.routing` are shared.
- **Runtime.** The `orchestrator` module (still leader only) runs one controller per orchestrator,
  each with its own tmux session (`vespiary-orchestrator-<id>`), working folder
  (`orchestrators/<id>/`), key-value namespace (`orchestrator:<id>`), guard and token. `main` uses
  `vespiary-orchestrator`, `orchestrator/` and the `orchestrator` namespace.
- **Identity.** Each orchestrator's token has the scope and label `orchestrator:<id>`
  (`orchestrator` for `main`), so audit rows, replies, jobs and approvals show which one acted.

## Coordination

A coordinator on the leader hands each open request and each finished job to one orchestrator by
taking a lease in the store's `leases` table (`orchestrator.claim:request:<id>`,
`orchestrator.claim:job:<id>`, 10 minutes). It renews a healthy holder's lease when it checks
the claim with less than five minutes left. A lock per item keeps controllers that hear
the same event from assigning it twice.

- New items go to the orchestrator holding the fewest (`least-loaded`, the default) or the next in
  turn (`round-robin`). A job goes back to the orchestrator that queued it when it can work.
- An orchestrator that pauses on a usage limit, fails to start, is stopped or is disabled is not
  healthy. The next look at any of its items releases the claim and hands it to a healthy one, with
  an `orchestrator.handoff` event. When nobody is healthy, claims stay where they are.
- Each controller's waiting work (nudges, the resume prompt, the dashboard's counts) is only its
  share. `list_requests` shows an orchestrator its own requests and the unclaimed ones, and `reply`
  refuses a request another orchestrator holds.
- The owner's chat lines are typed into the holder's session only.
- Planning is claimed by the orchestrators themselves with `claim_work` and `release_work`, which
  take leases named `orchestrator.work:<key>`, so two never plan the same feature.
- The board is shared: `set_status` from an orchestrator token writes that orchestrator's section,
  and the board is the sections joined under `## Orchestrator <id>` headings. One section alone is
  the whole board, as before. A human's `vespiary board set` replaces everything. Each section gets
  an equal share of the board's limit, so one long section never refuses the others' writes.
- The chat auto-reply for a usage-limit pause (`orchestrator/usageLimited`) is written only when
  every enabled orchestrator is paused, with the earliest reset.

## Failover

Claims live in the store under orchestrator ids, not node ids, so a new leader's controllers find
them and carry on. With one orchestrator nothing is leased and nothing changes.

## Not done

- Usage per orchestrator is a daily tally in its key-value namespace, not a column of the usage
  table: grouping `vespiary usage` by orchestrator would need a migration.
