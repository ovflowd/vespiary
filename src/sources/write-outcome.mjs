import { cutText } from '#core/text.mjs';

/** @import { SourceWrite, SourcesDeps } from './types.d.ts' */

const ALERT_PATHS = 5;

/**
 * Audits how a write ended, with ids and counts, never content.
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ write: SourceWrite, project: string }} outcome - The write in its
 * final state and its project's name
 * @returns {Promise<void>}
 */
const auditOutcome = async (deps, { write, project }) => {
  await deps.services.audit.record({
    actor: 'vespiary',
    via: 'daemon',
    action: `source.write.${write.state}`,
    target: write.id,
    data: {
      project,
      remote: write.remoteId,
      job: write.jobId,
      files: write.changes.length,
      conflicts: write.conflicts.length,
    },
  });
};

/**
 * Raises an alert when a write ended in a conflict or failed, so whoever
 * approved it learns the remote was left as it was (or, for a failure, may
 * hold part of it).
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ write: SourceWrite, project: string }} outcome - The write in its
 * final state and its project's name
 * @returns {Promise<void>}
 */
const alertOutcome = async (deps, { write, project }) => {
  if (write.state !== 'conflict' && write.state !== 'failed') {
    return;
  }

  const shown = write.conflicts.slice(0, ALERT_PATHS).join(', ');
  const more =
    write.conflicts.length > ALERT_PATHS
      ? ` and ${write.conflicts.length - ALERT_PATHS} more`
      : '';
  const text =
    write.state === 'conflict'
      ? `The write back of job ${write.jobId} to project ${project} was not made: ${shown}${more} changed on the remote since the snapshot, so ${write.error?.split('; ').at(-1) ?? 'nothing was written'}. Rerun the job on a fresh snapshot.`
      : `The write back of job ${write.jobId} to project ${project} failed: ${write.error ?? 'unknown error'}`;

  await deps.services.eventsLog.append('alert', {
    subject: { kind: 'source-write', id: write.id },
    data: {
      level: write.state === 'conflict' ? 'warning' : 'error',
      kind: `source.write_${write.state}`,
      writeId: write.id,
      jobId: write.jobId,
      projectId: write.projectId,
      text,
    },
  });
};

/**
 * Records how a write ended: audited, and an alert unless it was applied.
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ write: SourceWrite, project: string }} outcome - The write in its
 * final state and its project's name
 * @returns {Promise<void>}
 */
export const recordOutcome = async (deps, outcome) => {
  await auditOutcome(deps, outcome);
  await alertOutcome(deps, outcome);
};

/**
 * How a write that stopped short says what it wrote: nothing, unless an
 * earlier attempt, cut off by a crash, may have written part of it.
 *
 * @param {boolean} retried - Whether an earlier attempt was cut off
 * @returns {string} The words
 */
const nothingWritten = retried =>
  retried
    ? 'nothing was written this time, but an earlier attempt that stopped partway may have written some files'
    : 'nothing was written';

/**
 * Fails a write whose remote or project folder changed after its approval
 * was filed, writing nothing, and audits it.
 *
 * @param {SourcesDeps} deps - The services
 * @param {SourceWrite} write - The write, now `applying`
 * @param {{ project: string, retried: boolean }} context - Its project's
 * name, and whether an earlier attempt was cut off
 * @returns {Promise<SourceWrite>} The failed write
 */
export const refuseMoved = async (deps, write, { project, retried }) => {
  const outcome = await deps.services.sourceWrites.transition(write.id, {
    from: ['applying'],
    to: 'failed',
    error: `the remote or the project folder changed since the approval; ${nothingWritten(retried)}`,
  });
  await recordOutcome(deps, { write: outcome, project });

  return outcome;
};

/**
 * Fails a write whose project or remote is gone, writing nothing.
 *
 * @param {SourcesDeps} deps - The services
 * @param {SourceWrite} write - The write, now `applying`
 * @param {{ error: unknown, retried: boolean }} context - Why the lookup
 * failed, and whether an earlier attempt was cut off
 * @returns {Promise<SourceWrite>} The failed write
 */
export const refuseMissing = async (deps, write, { error, retried }) => {
  const outcome = await deps.services.sourceWrites.transition(write.id, {
    from: ['applying'],
    to: 'failed',
    error: `${cutText(/** @type {Error} */ (error).message, 800)}; ${nothingWritten(retried)}`,
  });
  await recordOutcome(deps, { write: outcome, project: write.projectId });

  return outcome;
};

/**
 * The state change an applied or conflicting write makes.
 *
 * @param {import('./types.d.ts').ApplyResult} result - How applying went
 * @param {boolean} retried - Whether an earlier attempt was cut off
 * @returns {{ from: ['applying'], to: 'applied' | 'conflict', conflicts?: string[], error?: string }}
 * The transition
 */
export const resultChange = (result, retried) =>
  result.state === 'conflict'
    ? {
        from: ['applying'],
        to: 'conflict',
        conflicts: result.conflicts,
        error: `files changed on the remote since the snapshot; ${nothingWritten(retried)}`,
      }
    : { from: ['applying'], to: 'applied' };
