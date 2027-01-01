import { setTimeout as sleep } from 'node:timers/promises';

import { conflict, invalid } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';

import { MIN_RANK_GAP, QUEUE_MOVES, RANK_STEP } from '../constants.mjs';
import { prioritySchema } from '../input-schemas.mjs';
import {
  endRank,
  jobSubject,
  lockJob,
  queuedOrder,
  renumber,
  reload,
} from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, QueueDeps, QueueMove } from '../types.d.ts' */

/**
 * The rank that slots a job in at `target` among the other queued jobs,
 * between its neighbours of the same priority.
 *
 * @param {Row[]} others - The other queued jobs in scheduling order
 * @param {number} target - The index the job moves to
 * @param {number} priority - The priority it takes
 * @returns {{ rank: number, tight: boolean }} The rank, and whether its
 * neighbours are too close to fit one between them
 */
const rankAt = (others, target, priority) => {
  const before = others[target - 1];
  const after = others[target];
  const lo =
    before && Number(before.priority) === priority ? Number(before.rank) : null;
  const hi =
    after && Number(after.priority) === priority ? Number(after.rank) : null;

  if (lo === null && hi === null) {
    return { rank: RANK_STEP, tight: false };
  }

  if (lo === null) {
    return { rank: /** @type {number} */ (hi) - RANK_STEP, tight: false };
  }

  if (hi === null) {
    return { rank: lo + RANK_STEP, tight: false };
  }

  return { rank: (lo + hi) / 2, tight: hi - lo < MIN_RANK_GAP };
};

/**
 * Where a move takes a job: its new index among the other queued jobs.
 *
 * @param {number} index - Its index now
 * @param {number} othersCount - How many other jobs are queued
 * @param {QueueMove} to - The move
 * @returns {number} The new index
 */
const moveTarget = (index, othersCount, to) => {
  /** @type {Record<QueueMove, number>} */
  const targets = {
    up: index - 1,
    down: index + 1,
    top: 0,
    bottom: othersCount,
  };

  return Math.max(0, Math.min(othersCount, targets[to]));
};

/** How often a move looks again for a moment when nobody holds a queued job. */
const RENUMBER_TRIES = 100;
const RENUMBER_WAIT_MS = 50;

/**
 * Re-ranks a queued job inside the caller's transaction.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {Row} row - The job's row
 * @param {QueueMove} to - The move
 * @param {Actor} actor - Who moved it
 * @returns {Promise<number | undefined>} A priority without room between two of
 * its jobs, which has to be renumbered first
 */
const moveRow = async (deps, row, to, actor) => {
  const { id } = row;
  const order = await queuedOrder(deps);
  const index = order.findIndex(item => item.id === id);
  const others = order.filter(item => item.id !== id);
  const target = moveTarget(index, others.length, to);

  if (target === index) {
    return;
  }

  const neighbour = target < index ? others[target] : others[target - 1];
  const priority = Number(neighbour?.priority ?? row.priority);
  const { rank, tight } = rankAt(others, target, priority);

  if (tight) {
    return priority;
  }

  await deps.store.run(
    'UPDATE jobs SET priority = ?, rank = ?, updated_at = ? WHERE id = ?',
    [priority, rank, deps.clock.now(), id]
  );
  await deps.tx.append('job.moved', jobSubject(row), {
    jobId: id,
    projectId: row.project_id,
    to,
    priority,
    previousPriority: Number(row.priority),
    by: actor.by,
  });
};

/**
 * Makes room between the queued jobs of a priority.
 *
 * @param {QueueDeps} deps - The store and transactor
 * @param {number} priority - The priority
 * @returns {Promise<void>}
 */
const makeRoom = async (deps, priority) => {
  for (let tries = 0; tries < RENUMBER_TRIES; tries++) {
    const done = await deps.tx.run(() => renumber(deps, priority));

    if (done) {
      return;
    }

    // Not in step with another move that tries the same.
    await sleep(RENUMBER_WAIT_MS * (1 + Math.random()));
  }

  throw conflict('The queue is busy, so the job was not moved. Try again');
};

/**
 * Re-ranks a queued job one step or to an end of the queue. Jumping over a
 * job of another priority takes that job's priority, so the visible order
 * always changes the way the human asked. Locks only that job. Two moves at once
 * can end up with one rank, which the time they were queued then decides.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {QueueMove} to - Up, down, top or bottom
 * @param {Actor} actor - Who moved it
 * @returns {Promise<Job>} The job
 */
export const move = async (deps, id, to, actor) => {
  if (!QUEUE_MOVES.includes(to)) {
    throw invalid(`move must be one of ${QUEUE_MOVES.join(', ')}`);
  }

  /** @returns {Promise<{ tight?: number, job?: Job }>} The job once moved, or the priority to renumber first */
  const step = () =>
    deps.tx.run(async () => {
      const row = await lockJob(deps, id);

      if (row.state !== 'queued') {
        throw conflict(
          `only queued jobs can be moved (job ${id} is ${row.state})`
        );
      }

      const tight = await moveRow(deps, row, to, actor);

      if (tight !== undefined) {
        return { tight };
      }

      const job = await reload(deps, id);

      return { job };
    });
  let result = await step();

  while (result.tight !== undefined) {
    await makeRoom(deps, result.tight);
    result = await step();
  }

  return /** @type {Job} */ (result.job);
};

/**
 * Changes the priority of a queued or parked job, which goes to the end of
 * its new priority.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {number} priority - The new priority
 * @param {Actor & {revision?: number}} actor - Who changed it and expected job update stamp
 * @returns {Promise<Job>} The job
 */
export const setPriority = async (deps, id, priority, { by, revision }) => {
  const value = parseInput(prioritySchema, priority, 'priority');

  return deps.tx.run(async () => {
    const row = await lockJob(deps, id);

    if (revision !== undefined && revision !== Number(row.updated_at)) {
      throw conflict('Job changed elsewhere', {
        current: {
          value: { priority: String(row.priority) },
          revision: Number(row.updated_at),
        },
      });
    }

    if (row.state !== 'queued' && row.state !== 'parked') {
      throw conflict(
        `priority can only change while queued or parked (job ${id} is ${row.state})`
      );
    }

    if (Number(row.priority) === value) {
      return reload(deps, id);
    }

    const rank = await endRank(deps, value);

    await deps.store.run(
      'UPDATE jobs SET priority = ?, rank = ?, updated_at = ? WHERE id = ?',
      [value, rank, deps.clock.now(), id]
    );
    await deps.tx.append('job.moved', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      to: 'priority',
      priority: value,
      previousPriority: Number(row.priority),
      by,
    });

    return reload(deps, id);
  });
};
