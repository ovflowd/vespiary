import type { BuildOptions, ProviderAdapter } from '../types.d.ts';

export interface Trial {
  adapter: ProviderAdapter;
  opts: BuildOptions & { filesDir: string };
  live: boolean;
  mode?: 'headless' | 'tmux';
  deadline: number;
  home?: string;
}
export type Role = 'job' | 'orchestrator';
