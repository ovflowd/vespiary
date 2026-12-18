import { isVespiaryError } from '#core/errors.mjs';
import { readFrom } from '#core/fs.mjs';
import { JOB_LOG_FILE } from '#core/paths.mjs';

import { getTunnelHub } from './tunnel-hub.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JobFileKind, JobFileSource } from './types.d.ts' */

/**
 * A satellite on a version before setup logs refuses the `setup` kind as bad
 * parameters. Its jobs keep their setup output in stderr, so it has no setup
 * log to show.
 *
 * @template {{ text: string }} T
 * @param {JobFileKind} kind - Which file
 * @param {Promise<T>} call - The satellite's answer
 * @param {T} none - What an empty file reads as
 * @returns {Promise<T>} The answer, or `none` from such a satellite
 */
const setupFromOlderNode = async (kind, call, none) => {
  try {
    const answer = await call;

    return answer;
  } catch (error) {
    if (
      kind === 'setup' &&
      isVespiaryError(error) &&
      error.code === 'E_INVALID'
    ) {
      return none;
    }
    throw error;
  }
};

/**
 * Where a job's output, stderr or setup log is read from: this node's files, or,
 * for a job a satellite ran, that satellite over its tunnel (the files stay
 * where the job ran).
 *
 * @param {Pick<ModuleContext, 'config' | 'services' | 'nodeId'>} ctx - The
 * module context
 * @param {string} jobId - The job
 * @param {JobFileKind} kind - Agent output, stderr or setup log
 * @returns {Promise<JobFileSource>} The reader
 */
export const jobFileSource = async (ctx, jobId, kind) => {
  const { jobs } = ctx.services;
  const job = await jobs.get(jobId);
  const hub = getTunnelHub(ctx);
  const nodeId = job.leaseNode;

  if (hub && nodeId && nodeId !== ctx.nodeId && hub.connected(nodeId)) {
    return {
      remote: nodeId,

      /**
       * The file's last lines, from the satellite.
       *
       * @param {number} lines - How many
       * @returns {Promise<{ text: string, size?: number }>} The lines
       */
      tail: lines =>
        setupFromOlderNode(
          kind,
          hub.call(nodeId, 'logs', { jobId, kind, tail: lines }),
          { text: '' }
        ),

      /**
       * What was appended since an offset, from the satellite.
       *
       * @param {number} offset - Where the last read stopped
       * @returns {Promise<{ text: string, offset?: number }>} The new lines
       */
      from: offset =>
        setupFromOlderNode(
          kind,
          hub.call(nodeId, 'logs', { jobId, kind, offset }),
          { text: '', offset }
        ),
    };
  }

  const files = jobs.files(jobId);
  const path = files[JOB_LOG_FILE[kind]];

  return {
    remote: null,

    /**
     * The file's last lines, from this node.
     *
     * @param {number} lines - How many
     * @returns {Promise<{ text: string, size?: number }>} The lines
     */
    tail: lines => jobs.readFile(jobId, kind, { tail: lines }),

    /**
     * What was appended since an offset, from this node.
     *
     * @param {number} offset - Where the last read stopped
     * @returns {Promise<{ text: string, offset?: number }>} The new lines
     */
    from: offset => readFrom(path, offset),
  };
};
