import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import type { Logger } from 'pino';
import type { WebSocket } from 'ws';

import type { GitGrant, GrantPurpose } from '#git/types.d.ts';
import type {
  Job,
  JobFailure,
  JobResult,
  LeasedJob,
  NodeCapability,
  NodeInfo,
  Project,
} from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { ForwardView } from './forward-types.d.ts';
import type { RecordBatch, UsageRecorder } from './record-types.d.ts';
import type { TUNNEL_OPS } from './tunnel/protocol.mjs';
import type {
  ClientTimings,
  ClientTunnelView,
  HubTunnelView,
  LinkStats,
  TunnelInfo,
} from './tunnel/types.d.ts';

export type * from './forward-types.d.ts';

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
  clock?: import('#core/types.d.ts').Clock;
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
  /** Carries calls while it is up; HTTPS otherwise. */
  tunnel?: TunnelClient | null;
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
  context?: string;
  /** Where the job may suggest memories, null for nowhere. */
  suggestionScope?: 'project' | 'person' | null;
  issueData?: string;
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
  nameFromHost?: boolean;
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
  /** Its build id; null when not known, and older primaries omit it. */
  build?: string | null;
  nodeId: string;
  mode: string;
  leader: boolean;
  /** The node id this token is bound to, if it has joined before. */
  boundNode: string | null;
  /** What the primary serves beyond the base API; older primaries omit it. */
  features?: string[];
}

export interface LeaseRequest {
  rules?: import('./rules-types.d.ts').NodeRules;
  accounts?: Pick<
    import('#services/types.d.ts').AccountsService,
    'ready' | 'list' | 'resolve'
  >;
  cpu?: import('#services/types.d.ts').LeaseRequest['cpu'];
  memory?: import('#services/types.d.ts').LeaseRequest['memory'];
  memoryBlocked?: import('#services/types.d.ts').LeaseRequest['memoryBlocked'];
  cpuBlocked?: import('#services/types.d.ts').LeaseRequest['cpuBlocked'];
  /** Ignored: the primary uses the node the token is bound to. */
  nodeId?: string;
  capacity?: number | null;
  /** GPU jobs at once; unset means no limit. */
  gpuCapacity?: number | null;
  labels?: string[];
  projects?: string[];
  /** Ids of projects whose clone the node found damaged: it takes none. */
  heldProjects?: string[];
  signedOut?: string[];
  unavailable?: Record<string, string>;
  /** Most jobs of a provider the node runs at once (local models) */
  providerLimits?: Record<string, number>;
}

export type Failure = JobFailure;

export interface RemoteQueueClient {
  remote: true;
  baseUrl: string;
  /** The tunnel its calls prefer, null with `cluster.transport: https`. */
  tunnel: TunnelClient | null;
  info(): Promise<PrimaryInfo>;
  /** Registers (or re-registers) this node and binds the token to its id. */
  join(info: JoinInfo): Promise<{ node: NodeInfo; primary: PrimaryInfo }>;
  /** What this node keeps of the primary, given the digest it has. */
  copy(have?: string): Promise<unknown>;
  /** Node liveness for the primary's registry, with the latest host stats. */
  nodeHeartbeat(update?: { stats?: Record<string, unknown> }): Promise<{
    draining: boolean;
    capabilities?: NodeCapability[];
    features?: string[];
    /** The primary's rules; older primaries omit them. */
    rules?: unknown;
    /** What it says of the accounts reported; older primaries omit it. */
    accounts?: unknown;
    /** What its dashboard set for this node; older primaries omit it. */
    limits?: unknown;
  }>;
  /** Sends the updates report; returns the pending request and a check. */
  smokeLease(): Promise<{ smoke: boolean }>;
  syncUpdates(body: {
    rollout?: unknown;
    report: unknown;
    request: unknown;
  }): Promise<{ request: any; check: boolean; rollout?: unknown }>;
  /**
   * Whether the primary advertises a feature: null before any feature
   * information, false for an older primary that lists none.
   */
  supports(feature: string): boolean | null;
  lease(request: LeaseRequest): Promise<RemoteLeasedJob | null>;
  heartbeat(
    id: string,
    leaseToken: string
  ): Promise<{ leaseExpiresAt: number; leaseTtlMs?: number }>;
  /** What the job waits for on the primary; null when it cannot say. */
  waits(
    id: string,
    leaseToken: string
  ): Promise<{ subJobs: number; approvals: number } | null>;
  markRunning(
    id: string,
    leaseToken: string,
    info?: Omit<
      import('zod').output<typeof import('./schemas.mjs').runningBody>,
      'jobId' | 'leaseToken'
    >
  ): Promise<Job>;
  complete(id: string, leaseToken: string, result?: JobResult): Promise<Job>;
  fail(id: string, leaseToken: string, failure: Failure): Promise<Job>;
  /** This node's leased and running jobs (executor reattach after restart). */
  leasedBy(nodeId?: string): Promise<RemoteLeasedJob[]>;
  /** The primary's git grant for a job this node holds. */
  gitGrant(
    id: string,
    leaseToken: string,
    purpose: GrantPurpose
  ): Promise<GitGrant>;
  /** Confirmed pushes for this lease's repository, validated by the executor. */
  gitPublications(id: string, leaseToken: string): Promise<unknown>;
  /** Revokes the git tokens the primary minted for a job. */
  gitRelease(id: string, leaseToken: string): Promise<{ revoked: number }>;
  /** Collects usage and samples into numbered batches. */
  records: RecordBatch;
  usage: UsageRecorder;
  samples: RecordBatch['samples'];
}

/** `asleep`: silent, but runs nothing that needs it to be up (files only). */
export type NodeHealth = 'online' | 'stale' | 'asleep';

/** Why `GET /capacity` says a node with agents has a limit of zero. */
export type LimitReason = 'paused' | 'runners' | null;

export type NodeView = NodeInfo & {
  health: NodeHealth | 'draining';
  lastSeenAgoMs: number;
  leader: boolean;
  /** The jobs the node holds (leased or running). */
  running: number;
  /** The jobs it runs at once and where the number comes from. */
  jobCapacity: import('#executor/types.d.ts').JobCapacity;
  pool: ReturnType<typeof import('./pool-reading.mjs').recentPool>;
  /** The id of the code it runs, null when it did not say. */
  build: string | null;
  /** Whether this node runs the same code, null when that is not known. */
  sameBuild: boolean | null;
  /** Its tunnel to this node, for satellites (`/cluster/status` only). */
  tunnel?: TunnelInfo;
  /** The SSH connection to it, if it cannot open this primary itself. */
  forward?: Omit<ForwardView, 'id' | 'nodeId' | 'name'>;
  /**
   * On a satellite's own `/cluster/status`: the rules of its primary, null
   * when it sent none.
   */
  primaryRules?: import('./rules-types.d.ts').PrimaryRules | null;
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
  tunnel?: Pick<TunnelStart, 'retryMinMs' | 'retryMaxMs' | 'silenceMs'>;
}

export interface ClusterModuleOptions {
  monitor?: MonitorOptions;
  satellite?: SatelliteOptions;
  tunnel?: Omit<TunnelHubOptions, 'inject'>;
}

export type TunnelOp = (typeof TUNNEL_OPS)[number];

/** The reads every node answers; the file ops only where a share exists. */
export type TunnelHandlers = {
  [Op in 'health' | 'status' | 'logs']: (params: any) => Promise<unknown>;
} & {
  [Op in TunnelOp]?: (params: any) => Promise<unknown>;
};

export interface TunnelClientOptions {
  primaryUrl: string;
  token: string;
}

export interface TunnelStart {
  nodeId: string;
  handlers: TunnelHandlers;
  log: Logger;
  /**
   * Whether to announce the handlers' ops in the hello: only to a primary
   * that serves `TUNNEL_OPS_FEATURE`, since an older one refuses the field.
   * Asked before every connection.
   */
  announce?: () => boolean | Promise<boolean>;
  /** Give up a connection that is not open after this long, for tests. */
  openMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  /** Reconnect after this long without a ping from the primary. */
  silenceMs?: number;
  /**
   * This node's own `cluster.tunnel` timings, read before every connection;
   * the fixed ones above win, for tests.
   */
  timings?: () => Promise<ClientTimings>;
}

export interface TunnelClient {
  /** Opens the tunnel and keeps it open (reconnecting) until `stop`. */
  start(node: TunnelStart): void;
  stop(): Promise<void>;
  /** True once the primary welcomed the current connection. */
  connected(): boolean;
  /**
   * Calls the satellite API over the tunnel; `TUNNEL_FALLBACK` when the call
   * should go over HTTPS instead (tunnel down, full, or the answer too big).
   */
  request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number }
  ): Promise<any>;
  /** What this node saw of its tunnel since it started. */
  stats(): ClientTunnelView;
}

export interface TunnelHubOptions {
  inject: (options: {
    method: 'GET' | 'POST';
    url: string;
    headers: Record<string, string>;
    payload?: string;
    remoteAddress?: string;
  }) => Promise<{ statusCode: number; body: string }>;
  pingMs?: number;
  helloMs?: number;
  /** How long calls wait for a node whose tunnel dropped to reconnect. */
  graceMs?: number;
  /** The default timeout of the primary's calls to nodes. */
  callTimeoutMs?: number;
}

export interface TunnelPeer {
  nodeId: string;
  /** Held only to run the node's own calls through the API as the node. */
  bearer: string;
  headers: Record<string, string>;
  ip: string;
}

export interface NodeTunnel {
  nodeId: string;
  ws: WebSocket;
  peer: TunnelPeer;
  session: string;
  version: string;
  /** What it announced beyond the base ops; null for an older node. */
  ops: TunnelOp[] | null;
  since: number;
  /**
   * The ping interval its welcome named: the node's silence limit comes from
   * it, so the hub never pings it less often until it reconnects.
   */
  pingMs: number;
  alive: boolean;
  requests: number;
  /** When the hub sent the ping still waiting for its pong (monotonic). */
  pingAt: ReturnType<
    typeof import('node:perf_hooks').performance.eventLoopUtilization
  > | null;
  lastPongAt: number | null;
  /** Why the hub is closing it, when it knows better than the close code. */
  closing: string | null;
  historyId: string;
  minMs: number | null;
  maxMs: number | null;
  stats: LinkStats;
}

export interface CallBook {
  call(
    nodeId: string,
    op: TunnelOp,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<any>;
  /** Settles a call with the node's answer. */
  settle(nodeId: string, frame: any, bytesIn?: number): void;
  /** Sends a node's waiting calls again, on its new tunnel. */
  resend(nodeId: string): void;
  rejectAll(error: unknown): void;
  /** The node's calls waiting for an answer. */
  inFlight(nodeId: string): number;
}

export type {
  CallOutcome,
  CallCounts,
  LinkStatsView,
  LinkStats,
  TunnelState,
  TunnelInfo,
  HubTimings,
  ClientTimings,
  HubTunnelView,
  ClientTunnelView,
} from './tunnel/types.d.ts';

export interface TunnelHub {
  path: string;
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void>;
  connected(nodeId: string): boolean;
  info(nodeId: string): TunnelInfo;
  /** Everything the hub saw of a node's tunnel since this daemon started. */
  stats(nodeId: string): Promise<HubTunnelView>;
  history: import('#services/types.d.ts').Services['tunnelSessions']['page'];
  summary(): Promise<{
    listening: boolean;
    trackedSince: number | null;
    traffic: ReturnType<
      ReturnType<typeof import('./tunnel/traffic.mjs').createTraffic>['view']
    >;
    events: import('./tunnel/hub-state.mjs').HubState['events'];
  }>;
  lastReconnect(nodeId: string): number | null;
  /**
   * Asks a node something over its tunnel; waits for a dropped tunnel to come
   * back within the grace period, else fails with E_UNAVAILABLE.
   */
  call(
    nodeId: string,
    op: TunnelOp,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number }
  ): Promise<any>;
  close(): Promise<void>;
}

export interface Worker {
  stop(): void | Promise<void>;
}

export type ClusterLogger = Logger;

export type { JobFileKind, JobFileSource } from './job-files.d.ts';
