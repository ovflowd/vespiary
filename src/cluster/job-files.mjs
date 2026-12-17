import { readFrom } from '#core/fs.mjs';

import { getTunnelHub } from './tunnel-hub.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JobFileKind, JobFileSource } from './types.d.ts' */

/**
 * Where a job's output or stderr log is read from: this node's files, or,
 * for a job a satellite ran, that satellite over its tunnel (the files stay
 * where the job ran).
 *
 * @param {Pick<ModuleContext, 'config' | 'services' | 'nodeId'>} ctx - The
 * module context
 * @param {string} jobId - The job
 * @param {JobFileKind} kind - Agent output or stderr log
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
      tail: lines => hub.call(nodeId, 'logs', { jobId, kind, tail: lines }),

      /**
       * What was appended since an offset, from the satellite.
       *
       * @param {number} offset - Where the last read stopped
       * @returns {Promise<{ text: string, offset?: number }>} The new lines
       */
      from: offset => hub.call(nodeId, 'logs', { jobId, kind, offset }),
    };
  }

  const files = jobs.files(jobId);
  const path = kind === 'output' ? files.output : files.stderr;
  const read = kind === 'output' ? jobs.readOutput : jobs.readLog;

  return {
    remote: null,

    /**
     * The file's last lines, from this node.
     *
     * @param {number} lines - How many
     * @returns {Promise<{ text: string, size?: number }>} The lines
     */
    tail: lines => read(jobId, { tail: lines }),

    /**
     * What was appended since an offset, from this node.
     *
     * @param {number} offset - Where the last read stopped
     * @returns {Promise<{ text: string, offset?: number }>} The new lines
     */
    from: offset => readFrom(path, offset),
  };
};
