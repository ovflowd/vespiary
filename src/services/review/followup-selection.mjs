import { conflict, isVespiaryError } from '#core/errors.mjs';
import { CommitUnknown } from '#store/errors.mjs';

import { claim, lockChoice } from './followup-jobs.mjs';
import { learnedOf, testKind } from './followup-learned.mjs';
import { pendingFixes, targetsOf } from './followup-match.mjs';

/** @import {Actor} from '../types.d.ts' */
/** @import {Deps,Enqueue,JobOptions} from './followup-jobs.mjs' */
/** @import {Followup,Scope} from './followups.mjs' */

const selectionChanged = 'The findings changed. Review your selection again.';

/** @typedef {{project:string,ids:string[],key?:string}} Selection */
/** @typedef {Selection & {root?:string,targets:Awaited<ReturnType<typeof targetsOf>>}} Group */

/** Match only within a project. A learned test names its own branch even
 * though it has no work item to look up.
 * @param {Deps} deps - Services
 * @param {Followup[]} items - Visible records
 * @returns {Promise<Group[]>} Jobs in order of first selection */
async function partition(deps, items) {
  /** @type {Map<string,Group>} */
  const groups = new Map();
  for (const project of Map.groupBy(items, item => item.projectId).values()) {
    const targets = await targetsOf(deps, project);
    const pending = await pendingFixes(deps, project, targets);
    for (const [root, cases] of pending) {
      for (const item of cases) {
        const test = testKind(item);
        const base = test
          ? learnedOf(item).branch
          : targets.bases.get(item.workId);
        const key = JSON.stringify([
          item.projectId,
          item.sourceDigest,
          item.privateContext,
          test,
          base,
          !test && root,
          !base && targets.required && Boolean(item.workId),
        ]);
        const group = groups.get(key) ?? {
          key,
          project: item.projectId,
          root,
          targets,
          ids: /** @type {string[]} */ ([]),
        };
        group.ids.push(item.id);
        groups.set(key, group);
      }
    }
  }
  const order = items.map(item => item.id);
  return [...groups.values()].toSorted(
    (a, b) => order.indexOf(a.ids[0]) - order.indexOf(b.ids[0])
  );
}

/** @typedef {{ids:string[],jobId?:string,error?:string,unknown?:true}} Outcome */
/** @typedef {JobOptions & {expected?:string[][]}} SelectionOptions */

/** A single finding only needs matching once, under the choice lock.
 * @param {Deps} deps - Services
 * @param {Followup[]} items - Visible selection
 * @returns {Promise<Selection[]>} Groups to confirm or queue */
async function plan(deps, items) {
  if (items.length === 1) {
    return [{ ids: [items[0].id], project: items[0].projectId }];
  }
  return partition(deps, items);
}

/** @param {Deps} deps - Services
 * @param {Enqueue} enqueue - Queue
 * @param {(scope:Scope,id:string)=>Promise<Followup>} get - Scoped lookup
 * @returns {{queueJob:typeof queueJob,previewJobs:typeof previewJobs}} Selection operations */
export function makeQueueJob(deps, enqueue, get) {
  /** @param {Scope} scope - Authorized visibility
   * @param {string[]} ids - Selected records
   * @returns {Promise<Followup[]>} Visible findings in selection order */
  async function read(scope, ids) {
    const items = [];
    for (const id of new Set(ids)) {
      const item = await get(scope, id);
      items.push(item);
    }
    return items;
  }

  /** @param {Scope} scope - Authorized visibility
   * @param {string[]} ids - Selected records
   * @returns {Promise<string[][]>} Only the membership, never private job details */
  async function previewJobs(scope, ids) {
    const items = await read(scope, ids);
    const groups = await plan(deps, items);
    return groups.map(group => group.ids);
  }

  /** @overload
   * @param {Scope} scope
   * @param {[string]} ids
   * @param {Actor} actor
   * @param {SelectionOptions} [options]
   * @returns {ReturnType<typeof claim>} */
  /** @overload
   * @param {Scope} scope
   * @param {string[]} ids
   * @param {Actor} actor
   * @param {SelectionOptions} [options]
   * @returns {Promise<Awaited<ReturnType<typeof claim>>|{count:number,groups:Outcome[]}>} */
  /** Each job commits independently so a full or unavailable branch cannot
   * undo work already queued for another one.
   * @param {Scope} scope - Authorized visibility
   * @param {string[]} ids - Selected records
   * @param {Actor} actor - Caller
   * @param {SelectionOptions} [options] - Queue entry point and decision
   * @returns {Promise<Awaited<ReturnType<typeof claim>>|{count:number,groups:Outcome[]}>} One job or the individual outcomes */
  async function queueJob(scope, ids, actor, options = {}) {
    const items = await read(scope, ids);
    const groups = await plan(deps, items);
    if (
      options.expected &&
      JSON.stringify(options.expected) !==
        JSON.stringify(groups.map(group => group.ids))
    ) {
      throw conflict(selectionChanged);
    }
    /** @param {Selection} group - Planned job
     * @returns {ReturnType<typeof claim>} Committed job */
    const queue = group =>
      confirmClaim(
        deps.tx,
        () => read(scope, group.ids),
        async () => {
          await lockChoice(deps, group.project);
          const current = await read(scope, group.ids);
          if (
            current.some(
              item => item.jobId || item.dismissedAt || item.issueUrl
            )
          ) {
            throw conflict('Select open follow-ups');
          }
          const checked = await partition(deps, current);
          if (
            checked.length !== 1 ||
            checked[0].project !== group.project ||
            (groups.length > 1 && checked[0].key !== group.key)
          ) {
            throw conflict(selectionChanged);
          }
          return claim(deps, current, actor, {
            root: checked[0].root,
            targets: checked[0].targets,
            enqueue,
            append: !options.enqueue,
            ...options,
          });
        }
      );
    return groups.length === 1 ? queue(groups[0]) : queueGroups(groups, queue);
  }
  return { queueJob, previewJobs };
}

/** Confirm the assignments for the exact job this transaction tried to save.
 * @param {Deps['tx']} tx - Group transaction
 * @param {()=>Promise<Followup[]>} read - Scoped lookup after the transaction
 * @param {()=>ReturnType<typeof claim>} queue - Queue and assign the findings
 * @returns {ReturnType<typeof claim>} Confirmed job */
async function confirmClaim(tx, read, queue) {
  /** @type {Awaited<ReturnType<typeof claim>>|undefined} */
  let claimed;
  try {
    return await tx.run(async () => {
      claimed = await queue();
      return claimed;
    });
  } catch (error) {
    if (error instanceof CommitUnknown && claimed) {
      const jobId = claimed.jobId;
      // A lost COMMIT reply can leave the database temporarily unreadable.
      const saved = await read().catch(() => null);
      if (saved?.every(item => item.jobId === jobId)) {
        return claimed;
      }
    }
    throw error;
  }
}

/** @param {Selection[]} groups - Independent jobs in selection order
 * @param {(group:Selection)=>ReturnType<typeof claim>} queue - One transaction
 * @returns {Promise<{count:number,groups:Outcome[]}>} Only committed findings count */
async function queueGroups(groups, queue) {
  /** @type {Outcome[]} */
  const results = [];
  let count = 0;
  for (const group of groups) {
    try {
      const job = await queue(group);
      results.push({ ids: group.ids, jobId: job.jobId });
      count += job.count;
    } catch (error) {
      results.push({
        ids: group.ids,
        ...(error instanceof CommitUnknown && {
          unknown: /** @type {const} */ (true),
        }),
        error: isVespiaryError(error)
          ? error.message
          : 'Could not queue this job. Refresh and try again.',
      });
    }
  }
  return { count, groups: results };
}
