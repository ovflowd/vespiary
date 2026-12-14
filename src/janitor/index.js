import { z } from "zod";

import { requireAdmin, requireRead } from "../api/auth/guard.js";
import { audit, validate } from "../api/helpers.js";
import { conflict } from "../core/errors.js";
import { defaultJanitorDeps, runJanitor } from "./janitor.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { JanitorDeps, JanitorReport } from './janitor.js' */

const KV_NAMESPACE = "janitor";
const INTERVAL_MS = 3_600_000;
const FIRST_RUN_DELAY_MS = 10 * 60_000;
const ALERT_COOLDOWN_MS = 6 * 3_600_000;

const runBody = z.strictObject({ apply: z.boolean().default(false), full: z.boolean().default(false) });

/**
 * @typedef {object} JanitorModuleOptions
 * @property {Partial<JanitorDeps>} [deps]
 * @property {number} [intervalMs]       0 disables the schedule (tests drive `run`)
 * @property {number} [firstRunDelayMs]
 */

/**
 * The `janitor` module runs on every node (each node cleans its own worktrees, job dirs and logs; only the leader
 * prunes the shared event, sample and audit tables). Scheduled passes apply; manual ones are dry runs unless asked.
 * @param {JanitorModuleOptions} [options]
 * @returns {import('../modules.js').Module}
 */
export function createModule(options = {}) {
  const deps = { ...defaultJanitorDeps(), ...options.deps };
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  /** @type {NodeJS.Timeout | undefined} */
  let firstTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let interval;
  /** @type {Promise<JanitorReport> | null} */
  let running = null;

  /**
   * @param {ModuleContext} ctx
   * @param {{ apply: boolean, full: boolean }} request
   */
  const run = (ctx, request) => {
    if (running) throw conflict("a janitor pass is already running");
    running = (async () => {
      const saved = await ctx.services.kv.get(KV_NAMESPACE, `state:${ctx.nodeId}`);
      const state = saved ?? {};
      const now = ctx.clock.now();
      const report = await runJanitor({
        services: ctx.services,
        paths: ctx.paths,
        nodeId: ctx.nodeId,
        now,
        apply: request.apply,
        full: request.full,
        leader: ctx.isLeader(),
        lastFullAt: state.lastFullAt ?? null,
        deps,
        log: ctx.log.child({ component: "janitor" }),
      });
      const next = { ...state, lastFullAt: report.lastFullAt };
      if (report.alert && request.apply && now - (state.lastAlertAt ?? 0) >= ALERT_COOLDOWN_MS) {
        next.lastAlertAt = now;
        await ctx.services.eventsLog.append("alert", {
          subject: { kind: "node", id: ctx.nodeId },
          data: { level: report.level === "critical" ? "error" : "warn", kind: "disk", text: report.alert },
        });
      }
      await ctx.services.kv.set(KV_NAMESPACE, `state:${ctx.nodeId}`, next);
      await ctx.services.kv.set(KV_NAMESPACE, `report:${ctx.nodeId}`, report);
      return report;
    })();
    return running.finally(() => {
      running = null;
    });
  };

  /** @param {ModuleContext} ctx */
  const scheduled = (ctx) => {
    if (running) return;
    run(ctx, { apply: true, full: false }).catch((error) => {
      ctx.log.error({ err: error }, "janitor pass failed");
    });
  };

  return {
    name: "janitor",

    async start(ctx) {
      if (intervalMs <= 0) return;
      firstTimer = setTimeout(() => scheduled(ctx), options.firstRunDelayMs ?? FIRST_RUN_DELAY_MS);
      firstTimer.unref();
      interval = setInterval(() => scheduled(ctx), intervalMs);
      interval.unref();
    },

    async stop() {
      clearTimeout(firstTimer);
      clearInterval(interval);
      firstTimer = undefined;
      interval = undefined;
    },

    async routes(app, ctx) {
      app.get("/janitor/report", { preHandler: requireRead() }, async () => {
        const report = await ctx.services.kv.get(KV_NAMESPACE, `report:${ctx.nodeId}`);
        return { report: report ?? null };
      });

      app.post("/janitor/run", { preHandler: requireAdmin() }, async (request) => {
        const body = validate(runBody, request.body, "body");
        const report = await run(ctx, body);
        if (body.apply) await audit(ctx.services, request, "janitor.run", ctx.nodeId, body);
        return { report };
      });
    },
  };
}
