import { z } from 'zod';

import { MAX_CONCURRENT_JOBS } from './constants.mjs';
import {
  cpuCores,
  memoryPoolSchema,
  memorySize,
} from './sections/capacity.mjs';

/** The store namespace of what the dashboard set for each node, by node id. */
export const KV_NODE_LIMITS = 'node-limits';

/** The least memory a job or the pool of jobs may be set to. */
const MIN_MEMORY = 512 * 2 ** 20;

/** No machine has more, so a larger figure is a slip. */
const MAX_MEMORY = 4096 * 2 ** 30;

const pool = memoryPoolSchema.unwrap().shape;

/**
 * @param {number} bytes - A memory size
 * @returns {string} It in GiB, with one decimal at most
 */
const inGib = bytes => `${Math.round((bytes / 2 ** 30) * 10) / 10} GiB`;

/**
 * What the dashboard may set on one node, over its own config.yaml and
 * settings. A value left out stays the node's own.
 */
export const nodeLimitsSchema = z.strictObject({
  jobs: z.number().int().min(0).max(MAX_CONCURRENT_JOBS).optional(),
  maxTotal: pool.maxTotal.unwrap().optional(),
  reserveForHost: pool.reserveForHost.unwrap().optional(),
  loadPerCpu: pool.loadPerCpu.unwrap().optional(),
  memoryMax: memorySize.optional(),
  cores: cpuCores.min(0.1).max(1024).optional(),
  tasksMax: z.number().int().min(64).max(4_194_304).optional(),
});

/** @typedef {z.output<typeof nodeLimitsSchema>} NodeLimits */

/** @typedef {{ memory?: number, cpus?: number }} Machine */

/**
 * @param {string} value - A size such as `8G`, or a share such as `75%`
 * @param {number | undefined} total - The machine's memory, when known
 * @returns {number | null} Bytes, or null for a share of unknown memory
 */
export const sizeBytes = (value, total) => {
  const amount = Number(value.slice(0, -1));

  if (value.endsWith('%')) {
    return total ? Math.floor((total * amount) / 100) : null;
  }

  return amount * (value.endsWith('G') ? 2 ** 30 : 2 ** 20);
};

/**
 * @param {string} name - What the dashboard calls the field
 * @param {string | undefined} value - Its size or share
 * @param {number | undefined} total - The machine's memory, when known
 * @returns {string | null} Why the machine cannot give jobs that much memory
 */
const sizeProblem = (name, value, total) => {
  const bytes = value === undefined ? null : sizeBytes(value, total);

  if (bytes === null) {
    return null;
  }

  if (bytes < MIN_MEMORY) {
    return `${name} must be at least ${inGib(MIN_MEMORY)}.`;
  }

  const most = Math.min(total ?? MAX_MEMORY, MAX_MEMORY);

  return bytes > most ? `${name} cannot be more than ${inGib(most)}.` : null;
};

/**
 * @param {string | undefined} value - What is kept aside for the host
 * @param {number | undefined} total - The machine's memory, when known
 * @returns {string | null} Why that leaves nothing for jobs
 */
const reserveProblem = (value, total) => {
  const bytes = value === undefined ? null : sizeBytes(value, total);
  const most = total ? total * 0.9 : MAX_MEMORY;

  return bytes !== null && bytes > most
    ? `Memory left for the host cannot be more than ${inGib(most)}.`
    : null;
};

/**
 * Checks what a schema cannot: the values against the machine that runs them.
 * The primary checks with what the node reported, the node with what it has.
 *
 * @param {NodeLimits} limits - The values
 * @param {Machine} machine - The node's memory and processors, when known
 * @returns {string | null} The first value it refuses, in words
 */
export const limitsProblem = (limits, { memory, cpus }) => {
  const problem =
    sizeProblem('Memory for all jobs', limits.maxTotal, memory) ??
    sizeProblem('Memory per job', limits.memoryMax, memory) ??
    reserveProblem(limits.reserveForHost, memory);

  if (problem) {
    return problem;
  }

  return cpus && (limits.cores ?? 0) > cpus
    ? `Cores per job cannot be more than ${cpus}.`
    : null;
};
