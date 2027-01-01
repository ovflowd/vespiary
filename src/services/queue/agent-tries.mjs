/** How often Vespiary's own agent may run the same failed work again. The count
 * sits on the first job of the work, so copies of a job add to it. */

import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { WORK_TRIES } from '../constants.mjs';
import { workRoot } from '../decisions.mjs';
import { toJob } from '../job-model.mjs';
import { branchOwner } from './continuation.mjs';
import { assertReleasable } from './job-waits.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, QueueDeps } from '../types.d.ts' */

/** @param {Job} job - Job somebody wants to run again
 * @returns {boolean} Whether it ran and did not get the work done */
const isFailed = ({ state, attempts, startedAt, metadata, autopilot }) =>
  state === 'failed' ||
  (state === 'cancelled' && (attempts > 0 || startedAt !== null)) ||
  (state === 'parked' &&
    ['attempts', 'target'].includes(String(metadata.parkReason))) ||
  ['blocked', 'stuck', 'fix failed'].includes(autopilot?.status ?? '');

/** @param {QueueDeps} deps - Transaction
 * @param {string} id - First job of the work
 * @returns {Promise<Row|undefined>} It, locked, unless it was deleted */
const lockRoot = ({ store }, id) =>
  store.get(`SELECT * FROM jobs WHERE id=?${forUpdate(store)}`, [id]);

/** @param {Row|undefined} root - First job of the work
 * @returns {{used:number,told?:boolean}} Tries counted on it */
const triesOn = root => fromJson(root?.metadata, {}).agentTries ?? { used: 0 };

/** @param {QueueDeps} deps - Transaction
 * @param {Row} root - First job of the work
 * @param {{used:number,told?:boolean}} tries - What to keep */
async function keep({ store }, root, tries) {
  const metadata = { ...fromJson(root.metadata, {}), agentTries: tries };
  await store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    toJson(metadata),
    root.id,
  ]);
}

/** Tell the owner once that nothing runs this work again by itself.
 * @param {QueueDeps} deps - Transaction
 * @param {Row} root - First job of the work
 * @param {Row} last - Job that was to run again */
async function tell(deps, root, last) {
  const tries = triesOn(root);
  if (tries.told) {
    return;
  }
  await keep(deps, root, { ...tries, told: true });
  const jobs = await deps.store.all(
    `SELECT id FROM jobs WHERE (id=? OR review_series_id=?) AND state IN ('failed','cancelled','parked')
     ORDER BY created_at, id LIMIT 10`,
    [root.id, root.id]
  );
  const ids = [...new Set([...jobs.map(job => job.id), last.id])];
  const error = last.error ? ` Last error: ${scrubText(last.error, 300)}` : '';
  await deps.tx.append(
    'alert',
    { kind: 'job', id: root.id },
    {
      kind: 'job.tries',
      level: 'warn',
      jobId: root.id,
      projectId: root.project_id,
      subjectTitle: root.title,
      alertTitle: 'Vespiary stopped running failed work again',
      text: `It ran again ${WORK_TRIES} times after failing and still fails. Jobs: ${ids.join(', ')}.${error} Open the job to run it yourself, or leave it.`,
    }
  );
}

/** A new job that changes things does work again when it names that work's job
 * as parent, or its branch. A review and a read only look at it.
 * @param {QueueDeps} deps - Services
 * @param {Record<string,unknown>} input - New job, not validated yet
 * @returns {Promise<string|undefined>} The job it redoes */
export async function redone(deps, input) {
  const { project, parentId, parent, followUpOf, kind, mode } = input;
  if (kind === 'review' || mode === 'ro') {
    return;
  }
  const named = parentId ?? parent;
  if (named) {
    return typeof named === 'string' ? named : undefined;
  }
  // A follow-up's base says where it goes, not what it continues.
  const names = [input.branch, followUpOf ? undefined : input.baseRef].filter(
    name => typeof name === 'string' && name !== ''
  );
  if (!names.length || typeof project !== 'string') {
    return;
  }
  const { id } = await deps.projects.get(project);
  for (const name of names) {
    const owner = await branchOwner(deps, id, String(name));
    if (owner) {
      return String(owner.id);
    }
  }
}

/** @param {Row} row - Job
 * @returns {boolean} Whether the orchestrator itself held a queued job */
export function agentHeld(row) {
  const meta = fromJson(row.metadata, {});
  return meta.parkReason === 'held' && meta.agentHold === true;
}

/** Cancelling a parked job must not make it eligible for a fresh attempt.
 * @param {Row} row - Current state
 * @returns {boolean} Whether only an offered retry or a person may release it */
function protectedPark(row) {
  const meta = fromJson(row.metadata, {});
  return (
    (row.state === 'parked' ||
      (row.state === 'cancelled' &&
        (meta.parkReason || meta.retryingParked))) &&
    !agentHeld(row)
  );
}

/** Take a try before anything is queued, so two calls cannot share the last.
 * @param {QueueDeps} deps - Services
 * @param {string} id - Job to run again
 * @param {boolean} [offered] - Checked parked retry in the current transaction
 * @returns {Promise<string|undefined>} First job of the work, if a try was taken
 * @throws {VespiaryError} `E_CONFLICT` once the tries are used up */
export async function takeTry(deps, id, offered = false) {
  const row = await deps.store.get('SELECT * FROM jobs WHERE id=?', [id]);
  if (row && !offered && protectedPark(row)) {
    await assertReleasable(deps, row, {});
    throw conflict(
      'Only offered parked jobs can run again. Use queue_resume for those jobs.'
    );
  }
  if (!row || !isFailed(toJob(row))) {
    return;
  }
  const root = await workRoot(deps, id);
  const taken = await deps.tx.run(async () => {
    const first = await lockRoot(deps, root);
    if (!first) {
      return;
    }
    const tries = triesOn(first);
    if (tries.used >= WORK_TRIES) {
      await tell(deps, first, row);
      return false;
    }
    await keep(deps, first, { ...tries, used: tries.used + 1 });
    return true;
  });
  if (taken === false) {
    throw conflict(
      `This work already ran again ${WORK_TRIES} times after it failed, so a person decides now. The owner was told. Do not try it again.`
    );
  }
  return taken ? root : undefined;
}

/** @param {QueueDeps} deps - Services
 * @param {string} root - First job of the work
 * @returns {Promise<void>} Settles once the try is free again */
const giveBack = (deps, root) =>
  deps.tx.run(async () => {
    const first = await lockRoot(deps, root);
    if (first) {
      const tries = triesOn(first);
      await keep(deps, first, { ...tries, used: tries.used - 1 });
    }
  });

/** Run a job again, or queue one that redoes it, and count it if the job had
 * failed. When `run` throws, no try is spent.
 * @template T
 * @param {QueueDeps} deps - Services
 * @param {string} id - Job to run again
 * @param {() => Promise<T>} run - What queues it
 * @returns {Promise<T>} What `run` returned
 * @throws {VespiaryError} `E_CONFLICT` once the tries are used up */
export async function limitTries(deps, id, run) {
  const root = await takeTry(deps, id);
  try {
    return await run();
  } catch (error) {
    if (root) {
      await giveBack(deps, root);
    }
    throw error;
  }
}
