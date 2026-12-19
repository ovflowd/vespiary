import { probeCredential } from '#providers/probe.mjs';

/** @import { ExecutorRuntime } from './types.d.ts' */

/**
 * A node's login belongs to that node. Probe only after a lease poll finds waiting work.
 * @param {ExecutorRuntime} runtime - Node environment
 * @param {Map<string,{id:string,pin:string|null}>} due - Credentials needed by waiting jobs
 */
export const probeWaiting = async (runtime, due) => {
  for (const { id, pin } of due.values()) {
    await probeCredential(runtime, id, pin);
  }
};
