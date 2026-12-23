import type { JobLimits } from '#executor/types.d.ts';

export interface AgentUnitOptions {
  poolMax?: string;
  poolJobMax?: string;
  limits?: JobLimits;
  home: string;
  user: string;
  group: string;
  userHome: string;
  nodePath?: string;
  /** Of the daemon's API, where jobs may not listen, or 0 for a random one. */
  port: number;
  entry?: string;
  path?: string;
}
