/** Every reason the scheduler gives. The reading in node stats, which every
 * reader sees, keeps no other text. */
export const POOL_REASON = Object.freeze(
  /** @type {const} */ ({
    disk: 'Disk almost full',
    memoryPressure: 'Memory pressure',
    memoryLimit: 'Job held by its memory limit',
    cpu: 'CPU load',
    jobLimit: 'Concurrent job limit',
    starting: 'Job starting',
    resuming: 'Job resuming',
    paused: 'Paused for memory',
    insufficient: 'Insufficient memory',
    insufficientCpu: 'Insufficient CPU',
  })
);

/** @typedef {typeof POOL_REASON[keyof typeof POOL_REASON]} PoolReason */
