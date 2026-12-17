import type { Logger } from 'pino';

import type { Clock } from '#core/types.d.ts';
import type {
  Job,
  LeasedJob,
  NodeCapability,
  NodeInfo,
  Project,
} from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

export type ChangeListener = (isLeader: boolean) => void;

export interface LeaderElector {
  /** The first election round; a win here is not emitted as `change`. */
  start(): Promise<void>;
  /** `release: false` keeps the lease row as is, like a crash would (tests). */
  stop(options?: { release?: boolean }): Promise<void>;
  isLeader(): boolean;
  /** The fencing epoch of the current leadership (0 when not leader). */
  epoch(): number;
  /**
   * Re-reads the lease row: true only while this node still holds it at the
   * same epoch; steps down otherwise.
   */
  verify(): Promise<boolean>;
  /** Runs one election round now. */
  refresh(): Promise<void>;
  on(event: 'change', listener: ChangeListener): void;
  off(event: 'change', listener: ChangeListener): void;
}

export interface ElectorOptions {
  ttlMs?: number;
  renewMs?: number;
  /** The lease name (default `leader`). */
  name?: string;
}

export type ElectorContext = Pick<
  ModuleContext,
  'config' | 'services' | 'log' | 'nodeId'
> & {
  clock?: Clock;
  /**
   * Measures time since the last renewal (default `performance.now`), so a
   * wall-clock step on this node cannot keep it leading past the TTL.
   */
  monotonic?: () => number;
};

export interface PrimaryClientOptions {
  /** The primary's base URL (scheme, host, optional path prefix). */
  primaryUrl: string;
  /** A `node` role bearer token. */
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface PrimaryClient {
  baseUrl: string;
  /**
   * Calls the primary. `path` is relative to `/api/v1`; errors come back as
   * the primary's VespiaryError codes, transport failures as E_UNAVAILABLE;
   * `timeoutMs` overrides the client's own for one request.
   */
  request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number }
  ): Promise<any>;
}

/**
 * Credentials the primary mints for a job leased by a satellite: the worker's
 * MCP calls must reach the primary (where requests, approvals and progress
 * live), not the satellite's own local store.
 */
export interface RemoteAgentAccess {
  /** An `agent` role token scoped to `job:<id>`, revoked when the job ends. */
  token: string;
  mcpUrl: string;
  expiresAt: number | null;
}

export type RemoteLeasedJob = LeasedJob & {
  project: Project;
  agent: RemoteAgentAccess;
};

export interface JoinInfo {
  nodeId: string;
  name: string;
  labels?: string[];
  capacity?: number | null;
  version: string;
  address?: string | null;
  /** `process.platform`, so the primary knows what the node can serve. */
  platform?: string | null;
  /** What the node starts with; only used the first time it joins. */
  capabilities?: NodeCapability[] | null;
}

export interface PrimaryInfo {
  instance: string;
  version: string;
  nodeId: string;
  mode: string;
  leader: boolean;
  /** The node id this token is bound to, if it has joined before. */
  boundNode: string | null;
}

export interface LeaseRequest {
  /** Ignored: the primary uses the node the token is bound to. */
  nodeId?: string;
  capacity?: number | null;
  /** GPU jobs at once; unset means no limit. */
  gpuCapacity?: number | null;
  labels?: string[];
  projects?: string[];
  /** Most jobs of a provider the node runs at once (local models) */
  providerLimits?: Record<string, number>;
}

export interface CompleteResult {
  exitCode?: number | null;
  resultSummary?: string | null;
  resultText?: string | null;
  metadata?: Record<string, unknown>;
}

export interface Failure {
  error: string;
  retryable?: boolean;
  exitCode?: number | null;
}

export interface RemoteQueueClient {
  remote: true;
  baseUrl: string;
  info(): Promise<PrimaryInfo>;
  /** Registers (or re-registers) this node and binds the token to its id. */
  join(info: JoinInfo): Promise<{ node: NodeInfo; primary: PrimaryInfo }>;
  /** Node liveness for the primary's registry, with the latest host stats. */
  nodeHeartbeat(update?: {
    stats?: Record<string, unknown>;
  }): Promise<{ draining: boolean; capabilities?: NodeCapability[] }>;
  lease(request: LeaseRequest): Promise<RemoteLeasedJob | null>;
  heartbeat(
    id: string,
    leaseToken: string
  ): Promise<{ leaseExpiresAt: number }>;
  markRunning(
    id: string,
    leaseToken: string,
    info?: { pid?: number | null; branch?: string | null }
  ): Promise<Job>;
  complete(
    id: string,
    leaseToken: string,
    result?: CompleteResult
  ): Promise<Job>;
  fail(id: string, leaseToken: string, failure: Failure): Promise<Job>;
  /** This node's leased and running jobs (executor reattach after restart). */
  leasedBy(nodeId?: string): Promise<RemoteLeasedJob[]>;
  usage: { record(input: unknown): Promise<string> };
  samples: { record(input: unknown): Promise<string> };
}

export type NodeHealth = 'online' | 'stale';

export type NodeView = NodeInfo & {
  health: NodeHealth | 'draining';
  lastSeenAgoMs: number;
  leader: boolean;
  /** The jobs the node holds (leased or running). */
  running: number;
};

export interface LeaderInfo {
  nodeId: string;
  epoch: number;
  expiresAt: number;
}

export interface MonitorOptions {
  intervalMs?: number;
  staleAfterMs?: number;
}

export interface SatelliteOptions {
  intervalMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
}

export interface ClusterModuleOptions {
  monitor?: MonitorOptions;
  satellite?: SatelliteOptions;
}

export interface Worker {
  stop(): void | Promise<void>;
}

export type ClusterLogger = Logger;
