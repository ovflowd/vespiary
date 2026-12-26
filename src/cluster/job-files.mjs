import { isVespiaryError } from '#core/errors.mjs';
import { readFrom } from '#core/file-follow.mjs';
import { JOB_LOG_FILE } from '#core/paths.mjs';

import { getTunnelHub } from './tunnel/hub.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JobFileKind, JobFileSource, TunnelHub } from './types.d.ts' */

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
 * @param {TunnelHub} hub - Connected nodes
 * @param {string} nodeId - Satellite holding the file
 * @param {string} jobId - Job to read
 * @param {JobFileKind} kind - File to read
 * @returns {JobFileSource} Reader with fallback for older satellites
 */
const remoteSource = (hub, nodeId, jobId, kind) => {
  // A strict older node rejects follow/final. Probe once per reader,
  // before treating an invalid setup request as a missing setup log.
  let legacyStream = false;
  /**
   * @param {{tail?: number, offset?: number}} range - Original log request
   * @param {{follow?: boolean, final?: boolean}} flags - Streaming options
   * @returns {Promise<{text:string, size?:number, offset?:number}>} Log bytes
   */
  const read = async (range, flags) => {
    const params = { jobId, kind, ...range };
    if (!legacyStream && (flags.follow || flags.final)) {
      try {
        return await hub.call(nodeId, 'logs', { ...params, ...flags });
      } catch (error) {
        if (!isVespiaryError(error) || error.code !== 'E_INVALID') {
          throw error;
        }
        legacyStream = true;
      }
    }
    return hub.call(nodeId, 'logs', params);
  };

  return {
    remote: nodeId,

    /**
     * The file's last lines, from the satellite.
     *
     * @param {number} lines - How many
     * @param {boolean} [follow] - Preserve incomplete records
     * @param {number} [before] - Exclusive end offset
     * @returns {Promise<{ text: string, size?: number,next?:number,olderUnavailable?:boolean }>} The lines
     */
    tail: async (lines, follow, before) => {
      /** @returns {Promise<{ text: string; size?: number; offset?: number; }>} The latest lines without a byte cursor */
      const legacy = () =>
        setupFromOlderNode(kind, read({ tail: lines }, { follow }), {
          text: '',
        });
      if (before === undefined) {
        return legacy();
      }
      try {
        return await hub.call(nodeId, 'logs', {
          jobId,
          kind,
          tail: lines,
          before,
          ...(follow ? { follow } : {}),
        });
      } catch (error) {
        if (!isVespiaryError(error) || error.code !== 'E_INVALID') {
          throw error;
        }
        // A satellite may have downgraded since the initial read. Never prepend its tail twice.
        let page = { text: '' };
        if (before === Number.MAX_SAFE_INTEGER) {
          page = await legacy();
        }
        return { ...page, next: 0, olderUnavailable: true };
      }
    },

    /**
     * What was appended since an offset, from the satellite.
     *
     * @param {number} offset - Where the last read stopped
     * @param {boolean} [final] - Flush the last fragment
     * @returns {Promise<{ text: string, offset?: number }>} The new lines
     */
    from: (offset, final) =>
      setupFromOlderNode(kind, read({ offset }, { final }), {
        text: '',
        offset,
      }),
  };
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
    return remoteSource(hub, nodeId, jobId, kind);
  }

  const files = jobs.files(jobId);
  const path = files[JOB_LOG_FILE[kind]];

  return {
    remote: null,

    /**
     * The file's last lines, from this node.
     *
     * @param {number} lines - How many
     * @param {boolean} [follow] - Preserve incomplete records
     * @param {number} [before] - Exclusive end offset
     * @param {number} [maxBytes] - Read less than the usual cap
     * @returns {Promise<{ text: string, size?: number,next?:number,olderUnavailable?:boolean }>} The lines
     */
    tail: (lines, follow, before, maxBytes) =>
      jobs.readFile(jobId, kind, { tail: lines, follow, before, maxBytes }),

    /**
     * What was appended since an offset, from this node.
     *
     * @param {number} offset - Where the last read stopped
     * @param {boolean} [final] - Flush the last fragment
     * @returns {Promise<{ text: string, offset?: number }>} The new lines
     */
    from: (offset, final) => readFrom(path, offset, { final }),
  };
};
