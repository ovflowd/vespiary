import { branchJob } from '../branches/work-target.mjs';
import {
  cancellationScope,
  cancelReplaced,
  eligible,
  runs,
  withRepository,
} from './cancel.mjs';
import { CI_DISCOVERY_MS } from './constants.mjs';
import { replaced, replacement, repositoryKey } from './replaced.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */
/** @import { Context, Client, Move } from './cancel.mjs' */

/** A matching branch name alone cannot establish who published the commit.
 * @param {Context} ctx - Leader
 * @param {Project} project - Current project
 * @param {Move} move - Possible old publication */
async function recover(ctx, project, move) {
  const { jobs, kv } = ctx.services;
  const owner = branchJob(move.branch);
  const writers = await jobs.writersOf(project.id, move.sha);
  for (const { id, branch, metadata } of writers) {
    if (
      owner &&
      branch === move.branch &&
      metadata.mergeBranch === branch &&
      metadata.pushed === true &&
      metadata.mergeSource === move.repository
    ) {
      const lineage = await jobs.publicationLineage(project.id, [id]);
      if (lineage.includes(owner)) {
        await replaced(kv, project, branch, move.sha);
        return;
      }
    }
  }
}

/** @typedef {{page:number,status:string,after:number,moves:Map<string,Move>}} Cursor */

/** Only use a listing for discovery. The cancellation pass independently
 * reads all runs for the exact branch and commit, including on a later leader.
 * @param {Context} ctx - Leader
 * @param {Client} client - Bound account
 * @param {Project} project - Push destination
 * @param {Cursor} cursor - Next page for this project */
async function scanPage(ctx, client, project, cursor) {
  const { get, repo } = client;
  const { page, status } = cursor;
  const raw = await get(
    `/actions/runs?event=push&status=${status}&per_page=100&page=${page}`
  );
  const { workflow_runs: items, total_count: total } = runs.parse(raw);
  const binding = {
    project: project.id,
    repository: repositoryKey(project.source),
  };
  const moves = new Map(cursor.moves);
  for (const item of items) {
    const { data: move } = replacement.safeParse({
      ...binding,
      branch: item.head_branch,
      sha: item.head_sha,
    });
    if (move && eligible(item, move, repo.path)?.status === status) {
      moves.set(JSON.stringify(move), move);
    }
  }
  // A cancellation can remove a run from this status filter and shift the
  // next page. Finish listing this status before creating any receipts.
  if (page * 100 < Math.min(total, 1000) && items.length === 100) {
    cursor.moves = moves;
    cursor.page++;
    cursor.after = 0;
    return;
  }
  if (moves.size) {
    const scope = await cancellationScope(ctx, client, project.id);
    if (!scope || scope.required.size) {
      return;
    }
    for (const move of moves.values()) {
      if (!ctx.isLeader()) {
        return;
      }
      await recover(ctx, project, move);
    }
  }
  cursor.moves.clear();
  cursor.page = 1;
  cursor.status = status === 'queued' ? 'in_progress' : 'queued';
  if (status === 'queued') {
    cursor.after = 0;
  }
}

/** Scan one page on idle ticks. The listing only supplies leads. Each receipt
 * gets a complete branch and SHA lookup before it can cancel anything.
 * @param {Context} ctx - Daemon
 * @returns {()=>Promise<void>} Non-overlapping timer callback */
export function cancellationWorker(ctx) {
  // Charge credential lookups, pagination and cancellations alike. Leave
  // capacity for observing CI and landing on the same GitHub account.
  let next = 0;
  const { host } = ctx;
  /** @type {HostDeps['fetch']} */
  const fetch = (...args) => {
    const now = host.now();
    next = Math.max(now, next) + 1500;
    return host.fetch(...args);
  };
  const worker = { ...ctx, host: { ...host, fetch } };
  let discover = 0;
  let index = 0;
  let preferRetry = false;
  /** @type {Map<string,Cursor>} */
  const cursors = new Map();
  return async () => {
    const now = ctx.host.now();
    if (!ctx.isLeader() || now < next) {
      return;
    }
    const busy = await cancelReplaced(worker, preferRetry);
    if (busy) {
      preferRetry = !preferRetry;
      return;
    }
    if (now < discover || !ctx.isLeader()) {
      return;
    }
    discover = now + CI_DISCOVERY_MS;
    const all = await ctx.services.projects.list();
    const projects = all.filter(p => p.sourceKind === 'git' && p.pushBranches);
    for (let i = 0; i < projects.length; i++) {
      const project = projects[index++ % projects.length];
      const repository = repositoryKey(project.source);
      const binding = { project: project.id, repository };
      const key = JSON.stringify(binding);
      const cursor = cursors.get(key) ?? {
        page: 1,
        status: 'queued',
        after: 0,
        moves: new Map(),
      };
      if (now < cursor.after) {
        discover = Math.min(discover, cursor.after);
        continue;
      }
      discover = now;
      cursor.after = now + CI_DISCOVERY_MS;
      cursors.set(key, cursor);
      await withRepository(worker, binding, (client, current) =>
        scanPage(worker, client, current, cursor)
      );
      return;
    }
  };
}
