import type {
  CodexManifest,
  KindArgsInput,
  RunnerPool,
  RunnerSlot,
  SlotStatus,
  UnitState,
} from '../types.d.ts';
import type { LoginOutcome } from './login-state.mjs';
import type { codexLayout } from './manifest.mjs';
export type CodexLayout = ReturnType<typeof codexLayout>;
export type CodexConfigInput = {
  pool: RunnerPool;
  n: number;
  /** Endpoint written to the config, null when MCP is unavailable. */
  mcpUrl: string | null;
};

export type TokenTarget = {
  pool: RunnerPool;
  slot: RunnerSlot;
  layout: CodexLayout;
  wanted: boolean;
};

export type InstanceObservation = {
  shouldRun: boolean;
  enabled: boolean;
  /** An admin drained the instance or the pool no longer uses it. */
  held: boolean;
  started: boolean;
  connected: boolean | null;
  launch: string;
  /** Whether the server is still in its startup grace period. */
  young: boolean;
  /** Whether the last sign-in through Vespiary succeeded. */
  signedIn: boolean;
  /** Whether the current server log reports a login failure. */
  authError: boolean;
};

export type ActiveObservation = Pick<
  InstanceObservation,
  'connected' | 'launch' | 'young' | 'signedIn' | 'authError'
>;

export type UnitPlan = {
  unit: UnitState;
  shouldRun: boolean;
  restart: boolean;
};

export type InstanceFiles = CodexConfigInput & {
  layout: CodexLayout;
  options: KindArgsInput['options'];
};

export type InstanceAvailability = { enabled: boolean; ready: boolean };

export type HealthInput = {
  pool: RunnerPool;
  n: number;
  unit: UnitState;
  login: LoginOutcome;
  seen: Omit<InstanceObservation, 'connected' | 'signedIn' | 'authError'>;
};

export type InstanceInput = {
  pool: RunnerPool;
  slot: RunnerSlot;
  layout: CodexLayout;
  options: KindArgsInput['options'];
  units: Map<string, UnitState>;
  enabled: boolean;
  /** Whether ownership has passed from the previous pool. */
  ready: boolean;
  restart: boolean;
  /** Reconciler clock in milliseconds. */
  now: number;
};

export type PoolObservation = { states: string[]; enabled: boolean };

export type PoolSummary = {
  slots: { n: number; status: SlotStatus }[];
  enabled: boolean;
  restart: boolean;
  installed: number;
  /** Reconciler clock in milliseconds. */
  now: number;
};

export type PoolInput = {
  pool: RunnerPool;
  manifest: CodexManifest | null;
  enabled: boolean;
  /** Whether ownership has passed from the previous pool. */
  ready: Set<number>;
};
