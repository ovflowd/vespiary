/** What became of the jobs of a repair, and whether its steps need another. */

import { HOUR_MS } from '#core/constants.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { CI_REPAIR } from './ci-repair-limits.mjs';
import {
  failedAgain,
  NOT_STARTED,
  NOTHING_LEFT,
  put,
  setWaiting,
  tell,
} from './ci-repair-steps.mjs';
import { QUEUE_STATES } from './constants.mjs';
import { workStates } from './review/followup-work.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Deps, Step } from './ci-repair-steps.mjs' */
/** @import { Facts, Outcome } from './ci-repair.mjs' */
/** @import { Work } from './review/followup-work.mjs' */

export const ACTOR = { by: CI_REPAIR };
/** A guess: how long a step may take to run again, and a job to start. */
export const WAIT_MS = 6 * HOUR_MS;

/** @param {Row} job - Job of a repair
 * @returns {boolean} Whether it used up its attempts and only waits to be tried by hand */
export const gaveUp = ({ state, metadata }) =>
  state === 'parked' &&
  ['attempts', 'target'].includes(fromJson(metadata, {}).parkReason);

/** Without this somebody could resume it beside the job that follows it.
 * @param {Deps} deps - Transaction
 * @param {Row} job - Job that is over */
export async function retire(deps, job) {
  if (job.state === 'parked') {
    const reason = 'Its attempts are used up';
    await deps.queue.cancel(job.id, { ...ACTOR, reason });
  }
}

/** A run of an older commit can end after the landing, so only one that has
 * the landed commit says that the repair did not help.
 * @param {Deps} deps - Transaction
 * @param {Work} work - Landed repair
 * @param {Step[]} steps - Steps still red
 * @param {Facts} facts - What GitHub said
 * @returns {Promise<Outcome>} What to ask GitHub, or which steps need another repair */
async function afterLanding(deps, work, steps, facts) {
  const ids = [...work.landedHeads.keys()];
  let landing;
  if (ids.length) {
    landing = await deps.store.get(
      `SELECT at, data FROM audit WHERE action = 'merge.landed'
       AND target IN ${sqlList(ids)} ORDER BY at DESC LIMIT 1`,
      ids
    );
  }
  const { new: commit } = fromJson(landing?.data, {});
  // What waits was judged after the repair began, maybe in a run that has it.
  const asked = steps.filter(
    step => commit && (step.row.waits_since || failedAgain(step))
  );
  const again = [];
  const unread = [];
  for (const step of asked) {
    const { sha, runId, attempt } = step.record;
    const key = `${sha} ${commit}`;
    const contains = facts.landed?.get(key);
    if (contains) {
      again.push(step);
    } else if (contains === false) {
      await put(deps, step.row, { run_id: runId, attempt, waits_since: null });
    } else if (facts.unread?.has(key)) {
      unread.push(step);
    } else {
      return { want: { kind: 'landed', key, sha, commit } };
    }
  }
  await setWaiting(deps, unread, true);
  if (!commit) {
    await setWaiting(deps, steps, false);
  }
  const at = Number(landing?.at ?? work.updatedAt);
  if (!again.length && !unread.length && deps.clock.now() - at >= WAIT_MS) {
    await tell(deps, steps, 'norun');
  }
  return { again };
}

/** Whether Vespiary itself took back the newest job of a repair, because its
 * steps had passed, repairs were off or no node took it. Nobody turned it down then.
 * @param {Deps} deps - Transaction
 * @param {Row} last - Newest repair job
 * @returns {Promise<boolean>} Whether the repair may go on */
async function wasTakenBack({ store }, last) {
  const { ciRepair } = fromJson(last.metadata, {});
  const job = await store.get(
    `SELECT state, error, metadata FROM jobs WHERE project_id = ?
     AND (metadata ->> 'ciRepair') = ? AND created_at >= ?
     AND NOT (created_by = ? AND mode = 'ro') ORDER BY created_at DESC, id DESC LIMIT 1`,
    [last.project_id, ciRepair, last.created_at, CI_REPAIR]
  );
  const reason = fromJson(job?.metadata, {}).cancelled?.reason ?? job?.error;
  return (
    job?.state === 'cancelled' && [NOTHING_LEFT, NOT_STARTED].includes(reason)
  );
}

/** What the last repair left to do.
 * @param {Deps} deps - Transaction
 * @param {Row} last - Newest repair job
 * @param {Step[]} steps - Steps with broken code
 * @param {Facts} facts - What GitHub said
 * @returns {Promise<Outcome>} What to ask GitHub, or which steps need another repair */
export async function afterRepair(deps, last, steps, facts) {
  if (gaveUp(last)) {
    await retire(deps, last);
    return { again: steps };
  }
  const works = await workStates(deps, [last.id]);
  const work = works.get(last.id);
  if (work?.state === 'landed') {
    return afterLanding(deps, work, steps, facts);
  }
  const over = await wasTakenBack(deps, last);
  if (over) {
    return { again: steps };
  }
  if (last.state !== 'queued') {
    // Also those judged later: a person may take a night to say yes.
    await setWaiting(deps, steps, false);
  }
  if (work?.state !== 'ended') {
    return {};
  }
  const { commit } = fromJson(last.metadata, {});
  // Somebody cancelled it, or refused what it made.
  if (last.state === 'cancelled' || (last.state === 'succeeded' && commit)) {
    await tell(deps, steps, 'stopped');
    return {};
  }
  return { again: steps };
}

/** Two repairs of one branch at a time can change the same lines.
 * @param {Deps} deps - Transaction
 * @param {Row} row - Step of the repair that wants to start
 * @returns {Promise<boolean>} Whether another repair of its branch is at work */
export async function isBranchBusy(
  { store },
  { project_id: project, repair, branch }
) {
  const jobs = await store.all(
    `SELECT state, metadata FROM jobs WHERE project_id = ? AND state IN ${sqlList(QUEUE_STATES)}
     AND (metadata ->> 'ciBranch') = ? AND (metadata ->> 'ciRepair') <> ?`,
    [project, ...QUEUE_STATES, branch, repair]
  );
  return jobs.some(job => !gaveUp(job));
}
