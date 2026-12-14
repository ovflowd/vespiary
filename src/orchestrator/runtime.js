import { createKeyedLocks } from "../core/schedule.js";
import { initialGuardState } from "./guard.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { ProviderAdapter } from '../providers/types.js' */
/** @import { GuardState } from './guard.js' */
/** @import { PendingWork } from './messages.js' */

export const KV = "orchestrator";
const APPROVAL_MEMORY_MS = 60 * 60_000;

/** @typedef {'starting' | 'working' | 'idle' | 'stale' | 'stopped' | 'failed'} OrchestratorState */

/**
 * @typedef {object} Session
 * @property {string} provider
 * @property {string | null} model
 * @property {'tmux' | 'headless'} mode
 * @property {string | null} accountId
 * @property {number} startedAt
 * @property {string} reason
 * @property {boolean} gated  started with the PreToolUse gate, which only a new session can add or drop
 */

/**
 * @typedef {object} Observation
 * @property {boolean} busy
 * @property {boolean} dialog
 * @property {number} idleMs
 * @property {{ requests: number, jobs: number, approvals: number }} pending
 */

/**
 * The state the controller and its tmux and headless drivers share, and the small operations on it. One instance per
 * controller; the drivers get it explicitly.
 * @param {object} deps
 * @param {ModuleContext} deps.ctx
 * @param {(id: string) => ProviderAdapter} deps.getProvider
 */
export function createRuntime({ ctx, getProvider }) {
  const { services, nodeId, clock } = ctx;
  const locks = createKeyedLocks();
  let guardSaved = "";

  const rt = {
    ctx,
    services,
    nodeId,
    clock,
    getProvider,
    log: ctx.log.child({ component: "orchestrator" }),
    state: /** @type {OrchestratorState} */ ("stopped"),
    stateSince: clock.now(),
    /** @type {GuardState} */
    guard: initialGuardState(clock.now()),
    session: /** @type {Session | null} */ (null),
    /** This node runs the controller: it is the leader and the module started. */
    active: false,
    manualStop: false,
    launches: 0,
    lastError: /** @type {string | null} */ (null),
    /** @type {Observation} */
    lastObservation: { busy: false, dialog: false, idleMs: 0, pending: { requests: 0, jobs: 0, approvals: 0 } },
    /** @type {Map<string, { ref: string, state: string, summary: string, at: number }>} */
    decidedApprovals: new Map(),

    /**
     * Session changes and tmux interactions run one at a time, so a nudge never interleaves with a restart.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    serial(fn) {
      return locks.run("session", fn);
    },

    /**
     * Re-reads the leader lease before an action others can see (typing, starting a session, running a turn), so a
     * node that lost leadership and has not stopped yet does nothing a new leader's orchestrator might also do.
     * @param {string} action
     */
    async stillLeader(action) {
      const leading = await ctx.verifyLeader();
      if (!leading) rt.log.warn({ action }, "not the cluster leader any more; skipped");
      return leading;
    },

    /**
     * @param {OrchestratorState} next
     * @param {Record<string, unknown>} [extra]
     */
    async setState(next, extra = {}) {
      if (next === rt.state) return;
      const previous = rt.state;
      rt.state = next;
      rt.stateSince = clock.now();
      await services.eventsLog.append("orchestrator.state", {
        subject: { kind: "orchestrator", id: nodeId },
        data: {
          state: next,
          previous,
          nodeId,
          provider: rt.session?.provider ?? null,
          mode: rt.session?.mode ?? null,
          ...extra,
        },
      });
    },

    /**
     * @param {string} kind
     * @param {'info' | 'warn' | 'error'} level
     * @param {string} text
     */
    async alert(kind, level, text) {
      await services.eventsLog.append("alert", {
        subject: { kind: "orchestrator", id: nodeId },
        data: { level, kind, text },
      });
    },

    /**
     * @param {string} reason
     * @param {string} by
     */
    async logRestart(reason, by) {
      await services.eventsLog.append("orchestrator.restarted", {
        subject: { kind: "orchestrator", id: nodeId },
        data: { reason, by },
      });
    },

    /** @param {Record<string, unknown>} data */
    async logNudge(data) {
      await services.eventsLog.append("orchestrator.nudged", { subject: { kind: "orchestrator", id: nodeId }, data });
    },

    /**
     * @param {import('../providers/types.js').UsageEntry[]} entries
     * @param {{ provider: string, accountId: string | null, model: string | null }} source  model: when an entry has none
     */
    async recordUsage(entries, source) {
      for (const entry of entries) {
        await services.usage.record({
          provider: source.provider,
          accountId: source.accountId,
          model: entry.model ?? source.model,
          role: "orchestrator",
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          reasoningTokens: entry.reasoningTokens,
          costUsd: entry.costUsd,
        });
      }
    },

    async saveGuard() {
      const json = JSON.stringify(rt.guard);
      if (json === guardSaved) return;
      guardSaved = json;
      await services.kv.set(KV, "guard", rt.guard);
    },

    /** @returns {Promise<PendingWork>} */
    async gatherPending() {
      const requests = await services.requests.unanswered(0);
      const jobs = await services.jobs.unacked({ limit: 50 });
      const now = clock.now();
      for (const [ref, approval] of rt.decidedApprovals) {
        if (now - approval.at > APPROVAL_MEMORY_MS) rt.decidedApprovals.delete(ref);
      }
      return {
        requests: requests.map((request) => ({ id: request.id, from: request.fromLabel, title: request.title })),
        jobs: jobs.map((job) => ({ id: job.id, state: job.state, title: job.title })),
        approvals: [...rt.decidedApprovals.values()].map(({ ref, state, summary }) => ({ ref, state, summary })),
      };
    },

    /**
     * @param {number} idleMs
     * @param {PendingWork} pending
     * @param {{ busy: boolean, dialog: boolean }} pane
     */
    observe(idleMs, pending, pane) {
      rt.lastObservation = {
        ...pane,
        idleMs,
        pending: {
          requests: pending.requests.length,
          jobs: pending.jobs.length,
          approvals: pending.approvals.length,
        },
      };
    },

    async nodeName() {
      try {
        const node = await services.nodes.get(nodeId);
        return node.name;
      } catch {
        return ctx.config.cluster.nodeName || nodeId;
      }
    },

    async startReason() {
      if (rt.launches > 0) return "its session ended (exit or crash)";
      const previous = await services.kv.get(KV, "node");
      if (previous && previous !== nodeId) return `of a leader failover from node ${previous}`;
      return "the Vespiary daemon started";
    },
  };
  return rt;
}

/** @typedef {ReturnType<typeof createRuntime>} Runtime */
