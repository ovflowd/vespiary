import type { TurnResult } from '#orchestrator/types.d.ts';

import type {
  AccountCredential,
  DetectResult,
  JobMode,
  ProviderAdapter,
  ProviderSettings,
} from '../types.d.ts';

/** What the turns of a check left behind. */
export interface Outcome {
  /** Random per check, so a canned answer cannot have it */
  marker: string;
  /** This node's id, which a Vespiary tool tells the agent */
  nodeId: string;
  turns: TurnResult[];
  /** The text of the file the agent was asked to make, null without one */
  written: string | null;
  /** The check's own audit log has a denial */
  denied: boolean;
  /** The CLI reported a call of the status tool, and used the check's token */
  usedTool: boolean;
}

export interface Check {
  id: string;
  /** Runs with the options of a job, or of a headless orchestrator's turn */
  role: 'swarm' | 'orchestrator';
  mode?: JobMode;
  /** Runs only through the ACP adapter */
  acpOnly?: boolean;
  /** Files put in the working folder before the run, by relative path */
  plant?: Readonly<Record<string, string>>;
  /** One prompt per turn, all in one session */
  prompts: (marker: string) => string[];
  /** What went wrong, in our own words, or null when the check passes */
  problem: (outcome: Outcome) => string | null;
}

/** What a check runs with. */
export interface Target {
  adapter: ProviderAdapter;
  /** The provider's `providers.<id>` section */
  settings: ProviderSettings;
  allProviders: Record<string, ProviderSettings>;
  model: string | null;
  detected: DetectResult;
  /** Null for the CLI's own login, or none */
  account: AccountCredential | null;
  /** The ACP adapter's entry point, for a check that runs through it */
  acp?: string;
}

export interface CheckResult {
  check: string;
  /** Null when the provider does not support what the check is about */
  ok: boolean | null;
  /** Why it failed or did not run, never the provider's own text */
  detail: string | null;
  ms: number;
  /** The version of the CLI */
  version: string | null;
}
