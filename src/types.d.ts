import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';

import type { ApiServer, RouteContext } from '#api/types.d.ts';
import type { BootstrapConfig } from '#config/types.d.ts';
import type { EventBus } from '#core/events.mjs';
import type { Clock, Paths, Secrets } from '#core/types.d.ts';
import type { QueueOptions, Services } from '#services/types.d.ts';

import type { DEFAULT_INTERVALS } from './constants.mjs';

export interface ModuleContext {
  config: BootstrapConfig;
  /** The environment the daemon started with; `process.env` when unset. */
  env?: NodeJS.ProcessEnv;
  services: Services;
  events: EventBus;
  log: Logger;
  paths: Paths;
  nodeId: string;
  isLeader(): boolean;
  /** The fencing epoch of this node's leadership, 0 when not leader. */
  leaderEpoch(): number;
  /**
   * Re-reads the lease row; false (and a step-down that stops leader-only
   * modules) when this node no longer leads.
   */
  verifyLeader(): Promise<boolean>;
  /**
   * The API's TCP URL as local processes reach it (wildcard binds become
   * loopback), null until the server listens.
   */
  url(): string | null;
  secrets: Secrets;
  clock: Clock;
  /**
   * Reads the required checks of a project's host, GitHub's when unset. Tests
   * set it, as their remotes are folders.
   */
  requiredChecks?: typeof import('./git/required-reader.mjs').requiredCheckReader;
  /** Reads why a check is red, for tests. GitHub otherwise. */
  ciHost?: typeof import('./git/ci/github.mjs').github;
  /**
   * Stops the daemon and ends its process, for the service manager or the
   * container to start it again.
   */
  restart?: () => Promise<void>;
}

export interface Module {
  name: string;
  /** Started only while this node is the cluster leader; stopped on loss. */
  leaderOnly?: boolean;
  start?(ctx: ModuleContext): Promise<void>;
  /**
   * Must be idempotent and finish within 10 s (8 s for leader-only modules,
   * whose stop must end before a peer may take the leader lease over).
   */
  stop?(): Promise<void>;
  /** Mounted under /api/v1. */
  routes?(app: FastifyInstance, ctx: RouteContext): Promise<void>;
  /** Mounted at / (dashboard, /mcp, /metrics). */
  rootRoutes?(app: FastifyInstance, ctx: ModuleContext): Promise<void>;
}

export interface DaemonOptions {
  env?: NodeJS.ProcessEnv;
  configFile?: string;
  home?: string;
  /** Skips loading (tests, `vespiary init`). */
  config?: BootstrapConfig;
  log?: Logger;
  /** Default: every module. */
  modules?: Module[];
  /** Installs SIGTERM/SIGINT handlers (default true). */
  handleSignals?: boolean;
  /**
   * Ends the process at once, for a second signal while the first one's
   * shutdown may hang. `bin/vespiary.mjs` passes `process.exit`.
   */
  exit?: (code: number) => void;
  intervals?: Partial<typeof DEFAULT_INTERVALS>;
  queue?: QueueOptions;
}

export interface Daemon {
  ctx: ModuleContext;
  config: BootstrapConfig;
  server: ApiServer;
  url: string;
  socket: string;
  stop(reason?: string): Promise<void>;
}

export interface RegistryOptions {
  /** Every module, in start order. */
  modules: Module[];
  ctx: ModuleContext;
  /** How long a module's stop may take (default 10 s). */
  stopTimeoutMs?: number;
  /** How long a leader-only module's stop may take (default 8 s). */
  leaderStopTimeoutMs?: number;
}
