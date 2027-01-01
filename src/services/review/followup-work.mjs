import { fromJson } from '#store/columns.mjs';
import { readInSteps, sqlList } from '#store/sql.mjs';

import { indexedBy } from '../check-runs.mjs';

/** @import {ServiceDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @typedef {{state:'landed'|'ended'|'active',reason:string,title:string,base:string|null,finished:boolean,landedHeads:Map<string,string>,followups:boolean,ran:boolean,nothing:boolean,dismissed:boolean,updatedAt:number}} Work */

/** Reporters kept per record. Only one that still has a future matters. */
const REPORTERS = 20;

/** @param {Row} row - Record
 * @returns {string[]} Work items that reported it, the newest last */
export const reportersOf = row => String(row.works).split(',');

/**
 * Moves the reporter to the end of the list and keeps the newest ones.
 *
 * @param {string[]} known - Earlier reporters
 * @param {string} id - Newest one
 * @returns {string} The newest reporters, comma separated
 */
export const withReporter = (known, id) =>
  [...known.filter(item => item !== id), id].slice(-REPORTERS).join(',');

/** One landing puts a defect on the target. It only goes away with its work
 * when none of its reporters can land any more.
 * @param {string[]} ids - Work items that reported it
 * @param {Map<string,Work>} works - Their states
 * @returns {Work|undefined} The landed or the last ended one, or nothing while that is open */
export function settledWork(ids, works) {
  const reporters = ids.map(id => works.get(id));
  return (
    reporters.find(work => work?.state === 'landed') ??
    (reporters.every(work => work?.state === 'ended')
      ? reporters.at(-1)
      : undefined)
  );
}

/**
 * Read the merge queues once: a landing that an earlier release found on the
 * target by itself has no audit record, and only the queue knows what was taken
 * out. `leftAt` can be the time of the update, so it does not tell when.
 * @param {ServiceDeps} deps - Services
 * @returns {Promise<{ landed: Map<string, number>, live: Set<string>, removed:
 * Set<string>, projects: Set<string>, heads:Map<string,{project:string,head:string,reviewedAt:number}> }>} Which jobs the queues landed, hold or
 * removed, and their projects
 */
async function queued({ store }) {
  const rows = await store.all(
    "SELECT value FROM kv WHERE namespace='merge.queue'"
  );
  /** @type {Map<string,number>} */
  const landed = new Map();
  const live = new Set();
  const heads = new Map();
  const removed = new Set();
  const projects = new Set();
  for (const row of rows) {
    const lane = fromJson(row.value, {});
    projects.add(lane.project);
    for (const e of lane.entries ?? []) {
      const { id, state, gate } = e;
      if (['landed', 'landed-equivalent'].includes(state)) {
        const at = e.finishedAt ?? e.reviewedAt ?? 0;
        landed.set(id, at).set(gate?.of ?? id, at);
      } else if (state === 'removed') {
        removed.add(id);
      } else if (!['retired', 'superseded'].includes(state)) {
        live.add(id).add(gate?.of);
        heads.set(id, {
          project: lane.project,
          head: e.head,
          reviewedAt: e.reviewedAt,
        });
      }
    }
  }
  return { landed, live, removed, projects, heads };
}

/** The queue drops old entries, and the audit log does not know what it only
 * found on the target in earlier releases.
 * @param {ServiceDeps} deps - Services
 * @param {string[]} ids - Jobs
 * @param {Map<string,number>} landed - What the queue still has
 * @returns {Promise<Map<string,number>>} When each of them landed, if it did */
async function withAudit({ store }, ids, landed) {
  const rows = await readInSteps(ids, part =>
    store.all(
      `SELECT target, MAX(at) AS at FROM audit
       WHERE action IN ('merge.landed','merge.landed-equivalent') AND target IN ${sqlList(part)}
       GROUP BY target`,
      part
    )
  );
  return new Map([
    ...landed,
    ...rows.map(
      row => /** @type {const} */ ([String(row.target), Number(row.at)])
    ),
  ]);
}

/** @param {ServiceDeps} deps - Services
 * @param {string[]} ids - Jobs
 * @returns {Promise<{landed:Map<string,number>,heads:Awaited<ReturnType<typeof queued>>["heads"]}>} Landings and active entries */
export async function loopQueue(deps, ids) {
  const { landed, heads } = await queued(deps);
  const times = await withAudit(deps, ids, landed);
  return { landed: times, heads };
}

/** Find work a person had reviewed outside its loop. It can land although the
 * loop ended without an approval.
 * @param {ServiceDeps} deps - Services
 * @param {string[]} ids - Rounds of all work items
 * @returns {Promise<Set<string>>} Approved rounds */
async function approvedOutside({ store }, ids) {
  const reviews = await readInSteps(ids, part =>
    store.all(
      `SELECT parent_id, metadata FROM jobs${indexedBy(store, 'jobs_parent')}
       WHERE kind='review' AND state='succeeded' AND review_root IS NULL
       AND parent_id IN ${sqlList(part)}`,
      part
    )
  );
  return new Set(
    reviews
      .filter(row => fromJson(row.metadata, {}).verdict === 'APPROVED')
      .map(row => String(row.parent_id))
  );
}

/** @param {Row} root - Work item
 * @param {string[]} ids - Its rounds
 * @param {Awaited<ReturnType<typeof queued>> & {approved:Set<string>}} queue - Merge queues and approvals outside a loop
 * @returns {string|undefined} Why it will not land, as far as anybody knows */
function ending(root, ids, queue) {
  if (ids.some(id => queue.live.has(id))) {
    return;
  }
  if (root.state === 'cancelled') {
    return 'Its work was cancelled';
  }
  if (root.state === 'failed') {
    return 'Its work failed';
  }
  if (ids.some(id => queue.removed.has(id))) {
    return 'Its work was taken out of the merge queue';
  }
  if (ids.some(id => queue.approved.has(id))) {
    return;
  }
  // Dismissing a loop says nothing about whether its findings still apply.
  if (fromJson(root.review_data, {}).dismissed) {
    return;
  }
  if (root.review_status === 'stopped') {
    return 'Its review was stopped, so the work never landed';
  }
  // Without a merge queue this can also mean the branch was merged by hand.
  if (
    root.review_status === 'superseded' &&
    queue.projects.has(root.project_id)
  ) {
    return 'Its work was replaced before it landed';
  }
  const { commit } = fromJson(root.metadata, {});
  if (root.state === 'succeeded' && !commit) {
    return 'Its work changed nothing';
  }
}

/** @param {Row} row - Work item
 * @returns {boolean} Whether the host confirms this exact commit merged */
export function pullLanded(row) {
  const { commit, pullRequest } = fromJson(row.metadata, {});
  return Boolean(
    commit &&
    pullRequest?.state === 'merged' &&
    pullRequest.mergedHead === commit
  );
}

/** @param {Row} row - Job
 * @returns {boolean} False for one that never got past the queue */
const hasRun = ({ state, attempts, started_at }) =>
  state === 'succeeded' || Number(attempts) > 0 || started_at !== null;

/** In a git project a round that changed nothing still records the commit it
 * started from.
 * @param {Row} row - Round
 * @returns {boolean} Whether it ended without a change of its own */
const leftNothing = ({ state, metadata }) => {
  const { commit, baseCommit, committed } = fromJson(metadata, {});
  return (
    ['succeeded', 'failed', 'cancelled'].includes(state) &&
    (commit ? committed === false && commit === baseCommit : !committed)
  );
};

/** @param {Row} root - Work item
 * @param {Row[]} members - Its rounds
 * @returns {Pick<Work,'ran'|'nothing'>} Whether any of them ran, and whether it
 * finished with nothing to land */
const roundsOf = (root, members) => ({
  ran: members.some(hasRun),
  nothing: root.state === 'succeeded' && members.every(leftNothing),
});

/**
 * @param {ServiceDeps} deps - Services
 * @param {string[]} roots - Work items
 * @returns {Promise<Row[]>} Their rounds
 */
async function membersOf({ store }, roots) {
  const found = await readInSteps(roots, part => {
    const list = sqlList(part);
    return store.all(
      `SELECT id, project_id, review_root, title, state, attempts, started_at, review_status, review_data, base_ref, metadata, updated_at FROM jobs
       WHERE kind='agent' AND (id IN ${list} OR review_root IN ${list})`,
      [...part, ...part]
    );
  });
  // A round that is asked about itself can come with two steps.
  return [...new Map(found.map(row => [row.id, row])).values()];
}

/** Find out what became of work items, by the job ID of their first round.
 * Deleted jobs are left out: nothing is known about them.
 * @param {ServiceDeps} deps - Services
 * @param {string[]} roots - Work items
 * @returns {Promise<Map<string,Work>>} Their state */
export async function workStates(deps, roots) {
  const works = new Map();
  if (!roots.length) {
    return works;
  }
  const rows = await membersOf(deps, roots);
  if (!rows.length) {
    return works;
  }
  const ids = rows.map(row => String(row.id));
  const lanes = await queued(deps);
  const approved = await approvedOutside(deps, ids);
  const queue = { ...lanes, approved };
  const landed = await withAudit(deps, ids, lanes.landed);
  const groups = Map.groupBy(rows, row => row.review_root ?? row.id);
  for (const [id, members] of groups) {
    const root = members.find(row => row.id === id);
    if (!root) {
      continue;
    }
    const reason = ending(
      root,
      members.map(row => row.id),
      queue
    );
    const rootData = fromJson(root.review_data, {});
    const landedMembers = members.filter(
      row =>
        landed.has(row.id) ||
        pullLanded(row) ||
        (rootData.landedHead &&
          rootData.landedHead === fromJson(row.metadata, {}).commit)
    );
    const pending = reason ? 'ended' : 'active';
    const canLand = members.some(
      row => queue.live.has(row.id) || queue.approved.has(row.id)
    );
    works.set(id, {
      state:
        landedMembers.length || rootData.landed === true ? 'landed' : pending,
      landedHeads: new Map(
        landedMembers.map(row => [row.id, fromJson(row.metadata, {}).commit])
      ),
      reason: reason ?? '',
      title: root.title,
      base: root.base_ref,
      finished: root.state === 'succeeded',
      dismissed: !canLand && rootData.dismissed === true,
      updatedAt: Number(root.updated_at),
      followups: fromJson(root.metadata, {}).followups === true,
      ...roundsOf(root, members),
    });
  }
  return works;
}
