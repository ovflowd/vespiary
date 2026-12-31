/** What a job needs on this node, tried for `vespiary doctor`. */
export interface StartProbe {
  /** What does not work, each with what to do. */
  problems: string[];
  /** The agent CLIs looked for. */
  commands: string[];
  /** Whether jobs run as the agent user. */
  isolated: boolean;
}

/** What an executor keeps of jobs that could not start. */
export interface LaunchState {
  /** Jobs in a row that could not start on this node. */
  launchFailures: number;
  /** The jobs counted there for a fault that can be their own. */
  failedStarts: Set<string>;
  /** Why leasing stopped for them, until a probe passes. */
  launchTripped: string | null;
}
