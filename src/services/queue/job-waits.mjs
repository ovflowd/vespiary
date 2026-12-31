/**
 * What a job waits for: the answers somebody else must give before it may run,
 * one row of `job_waits` each. Only a yes, or an admin's release, closes one. A
 * person's own park, dependencies and backoff are not waits.
 *
 * Older members of a cluster read neither the table nor its kinds. They get the
 * mirror, `metadata.runnerHold`, and for more than one runner approval the
 * sentinel, a `followup_wait_for` that names no job, so they lease it nowhere.
 */

import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { DELETE_CHUNK } from '../constants.mjs';
import { jobSubject, lockJob, unparkedMetadata } from './rows.mjs';

/** @import { Row, Store } from '#store/types.d.ts' */
/** @import { Job, ReleaseOptions, ServiceDeps } from '../types.d.ts' */
/** @import { JobWait } from './types.d.ts' */

/** @type {Readonly<Record<string, { label: string, adminReleases: boolean }>>} */
export const WAIT_KINDS = Object.freeze({
  runner: { label: 'runner approval', adminReleases: true },
});

export const SENTINEL = '*waits';

/** The mirror's approval id while no open wait is a runner approval. */
const NO_APPROVAL = '-';

/**
 * A kind a newer member added is one that not even an admin releases.
 *
 * @param {string} kind - The kind of a wait
 * @returns {{ label: string, adminReleases: boolean }} What it is called, and
 * whether an admin may run the job without its answer
 */
const waitKind = kind =>
  WAIT_KINDS[kind] ?? { label: 'approval', adminReleases: false };

/**
 * @param {Row} row - A row of `job_waits`, with its approval
 * @returns {JobWait} The wait
 */
const toWait = row => ({
  kind: row.kind,
  id: row.ref,
  ...(row.approval_ref && { ref: row.approval_ref }),
  ...(row.approval_state && { state: row.approval_state }),
  since: Number(row.created_at),
});

/**
 * The open waits of a job. A hold an older member wrote has no row until the
 * next sweep, and counts all the same.
 *
 * @param {Record<string, any>} metadata - The job's metadata
 * @param {Row[]} rows - All its rows, the closed ones too
 * @returns {JobWait[]} The waits, oldest first
 */
export const waitsOf = (metadata, rows) => {
  const waits = rows.filter(row => row.done_at === null).map(toWait);
  const hold = metadata.runnerHold;

  if (
    !hold ||
    hold.released === true ||
    hold.approvalId === NO_APPROVAL ||
    rows.some(row => row.ref === hold.approvalId)
  ) {
    return waits;
  }

  const old = { kind: 'runner', id: String(hold.approvalId ?? ''), since: 0 };

  return [old, ...waits];
};

/**
 * @param {Store} store - The store
 * @param {string[]} jobIds - The jobs
 * @returns {Promise<Map<string, Row[]>>} All their rows by job id
 */
const waitRows = async (store, jobIds) => {
  /** @type {Map<string, Row[]>} */
  const byJob = new Map();

  for (let start = 0; start < jobIds.length; start += DELETE_CHUNK) {
    const chunk = jobIds.slice(start, start + DELETE_CHUNK);
    const rows = await store.all(
      `SELECT w.job_id, w.kind, w.ref, w.created_at, w.done_at, a.ref AS approval_ref, a.state AS approval_state
         FROM job_waits w LEFT JOIN approvals a ON a.id = w.ref
        WHERE w.job_id IN ${sqlList(chunk)} ORDER BY w.created_at, w.ref`,
      chunk
    );

    for (const row of rows) {
      const jobId = String(row.job_id);
      byJob.set(jobId, [...(byJob.get(jobId) ?? []), row]);
    }
  }

  return byJob;
};

/**
 * @param {Store} store - The store
 * @param {string[]} jobIds - The jobs
 * @returns {Promise<Map<string, JobWait[]>>} The open rows by job id
 */
export const openWaits = async (store, jobIds) => {
  const rows = await waitRows(store, jobIds);
  const waits = new Map();

  for (const [jobId, all] of rows) {
    const open = all.filter(row => row.done_at === null);

    if (open.length) {
      waits.set(jobId, open.map(toWait));
    }
  }

  return waits;
};

/**
 * Adds `waits` to each job that waits for somebody.
 *
 * @param {Store} store - The store
 * @param {Job[]} jobs - The jobs, changed in place
 * @returns {Promise<void>}
 */
export const withWaits = async (store, jobs) => {
  const rows = await waitRows(
    store,
    jobs.map(job => job.id)
  );

  for (const job of jobs) {
    const waits = waitsOf(job.metadata, rows.get(job.id) ?? []);

    if (waits.length) {
      job.waits = waits;
    }
  }
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} jobId - The job
 * @returns {Promise<Row[]>} Its open rows, oldest first
 */
const openRows = ({ store }, jobId) =>
  store.all(
    'SELECT kind, ref FROM job_waits WHERE job_id = ? AND done_at IS NULL ORDER BY created_at, ref',
    [jobId]
  );

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} jobId - The job
 * @param {Row[]} open - Its open rows
 * @returns {Promise<unknown>} Once the sentinel is set or gone
 */
const setSentinel = ({ store }, jobId, open) =>
  open.length > 1 || open.some(wait => wait.kind !== 'runner')
    ? store.run(
        'UPDATE jobs SET followup_wait_for = ? WHERE id = ? AND followup_wait_for IS NULL',
        [SENTINEL, jobId]
      )
    : store.run(
        'UPDATE jobs SET followup_wait_for = NULL WHERE id = ? AND followup_wait_for = ?',
        [jobId, SENTINEL]
      );

/**
 * Sets the sentinel again after something else wrote `followup_wait_for`.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} jobId - The job
 * @returns {Promise<void>}
 */
export const syncSentinel = async (deps, jobId) => {
  const open = await openRows(deps, jobId);
  await setSentinel(deps, jobId, open);
};

/**
 * @param {Record<string, any> | undefined} hold - The mirror as it is
 * @param {Row[]} open - The open rows
 * @param {string[]} requestIds - Runner requests behind a new wait
 * @returns {Record<string, unknown>} What older members read
 */
const mirrorOf = (hold, open, requestIds) => {
  if (!open.length) {
    return { ...hold, released: true };
  }

  const runner = open.find(wait => wait.kind === 'runner');

  return {
    approvalId: runner?.ref ?? NO_APPROVAL,
    requestIds: [...new Set([...(hold?.requestIds ?? []), ...requestIds])],
    released: false,
  };
};

/**
 * Writes what the open waits say into the job.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {Row} row - The locked job
 * @param {string[]} [requestIds] - Runner requests behind a new wait
 * @returns {Promise<Row[]>} The open rows
 */
const writeMirror = async (deps, row, requestIds = []) => {
  const open = await openRows(deps, row.id);
  const metadata = fromJson(row.metadata, {});

  metadata.runnerHold = mirrorOf(metadata.runnerHold, open, requestIds);
  await deps.store.run(
    'UPDATE jobs SET metadata = ?, updated_at = ? WHERE id = ?',
    [toJson(metadata), deps.clock.now(), row.id]
  );
  await setSentinel(deps, row.id, open);

  return open;
};

/**
 * Makes a parked job wait for one more answer. Why it is parked is for the
 * caller to say.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} jobId - The job, parked in the caller's transaction
 * @param {{ kind: string, ref: string, requestIds?: string[] }} wait - The
 * kind, the approval's id and the runner requests behind it
 * @returns {Promise<void>}
 */
export const addWait = async (deps, jobId, { kind, ref, requestIds }) => {
  if (!Object.hasOwn(WAIT_KINDS, kind)) {
    throw invalid(`a job cannot wait for a ${kind}`);
  }

  await deps.tx.run(async () => {
    const row = await lockJob(deps, jobId);

    if (row.state !== 'parked') {
      throw conflict(
        `job ${jobId} is ${row.state}: only a parked job can wait`
      );
    }

    await deps.store.run(
      'INSERT INTO job_waits (job_id, kind, ref, created_at) VALUES (?, ?, ?, ?)',
      [jobId, kind, ref, deps.clock.now()]
    );
    await writeMirror(deps, row, requestIds);
  });
};

/**
 * Closes one wait. The job's row is locked, so that of two answers at once the
 * second sees the first.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} jobId - The job
 * @param {{ kind: string, ref: string }} wait - The kind and approval id
 * @param {string} by - Who answered
 * @returns {Promise<Row[]>} The waits still open
 */
export const closeWait = (deps, jobId, { kind, ref }, by) =>
  deps.tx.run(async () => {
    const row = await lockJob(deps, jobId);

    await deps.store.run(
      'UPDATE job_waits SET done_at = ?, done_by = ? WHERE job_id = ? AND kind = ? AND ref = ? AND done_at IS NULL',
      [deps.clock.now(), by, jobId, kind, ref]
    );
    const open = await writeMirror(deps, row);
    await deps.tx.append('job.updated', jobSubject(row), {
      jobId,
      projectId: row.project_id,
    });

    return open;
  });

/**
 * @param {string} jobId - The job
 * @param {JobWait[]} waits - What refuses it
 * @returns {string} Why it cannot be queued again
 */
const refusal = (jobId, waits) => {
  if (waits.length === 1 && waits[0]?.kind === 'runner') {
    return `job ${jobId} waits for a human to approve a remote runner's work: decide its approval instead`;
  }

  const names = waits.map(
    wait => `${waitKind(wait.kind).label} ${wait.ref ?? wait.id}`
  );

  return `job ${jobId} waits for ${names.join(', ')}: decide ${waits.length > 1 ? 'them' : 'it'} instead`;
};

/**
 * Refuses to queue again a job that waits for somebody, unless the caller
 * releases it: an admin, and only kinds an admin may. The orchestrator that
 * queued it may be acting on a runner session's words, so it must not resume or
 * retry the job around the human, before or after a denial.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row} row - The job's row
 * @param {ReleaseOptions} options - Whether the caller may release it
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN` while a wait holds it
 */
export const assertReleasable = async (deps, row, options) => {
  const rows = await waitRows(deps.store, [row.id]);
  const waits = waitsOf(fromJson(row.metadata, {}), rows.get(row.id) ?? []);
  const holding = options.release
    ? waits.filter(wait => !waitKind(wait.kind).adminReleases)
    : waits;

  if (holding.length) {
    throw forbidden(refusal(row.id, holding));
  }
};

/**
 * Closes every wait of a job that is queued again.
 *
 * @param {ServiceDeps} deps - The store and clock, inside a transaction that
 * locked the job
 * @param {Row} row - The job's row
 * @param {ReleaseOptions} options - Whether the caller may release it
 * @param {string} [by] - Who queues it again
 * @returns {Promise<Record<string, unknown>>} The metadata to write
 * @throws {VespiaryError} `E_FORBIDDEN` while a wait holds it
 */
export const releaseHold = async (deps, row, options, by) => {
  await assertReleasable(deps, row, options);
  await deps.store.run(
    'UPDATE job_waits SET done_at = ?, done_by = ? WHERE job_id = ? AND done_at IS NULL',
    [deps.clock.now(), by ?? null, row.id]
  );
  await setSentinel(deps, row.id, []);
  const metadata = unparkedMetadata(row, by);
  const hold = /** @type {object | undefined} */ (metadata.runnerHold);

  return hold
    ? { ...metadata, runnerHold: { ...hold, released: true } }
    : metadata;
};

/**
 * Runs each step alone, so that one that fails stops no other.
 *
 * @param {Row[]} items - Each names its job as `job_id`
 * @param {(item: Row) => Promise<unknown>} step - What to do with one
 * @returns {Promise<{ id: string, error: unknown }[]>} The jobs it failed for
 */
export const eachAlone = async (items, step) => {
  /** @type {{ id: string, error: unknown }[]} */
  const failed = [];

  for (const item of items) {
    try {
      await step(item);
    } catch (error) {
      failed.push({ id: String(item.job_id), error });
    }
  }

  return failed;
};

/**
 * @param {Record<string, any>} metadata - A job's metadata
 * @returns {string | null} The approval of a hold that is still open
 */
const heldBy = metadata => {
  const hold = metadata.runnerHold;

  return hold?.released !== true &&
    typeof hold?.approvalId === 'string' &&
    hold.approvalId !== NO_APPROVAL
    ? hold.approvalId || null
    : null;
};

/**
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Row[]>} Parked jobs whose hold an older member wrote
 */
const unadopted = async ({ store }) => {
  const parked = await store.all(
    "SELECT id, metadata FROM jobs WHERE state = 'parked'"
  );
  const held = parked.flatMap(row => {
    const ref = heldBy(fromJson(row.metadata, {}));

    return ref ? [{ job_id: String(row.id), ref }] : [];
  });
  const rows = await waitRows(
    store,
    held.map(item => item.job_id)
  );

  return held.filter(
    item => !rows.get(item.job_id)?.some(row => row.ref === item.ref)
  );
};

/**
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {Row} item - The job and the approval its hold names
 * @returns {Promise<void>}
 */
const adopt = (deps, { job_id: jobId, ref }) =>
  deps.tx.run(async () => {
    const row = await lockJob(deps, jobId);
    // Another sweep may have adopted it since.
    const known = await deps.store.get(
      'SELECT 1 AS one FROM job_waits WHERE job_id = ? AND ref = ?',
      [jobId, ref]
    );

    if (
      known ||
      row.state !== 'parked' ||
      heldBy(fromJson(row.metadata, {})) !== ref
    ) {
      return;
    }

    await addWait(deps, jobId, { kind: 'runner', ref });
  });

/**
 * @param {Record<string, any>} metadata - A job's metadata
 * @param {Row} wait - One of its open rows
 * @returns {boolean} Whether an older member, which knows the mirror alone,
 * released that wait
 */
const releasedBefore = (metadata, wait) =>
  metadata.runnerHold?.released === true &&
  wait.kind === 'runner' &&
  wait.ref === metadata.runnerHold.approvalId;

/**
 * Jobs an older member released or queued without seeing all their waits.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Row[]>} One row for each such job
 */
const astray = async ({ store }) => {
  // A denied job keeps its wait open for good, so of the cancelled ones only
  // what an older member released is read.
  const rows = await store.all(
    `SELECT w.job_id, w.kind, w.ref, j.state, j.metadata
       FROM job_waits w JOIN jobs j ON j.id = w.job_id
      WHERE w.done_at IS NULL
        AND (j.state <> 'cancelled' OR CAST(
          j.metadata -> 'runnerHold' ->> 'released' AS TEXT) IN ('true', '1'))`
  );
  const found = rows.filter(
    row =>
      row.state === 'queued' || releasedBefore(fromJson(row.metadata, {}), row)
  );

  return [...new Map(found.map(row => [row.job_id, row])).values()];
};

/**
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} jobId - A queued job that still waits
 * @returns {Promise<void>}
 */
const parkAgain = async (deps, jobId) => {
  const row = await lockJob(deps, jobId);
  const metadata = {
    ...fromJson(row.metadata, {}),
    parkReason: 'approval',
  };

  await deps.store.run(
    "UPDATE jobs SET state = 'parked' WHERE id = ? AND state = 'queued'",
    [jobId]
  );
  await writeMirror(deps, { ...row, metadata: toJson(metadata) });
  await deps.tx.append('job.parked', jobSubject(row), {
    jobId,
    projectId: row.project_id,
    title: row.title,
    reason: 'approval',
  });
};

/**
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {Row} item - The job
 * @returns {Promise<void>}
 */
const repair = (deps, item) =>
  deps.tx.run(async () => {
    const jobId = item.job_id;
    const row = await lockJob(deps, jobId);
    const metadata = fromJson(row.metadata, {});
    let open = await openRows(deps, jobId);
    const released = open.find(wait => releasedBefore(metadata, wait));

    if (released) {
      open = await closeWait(
        deps,
        jobId,
        { kind: released.kind, ref: released.ref },
        'vespiary'
      );
    }

    if (row.state === 'queued' && open.length) {
      await parkAgain(deps, jobId);
    }
  });

/**
 * Brings the waits in line with what an older member did, each job in its own
 * transaction: it adopts a hold such a member wrote, closes the wait it
 * released, and parks again a job it queued while another is open.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {Promise<{ id: string, error: unknown }[]>} The jobs it failed for
 */
export const reconcileWaits = async deps => {
  const old = await unadopted(deps);
  const failed = await eachAlone(old, item => adopt(deps, item));
  const moved = await astray(deps);
  const stuck = await eachAlone(moved, item => repair(deps, item));

  return [...failed, ...stuck];
};
