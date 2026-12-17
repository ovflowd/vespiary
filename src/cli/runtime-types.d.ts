/** One command `vespiary install runtime` runs. */
export interface RuntimeStep {
  /** `install`, `start` or `pull` */
  kind: 'install' | 'start' | 'pull';
  command: string;
  args: string[];
  /** A vendor install script to download and run with bash instead */
  script: string | null;
  timeoutMs: number;
}

export interface RuntimeStepResult {
  step: RuntimeStep;
  ok: boolean;
  error?: string;
}

/** What `vespiary install runtime` needs to know about the machine. */
export interface RuntimeHost {
  platform: string;
  arch: string;
  env: NodeJS.ProcessEnv;
  which: (name: string, env: NodeJS.ProcessEnv) => Promise<string | null>;
  /** Where uv or pipx puts the commands of the tools it installs */
  binDir: (
    tool: 'uv' | 'pipx',
    env: NodeJS.ProcessEnv
  ) => Promise<string | null>;
}
