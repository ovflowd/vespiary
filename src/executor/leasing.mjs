import { launch } from './launch.mjs';
import { tryReady } from './readiness.mjs';
import { track } from './runtime.mjs';

/** @import { ExecJob, ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * How many jobs this node runs at once.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<number>} `cluster.capacity` from config.yaml, else
 * `swarm.maxConcurrentJobs`
 */
export const capacity = async runtime => {
  const swarm = await runtime.ctx.services.settings.get('swarm');

  return runtime.ctx.config.cluster.capacity ?? swarm.maxConcurrentJobs;
};

/**
 * Starts a leased job, or defers it while its previous attempt on this node is
 * still stopping.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The leased job
 */
const startLeased = (runtime, job) => {
  if (!runtime.tracked.has(job.id)) {
    void track(runtime, launch(runtime, job));

    return;
  }

  runtime.log.info(
    { jobId: job.id },
    'job leased again while its previous attempt is stopping: starting it after'
  );
  runtime.deferred.set(job.id, job);
};

/**
 * Leases jobs until this node is full or the queue has nothing it may run. One
 * pass at a time.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const fill = async runtime => {
  const { flags, tracked, deferred } = runtime;
  if (flags.filling || !flags.running || !flags.ready) {
    return;
  }

  flags.filling = true;

  try {
    const limit = await capacity(runtime);
    while (flags.running && tracked.size + deferred.size < limit) {
      const job = await runtime.queue.lease({
        nodeId: runtime.ctx.nodeId,
        capacity: limit,
        labels: runtime.ctx.config.cluster.labels,
      });
      if (!job) {
        break;
      }

      startLeased(runtime, job);
    }
  } catch (error) {
    runtime.log.warn({ err: error }, 'leasing failed');
  } finally {
    flags.filling = false;
  }
};

/**
 * The job is done on this node: its slot frees up, and a newer lease of the
 * same job that waited for it starts.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 */
export const release = (runtime, item) => {
  const { tracked, deferred, flags } = runtime;
  clearTimeout(item.killTimer ?? undefined);

  if (tracked.get(item.id) === item) {
    tracked.delete(item.id);
  }

  if (!flags.running) {
    return;
  }

  const next = deferred.get(item.id);
  if (next && !tracked.has(item.id)) {
    deferred.delete(item.id);
    void track(runtime, launch(runtime, next));
  }

  void fill(runtime);
};

/**
 * One scheduling pass: lease work when ready, else try to get ready.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const tick = async runtime => {
  if (runtime.flags.ready) {
    await fill(runtime);
  } else {
    await tryReady(runtime);
  }
};
