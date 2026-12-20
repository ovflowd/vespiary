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
  entry?: string;
  path?: string;
}
