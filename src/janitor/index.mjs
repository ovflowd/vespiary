import { z } from 'zod';

import { requireAdmin, requireWholeRead } from '#api/auth/guard.mjs';
import { audit, validate } from '#api/helpers.mjs';
import { conflict } from '#core/errors.mjs';

import {
  ALERT_COOLDOWN_MS,
  FIRST_RUN_DELAY_MS,
  INTERVAL_MS,
  KV_NAMESPACE,
} from './constants.mjs';
import { defaultJanitorDeps, runJanitor } from './janitor.mjs';
import { registerJanitor } from './registry.mjs';
import { janitorNodeId, nodeReport, nodeRun } from './remote.mjs';
import { passSchema } from './schemas.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { JanitorDeps, JanitorReport } from './types.d.ts' */

/** A node by id or name; this one when left out. */
const nodeRef = z.string().min(1).max(100).optional();

export const runBody = passSchema.extend({ node: nodeRef });

export const reportQuery = z.strictObject({ node: nodeRef });

/**
 * @typedef {object} JanitorModuleOptions
 * @property {Partial<JanitorDeps>} [deps] - Stand-ins for the system, for tests
 * @property {number} [intervalMs] - 0 disables the schedule (tests drive `run`)
 * @property {number} [firstRunDelayMs] - How long after start the first
 * scheduled pass waits
 */

/**
 * @typedef {{ lastFullAt?: number | null, lastAlertAt?: number }} JanitorState
 */

/**
 * Raises a disk alert for an applied pass under pressure, at most once per
 * cooldown.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {JanitorReport} report - The pass's report
 * @param {JanitorState} state - The node's janitor state, updated in place
 * @returns {Promise<void>}
 */
const raiseAlert = async (ctx, report, state) => {
  if (report.apply && !report.alert && state.lastAlertAt) {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: ctx.nodeId },
      data: {
        kind: 'disk.normal',
        level: 'info',
        text: 'Disk pressure cleared',
      },
    });
    delete state.lastAlertAt;
  }
  if (
    !report.alert ||
    !report.apply ||
    report.at - (state.lastAlertAt ?? 0) < ALERT_COOLDOWN_MS
  ) {
    return;
  }

  state.lastAlertAt = report.at;
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'node', id: ctx.nodeId },
    data: {
      level: report.level === 'critical' ? 'error' : 'warn',
      kind: 'disk',
      subjectTitle: ctx.config.cluster.nodeName,
      text: `Disk ${Math.round(report.disk.usedPct)}% full on ${ctx.config.cluster.nodeName}: cleanup is running in ${report.level} mode`,
      details: { usedPct: report.disk.usedPct, mode: report.level },
    },
  });
};

/**
 * Records an applied pass that deleted something in the log; a store that
 * fails only costs the entry, not the pass.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {JanitorReport} report - The pass's report
 * @returns {Promise<void>}
 */
export const recordPass = async (ctx, report) => {
  const pruned = report.pruned ?? {};
  const rows = Object.values(pruned).reduce(
    (sum, count) => sum + (count ?? 0),
    0
  );
  // A table's action is done whenever the pass applied, rows deleted or not.
  const done = report.actions.filter(
    action => action.done && !Object.hasOwn(pruned, action.what)
  ).length;

  if (!report.apply || (rows === 0 && done === 0)) {
    return;
  }

  try {
    await ctx.services.logs.record('janitor.pass', {
      subject: { kind: 'node', id: ctx.nodeId },
      data: {
        pruned: report.pruned,
        actions: done,
        freedBytes: report.reclaimableBytes,
      },
    });
  } catch (error) {
    ctx.log.warn({ err: error }, 'could not record the janitor pass');
  }
};

/**
 * One pass on this node, with its state and report kept in the key-value store.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {JanitorDeps} deps - The system the janitor works on
 * @param {{ apply: boolean, full: boolean }} request - Apply or dry run, forced
 * full or not
 * @returns {Promise<JanitorReport>} The pass's report
 */
const runPass = async (ctx, deps, request) => {
  const saved = await ctx.services.kv.get(KV_NAMESPACE, `state:${ctx.nodeId}`);
  /** @type {JanitorState} */
  const state = saved ?? {};
  const report = await runJanitor({
    services: ctx.services,
    paths: ctx.paths,
    nodeId: ctx.nodeId,
    now: ctx.clock.now(),
    apply: request.apply,
    full: request.full,
    leader: ctx.isLeader(),
    satellite: ctx.config.cluster.mode === 'satellite',
    isolated: Boolean(ctx.config.executor.agentUser),
    lastFullAt: state.lastFullAt ?? null,
    deps,
    log: ctx.log.child({ component: 'janitor' }),
  });
  const next = { ...state, lastFullAt: report.lastFullAt };
  await raiseAlert(ctx, report, next);
  await recordPass(ctx, report);
  await ctx.services.kv.set(KV_NAMESPACE, `state:${ctx.nodeId}`, next);
  await ctx.services.kv.set(KV_NAMESPACE, `report:${ctx.nodeId}`, report);

  return report;
};

/**
 * The last report, and manual passes (dry runs unless asked to apply), of
 * this node or, through the primary, another.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {object} module - The module's context and runner
 * @param {ModuleContext} module.ctx - The module context
 * @param
 * {(ctx: ModuleContext, request: { apply: boolean, full: boolean }) => Promise<JanitorReport>}
 * module.run - Runs one pass
 * @returns {void}
 */
const registerRoutes = (app, { ctx, run }) => {
  app.get(
    '/janitor/report',
    { preHandler: requireWholeRead() },
    async request => {
      const query = validate(reportQuery, request.query, 'query');
      const nodeId = await janitorNodeId(ctx, query.node);
      const report = await nodeReport(ctx, nodeId);

      return { report };
    }
  );
  app.post('/janitor/run', { preHandler: requireAdmin() }, async request => {
    const body = validate(runBody, request.body, 'body');
    const nodeId = await janitorNodeId(ctx, body.node);
    const pass = { apply: body.apply, full: body.full };

    /**
     * Audits a real pass, one that failed included: a satellite whose answer
     * timed out or whose tunnel dropped may have deleted files already.
     *
     * @param {Record<string, unknown>} [failure] - Why it failed
     * @returns {Promise<void>}
     */
    const audited = async failure => {
      if (body.apply) {
        await audit(ctx.services, request, {
          action: 'janitor.run',
          target: nodeId,
          data: { ...pass, ...failure },
        });
      }
    };

    try {
      const report = await nodeRun(ctx, { nodeId, ...pass }, next =>
        run(ctx, next)
      );

      await audited();

      return { report };
    } catch (error) {
      await audited({ error: /** @type {Error} */ (error).message });

      throw error;
    }
  });
};

/**
 * The `janitor` module runs on every node (each node cleans its own worktrees,
 * job dirs and logs; only the leader prunes the shared event, sample and audit
 * tables). Scheduled passes apply; manual ones are dry runs unless asked.
 *
 * @param {JanitorModuleOptions} [options] - Test seams and the schedule
 * @returns {Module} The module
 */
export const createJanitorModule = (options = {}) => {
  const deps = { ...defaultJanitorDeps(), ...options.deps };
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  /** @type {Promise<JanitorReport> | null} */
  let running = null;

  /**
   * Runs one pass unless one is already running.
   *
   * @param {ModuleContext} ctx - The module context
   * @param {{ apply: boolean, full: boolean }} request - Apply or dry run,
   * forced full or not
   * @returns {Promise<JanitorReport>} The pass's report
   */
  const run = async (ctx, request) => {
    if (running) {
      throw conflict('a janitor pass is already running');
    }

    running = runPass(ctx, deps, request);

    try {
      return await running;
    } finally {
      running = null;
    }
  };

  /**
   * The scheduled pass: applies, and skips its turn while another pass runs.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  const scheduled = async ctx => {
    if (running) {
      return;
    }

    try {
      await run(ctx, { apply: true, full: false });
    } catch (error) {
      ctx.log.error({ err: error }, 'janitor pass failed');
    }
  };

  return {
    name: 'janitor',

    /**
     * Schedules the janitor passes, the first one shortly after start.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      registerJanitor(ctx, request => run(ctx, request));

      if (intervalMs <= 0) {
        return;
      }

      timers = [
        setTimeout(
          () => void scheduled(ctx),
          options.firstRunDelayMs ?? FIRST_RUN_DELAY_MS
        ),
        setInterval(() => void scheduled(ctx), intervalMs),
      ];

      for (const timer of timers) {
        timer.unref();
      }
    },

    /**
     * Cancels the scheduled passes and waits for a running one.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      for (const timer of timers) {
        clearTimeout(timer);
      }

      timers = [];
      // Whoever started it hears how it ended.
      await running?.catch(() => {});
    },

    /**
     * The last report, and manual passes.
     *
     * @param {FastifyInstance} app - The API's Fastify instance
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    routes: async (app, ctx) => registerRoutes(app, { ctx, run }),
  };
};
