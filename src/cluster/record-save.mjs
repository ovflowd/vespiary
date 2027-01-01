import { assertLeasedBy } from './binding.mjs';
import { RECORD_MAX_AGE_MS } from './constants.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RecordMessage } from './record-types.d.ts' */

/** The last batch saved, per node and start of its daemon. */
const NAMESPACE = 'record-batches';
/** A batch of the daemon before can still be on its way after a restart. */
const STARTS_KEPT = 4;
/** The job ended, is gone or is another node's: its record is left out. */
const NOT_HELD = new Set(['E_CONFLICT', 'E_NOT_FOUND']);

/**
 * Notes a batch as saved, inside the transaction that saves it.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - Who sent it
 * @param {RecordMessage} batch - Its start and number
 * @returns {Promise<boolean>} Whether it was not saved before
 */
const takeNumber = async ({ kv }, nodeId, { start, seq }) => {
  // Two copies of one batch wait for each other: at this insert the first
  // time, at the row lock afterwards.
  await kv.compareAndSet(NAMESPACE, nodeId, undefined, {});
  const seen = await kv.get(NAMESPACE, nodeId, { lock: true });
  const { [start]: last = 0, ...others } = seen;

  if (seq <= last) {
    return false;
  }

  const kept = Object.entries(others).slice(1 - STARTS_KEPT);
  await kv.set(NAMESPACE, nodeId, Object.fromEntries([...kept, [start, seq]]));

  return true;
};

/**
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {(jobId: string) => Promise<{ startedAt: number | null } | null>}
 * The job if this node holds it, read once per batch
 */
const heldJobs = (services, nodeId) => {
  /** @type {Map<string, { startedAt: number | null } | null>} */
  const known = new Map();
  /** @param {string} jobId - The job
   * @returns {Promise<{ startedAt: number | null } | null>} It, if held */
  const read = async jobId => {
    try {
      const job = await assertLeasedBy(services, { jobId, nodeId });

      return job;
    } catch (error) {
      if (!NOT_HELD.has(/** @type {{ code: string }} */ (error).code)) {
        throw error;
      }

      return null;
    }
  };

  return async jobId => {
    if (!known.has(jobId)) {
      const job = await read(jobId);
      known.set(jobId, job);
    }

    return known.get(jobId) ?? null;
  };
};

/**
 * Saves a node's usage and samples together with the batch's number. A record
 * of a job the node does not hold is skipped, not refused. Each keeps the time
 * it was taken, as an age by the node's clock, so that a wrong clock there
 * does not move it.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx - Who saves
 * @param {string} nodeId - Who sent the batch
 * @param {RecordMessage} batch - The records
 * @returns {Promise<{ saved: number }>} How many records were saved
 */
export const saveRecords = ({ services, clock }, nodeId, batch) =>
  services.kv.transaction(async () => {
    const fresh = await takeNumber(services, nodeId, batch);

    if (!fresh) {
      return { saved: 0 };
    }

    const now = clock.now();
    const held = heldJobs(services, nodeId);
    /** @param {unknown} at - When the node took the record
     * @returns {number} How long ago that was, by the node's clock */
    const ageOf = at => Math.max(0, batch.sentAt - Number(at ?? batch.sentAt));
    /** @param {unknown} at - When the node took the record
     * @returns {number} The same moment by this clock */
    const timeOf = at => now - Math.min(RECORD_MAX_AGE_MS, ageOf(at));
    const readings = [];

    // Samples first: they lock no job, and usage holds its job until the end.
    for (const sample of batch.samples) {
      // Dated at the limit, those of a long outage would pile up in one place.
      if (ageOf(sample.at) > RECORD_MAX_AGE_MS) {
        continue;
      }

      const id = String(sample.subjectId);
      let at = timeOf(sample.at);

      if (sample.subjectKind === 'job') {
        const job = await held(id);

        if (!job) {
          continue;
        }
        at = Math.max(at, job.startedAt ?? 0);
      } else if (id !== nodeId) {
        continue;
      }

      readings.push(/** @type {any} */ ({ ...sample, nodeId, at }));
    }

    // In one statement: every other write waits for this transaction.
    await services.samples.recordAll(readings);
    let saved = readings.length;

    const reported = [];

    for (const report of batch.usage) {
      const job = await held(String(report.jobId));

      if (job) {
        reported.push(String(report.jobId));
      }
    }

    // All at once: holding one while waiting for the next can deadlock with a
    // transaction that takes two jobs the other way round.
    await services.usage.holdJobs(reported);

    for (const report of batch.usage) {
      const job = await held(String(report.jobId));

      if (!job) {
        continue;
      }

      const at = Math.max(timeOf(report.at), job.startedAt ?? 0);

      try {
        await services.usage.recordFromSatellite(
          /** @type {any} */ ({ ...report, at }),
          nodeId
        );
        saved++;
      } catch (error) {
        // The lease's token no longer matches. It is refused before a write.
        if (!NOT_HELD.has(/** @type {{ code: string }} */ (error).code)) {
          throw error;
        }
      }
    }

    return { saved };
  });
