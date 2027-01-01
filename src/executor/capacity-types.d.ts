/** How many jobs a node runs at once, and where the number comes from. */
export interface JobCapacity {
  /** The jobs it runs at once now; null when not known on this node. */
  limit: number | null;
  /**
   * `capabilities` without the `agents` capability (0), `dashboard` as set for
   * the node in the dashboard, `node` from its own `cluster.capacity`,
   * `settings` from `swarm.maxConcurrentJobs`.
   */
  source: 'capabilities' | 'dashboard' | 'node' | 'settings';
  /** `cluster.capacity` in the node's config, or null when unset. */
  node: number | null;
  /** `swarm.maxConcurrentJobs` of the settings it reads, or null when unknown here. */
  settings: number | null;
  /** What the dashboard set for the node, when it set a number. */
  dashboard?: number;
  /** Runner slots running on it, which take their share of its capacity. */
  runnerSlots: number;
}

/** A job's waits for a check slot, during which `timeoutAt` stands still. */
export interface CheckWait {
  /** Since when, while it waits. */
  checkWaitFrom?: number;
  /** For how long so far. */
  checkWaitedMs?: number;
}
