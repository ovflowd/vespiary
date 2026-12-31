/** What the merge queue has to know before it starts a fix for a red required
 * check: whether it may look for the cause, and what a look already said. */

import { fromJson } from '#store/columns.mjs';

import {
  CI_REPAIR,
  isRepairPaused,
  LIMITS,
  otherRelease,
  overLimit,
  repairUsage,
} from './ci-repair-limits.mjs';
import { gaveUp } from './ci-repair-work.mjs';
import { reportOf } from './ci-repair.mjs';
import { ACTIVE_STATES, QUEUE_STATES } from './constants.mjs';

/** @import { Deps } from './ci-repair-steps.mjs' */
/** @import { Project } from './types.d.ts' */
/** @typedef {{id:string,active:boolean,gaveUp:boolean,idleSince:number|null,report:string,jobs:number,logless:number[]}} CauseJob `idleSince` while no node works on it, `report` only of one that succeeded */
/** @typedef {{blocked?:string,paused?:boolean,job?:CauseJob,over?:'causes'|'day'}} CauseState */

/** @param {Deps} deps - Services
 * @param {Project} project - Project
 * @param {{entry:string,since:number,branch:string,job?:string}} failure - Queue
 * entry, when it failed, the queue's target and the job known to look
 * @returns {Promise<CauseState>} The job that looked at this failure, or why none
 * may start now */
export async function causeState(deps, project, failure) {
  const { entry, since, branch, job } = failure;
  const blocked = await otherRelease(deps);
  if (blocked) {
    return { blocked };
  }
  const paused = await isRepairPaused(deps, project, branch);
  if (paused) {
    return { paused };
  }
  const columns =
    'SELECT id, state, created_at, available_at, metadata FROM jobs';
  // By its id where the queue has it: the other way reads every job.
  const [where, values] = job
    ? ['WHERE id = ? AND project_id = ?', [job, project.id]]
    : [
        `WHERE project_id = ? AND created_by = ? AND created_at >= ?
         AND (metadata ->> 'ciEntry') = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
        [project.id, CI_REPAIR, since, entry],
      ];
  const row = await deps.store.get(`${columns} ${where}`, values);
  if (!row) {
    const used = await repairUsage(deps, project.id, '');
    const causes = used.causes >= LIMITS.causes ? 'causes' : undefined;
    return { over: causes ?? (overLimit(used, 1) && 'day') };
  }
  const id = String(row.id);
  const over = gaveUp(row);
  const active = QUEUE_STATES.includes(row.state) && !over;
  const { ciJobs = 0, ciLogless = [] } = fromJson(row.metadata, {});
  let report = '';
  if (row.state === 'succeeded') {
    report = await reportOf(deps, id);
  }
  const idleSince = ACTIVE_STATES.includes(row.state)
    ? null
    : Math.max(Number(row.created_at), Number(row.available_at));
  return {
    job: {
      id,
      active,
      gaveUp: over,
      idleSince,
      report,
      jobs: ciJobs,
      logless: ciLogless,
    },
  };
}
