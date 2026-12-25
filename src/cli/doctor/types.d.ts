import type { ClusterMode } from '../types.d.ts';

/** `GET /environment`: what the daemon runs with. */
export interface DaemonEnvironment {
  nodeId: string;
  user: string | null;
  platform: string;
  folders?: import('../types.d.ts').Check[];
  path: string | null;
  home: string;
  /** Null without an agent user, and until the daemon has looked. */
  foreignEntries?: string[] | null;
  configFile: string;
  masterKeyFile: string | null;
  executor: { agentUser: string | null; agentSocket: string };
  cluster: {
    mode: ClusterMode;
    capacity: number | null;
    labels: string[];
  };
}
