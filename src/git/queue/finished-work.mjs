import { replaced } from './range-approval.mjs';

/** @import {Services,Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */
/** @typedef {Pick<Entry,'id'|'head'|'candidate'|'reviewedBase'|'reviewedAt'|'leftAt'|'finishedAt'>} Landed */
/** @typedef {{base:string,entry:Landed,repaired:Pick<Entry,'id'|'head'|'sourceBranch'>[]}} Landing - A target, the entry that landed there, and those it repaired */
/** @typedef {Landing & {branches:string[]}} Finished - A landing, and the branches it accounts for */

const ns = 'merge.finished';

/** @param {Lane} lane - Queue
 * @param {Entry} e - Finished work
 * @returns {Landing|undefined} Nothing unless it landed */
export function landingOf({ base, entries }, e) {
  if (['landed', 'landed-equivalent'].includes(e.state)) {
    const repaired = entries.filter(row => e.gate?.chain?.includes(row.id));
    return { base, entry: e, repaired };
  }
}

/** Branch cleanup needs a landing for as long as a branch of that work exists.
 * @param {Services} services - Store
 * @param {Project} p - Git project
 * @param {Lane} lane - Queue that still holds the entry
 * @param {Entry} e - Work about to be dropped */
export async function saveFinished({ kv }, p, lane, e) {
  const landing = landingOf(lane, e);
  if (!landing) {
    return;
  }
  const { id, head, candidate, reviewedBase, reviewedAt, leftAt } = e;
  const rows = [e, ...landing.repaired, ...replaced(lane, e)];
  /** @type {string[]} */
  const branches = [];
  for (const { sourceBranch } of rows) {
    const key = JSON.stringify([p.id, p.source, sourceBranch]);
    // Cleanup drops this receipt with the branch.
    const created = await kv.get('git-created', key);
    if (sourceBranch && created) {
      branches.push(sourceBranch);
    }
  }
  if (branches.length) {
    /** @type {Finished} */
    const record = {
      base: landing.base,
      entry: { id, head, candidate, reviewedBase, reviewedAt, leftAt },
      repaired: landing.repaired.map(row => ({ id: row.id, head: row.head })),
      branches,
    };
    await kv.set(ns, JSON.stringify([p.id, p.source, id]), record);
  }
}

/** @param {Services['kv']} kv - Store
 * @param {Project} p - Git project
 * @returns {Promise<[string,Finished][]>} Its records by key */
async function records(kv, p) {
  const prefix = `${JSON.stringify([p.id, p.source]).slice(0, -1)},`;
  const keys = await kv.keys(ns);
  /** @type {[string,Finished][]} */
  const rows = [];
  for (const key of keys.filter(name => name.startsWith(prefix))) {
    const record = await kv.get(ns, key);
    if (record) {
      rows.push([key, record]);
    }
  }
  return rows;
}

/** @param {Pick<Services,'kv'>} services - Store
 * @param {Project} p - Git project
 * @returns {Promise<Landing[]>} Landings the queue no longer holds */
export async function finishedWork({ kv }, p) {
  const rows = await records(kv, p);
  return rows.map(([, record]) => record);
}

/** @param {Pick<Services,'kv'>} services - Store
 * @param {Project} p - Git project
 * @param {Set<string>} branches - Every branch of the remote */
export async function forgetFinished({ kv }, p, branches) {
  const rows = await records(kv, p);
  for (const [key, record] of rows) {
    if (!record.branches.some(name => branches.has(name))) {
      await kv.delete(ns, key);
    }
  }
}
