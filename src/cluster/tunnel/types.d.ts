import type { TunnelOp } from '../types.d.ts';

/** How a call over a tunnel ended. */
export type CallOutcome = 'ok' | 'failed' | 'timeout';

export interface CallCounts {
  total: number;
  failed: number;
  timedOut: number;
}

export interface LinkStatsView {
  /** When this end started keeping them (its daemon's start). */
  trackedSince: number;
  connects: number;
  reconnects: number;
  /** Newest first, with how long the connection had been up. */
  disconnects: {
    at: number;
    reason: string;
    code: number | null;
    upMs: number | null;
  }[];
  /** Round trips over the last `TUNNEL_LATENCY_SAMPLES` pings. */
  latency: {
    lastMs: number | null;
    avgMs: number | null;
    p95Ms: number | null;
    samples: number;
  };
  traffic: {
    messagesIn: number;
    messagesOut: number;
    bytesIn: number;
    bytesOut: number;
  };
  /** The ops the primary asked, by op. */
  calls: Record<string, CallCounts>;
  /** The satellite API calls the node made over it, by `METHOD /path`. */
  requests: Record<string, CallCounts>;
}

export interface LinkStats {
  connected(): void;
  /** `since` is when that connection came up, null if it never did. */
  disconnected(close: {
    reason: string;
    code?: number | null;
    since?: number | null;
  }): void;
  roundTrip(ms: number): void;
  frame(direction: 'in' | 'out', size: number): void;
  count(
    kind: 'calls' | 'requests',
    key: string,
    outcome: CallOutcome,
    metrics?: { ms: number; bytesIn: number; bytesOut: number }
  ): void;
  /** When it last connected or dropped. */
  lastActive(): number;
  /** The last ping's round trip in ms, null before one. */
  lastRoundTrip(): number | null;
  view(): LinkStatsView;
}

/** A tunnel's state: `reconnecting` while within its grace period. */
export type TunnelState = 'connected' | 'reconnecting' | 'down';

export interface TunnelInfo {
  connected: boolean;
  state: TunnelState;
  since: number | null;
  /** Of its current or last tunnel; null when not seen since the start. */
  version: string | null;
  /**
   * The ops it answers beyond the base ones (`janitor.run`...), from its
   * current or last tunnel; null for a node that announces none (older).
   */
  ops: TunnelOp[] | null;
  /** The last ping's round trip, null before one. */
  latencyMs: number | null;
}

/** The primary's timings, from `cluster.tunnel` unless the hub was given its own. */
export interface HubTimings {
  pingMs: number;
  graceMs: number;
  callTimeoutMs: number;
}

/** The timings a satellite connects with, from its own `cluster.tunnel`. */
export interface ClientTimings {
  silenceMs: number;
  retryMinMs: number;
  retryMaxMs: number;
}

/** What the primary knows of one node's tunnel (`GET /nodes/:id/tunnel`). */
export type HubTunnelView = LinkStatsView & {
  nodeId: string;
  state: TunnelState;
  since: number | null;
  downSince: number | null;
  /** Where the node connects from, as this primary sees it. */
  remoteAddress: string | null;
  version: string | null;
  ops: TunnelOp[] | null;
  heartbeat: {
    pingMs: number;
    lastPongAt: number | null;
    ageMs: number | null;
  };
  inFlight: { calls: number; requests: number };
  timings: HubTimings;
};

/** What a satellite knows of its own tunnel (`GET /cluster/tunnel`). */
export type ClientTunnelView = LinkStatsView & {
  /** `waiting` until the node first joins, `stopped` once it stops. */
  state: 'waiting' | 'connecting' | 'connected' | 'reconnecting' | 'stopped';
  primary: string;
  since: number | null;
  heartbeat: {
    pingMs: number | null;
    lastPingAt: number | null;
    ageMs: number | null;
    silenceMs: number;
  };
  retry: {
    failures: number;
    delayMs: number | null;
    nextAt: number | null;
    minMs: number;
    maxMs: number;
  };
  lastError: { at: number; status: number | null; message: string } | null;
  inFlight: { requests: number; answering: number };
};

export interface PendingCall {
  started: number;
  bytesOut: number;
  op: TunnelOp;
  params: Record<string, unknown>;
  resolve(value: any): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
}
