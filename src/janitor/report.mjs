import { ALERT_COOLDOWN_MS, KV_NAMESPACE } from './constants.mjs';
import {
  acceptStore,
  askAboutStore,
  cleanupWaits,
  HOW_TO_KEEP,
} from './empty-store.mjs';
import { runJanitor } from './janitor.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JanitorDeps, JanitorReport } from './types.d.ts' */

/**
 * @typedef {{ lastFullAt?: number | null, lastAlertAt?: number }} JanitorState
 */

/**
 * Raises a disk alert for an applied pass under pressure, at most once per
 * cooldown.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ report: JanitorReport, held: boolean }} pass - The pass's report,
 * and whether it left the files alone
 * @param {JanitorState} state - The node's janitor state, updated in place
 * @returns {Promise<void>}
 */
const raiseAlert = async (ctx, { report, held }, state) => {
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

  const cleanup = held
    ? `no files are cleaned up, because the database does not know the old files here. To keep this database and clean up, ${HOW_TO_KEEP}`
    : `cleanup is running in ${report.level} mode`;
  state.lastAlertAt = report.at;
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'node', id: ctx.nodeId },
    data: {
      level: report.level === 'critical' ? 'error' : 'warn',
      kind: 'disk',
      subjectTitle: ctx.config.cluster.nodeName,
      text: `Disk ${Math.round(report.disk.usedPct)}% full on ${ctx.config.cluster.nodeName}: ${cleanup}`,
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
 * @param {{ apply: boolean, full: boolean, scheduled?: boolean }} request
 * - Apply or dry run, forced full or not, and whether nobody asked for it
 * @returns {Promise<JanitorReport>} The pass's report
 */
export const runPass = async (ctx, deps, request) => {
  const waits = await cleanupWaits(ctx);
  const held = waits && Boolean(request.scheduled);
  const answered = waits && !held && request.apply;
  if (answered) {
    await acceptStore(ctx);
  }
  // Alerts end after a week or when dismissed, the wait does not.
  if (held) {
    await askAboutStore(ctx);
  }
  const saved = await ctx.services.kv.get(KV_NAMESPACE, `state:${ctx.nodeId}`);
  /** @type {JanitorState} */
  const state = saved ?? {};
  const report = await runJanitor({
    services: ctx.services,
    paths: ctx.paths,
    nodeId: ctx.nodeId,
    now: ctx.clock.now(),
    apply: request.apply,
    // A dry run shows all that the answer would clean up.
    full: request.full || (waits && !held),
    leader: ctx.isLeader(),
    held,
    isolated: Boolean(ctx.config.executor.agentUser),
    lastFullAt: state.lastFullAt ?? null,
    deps,
    log: ctx.log.child({ component: 'janitor' }),
  });
  const next = { ...state, lastFullAt: report.lastFullAt };
  await raiseAlert(ctx, { report, held }, next);
  await recordPass(ctx, report);
  await ctx.services.kv.set(KV_NAMESPACE, `state:${ctx.nodeId}`, next);
  await ctx.services.kv.set(KV_NAMESPACE, `report:${ctx.nodeId}`, report);

  return report;
};
