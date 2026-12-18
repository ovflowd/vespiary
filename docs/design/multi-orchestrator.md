# Several orchestrators

Status: implemented. User documentation lives in
[architecture.md](../architecture.md#several-orchestrators),
[configuration.md](../configuration.md#orchestrator), [cli.md](../cli.md#orchestrators) and
[mcp.md](../mcp.md).

## Why

One orchestrator is one provider account. When that account hits its usage limit, nothing is
planned until it resets, and a busy instance waits on a single agent. Several orchestrators, each on
its own account, share the work and the limits.

## Shape

- **Configuration.** `orchestrator.instances` lists the extra orchestrators (`id`, `provider`,
  `model`, `account`, `mode`, `enabled`). The section's own fields stay the orchestrator `main`, so
  an existing config needs no migration and `vespiary orchestrator …` keeps acting on `main`. The
  prompt, the guard settings and `orchestrator.routing` are shared.
- **Runtime.** The `orchestrator` module (still leader only) runs one controller per orchestrator,
  each with its own tmux session (`vespiary-orchestrator-<id>`), working folder
  (`orchestrators/<id>/`), key-value namespace (`orchestrator:<id>`), guard and token. `main` keeps
  the names a single orchestrator had, so an upgrade adopts its running session.
- **Identity.** Each orchestrator's token has the scope and label `orchestrator:<id>`
  (`orchestrator` for `main`), so audit rows, replies, jobs and approvals show which one acted.

## Coordination

A coordinator on the leader hands each open request and each finished job to one orchestrator by
taking a lease in the store's `leases` table (`orchestrator.claim:request:<id>`,
`orchestrator.claim:job:<id>`, 10 minutes, renewed on every guard tick). It decides under a lock per
item, so when all controllers hear the same event, the first decides and the rest agree.

- New items go to the orchestrator holding the fewest (`least-loaded`, the default) or the next in
  turn (`round-robin`). A job goes back to the orchestrator that queued it when it can work.
- An orchestrator that pauses on a usage limit, fails to start, is stopped or is disabled is not
  healthy. The next look at any of its items releases the claim and hands it to a healthy one, with
  an `orchestrator.handoff` event. When nobody is healthy, claims stay where they are.
- Each controller's waiting work (nudges, the dashboard's counts) is only its share. `list_requests`
  shows an orchestrator its own requests and the unclaimed ones, and `reply` refuses a request
  another orchestrator holds.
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
- The resume prompt still lists every open request; the instructions and `list_requests` narrow it.
