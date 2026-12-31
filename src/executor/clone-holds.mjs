/**
 * The projects whose clone this node could not repair. It leases none of their
 * jobs for a while, then tries again with the next one.
 */
import { MINUTE_MS } from '#core/constants.mjs';
import { scrubError } from '#core/scrub.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { CloneReport } from './types.d.ts' */

export const CLONE_HOLD_MS = 30 * MINUTE_MS;

/** By node, then by project. @type {Map<string, Map<string, { until: number, text: string }>>} */
const nodes = new Map();

/**
 * @param {string} nodeId - This node
 * @param {number} now - The time
 * @returns {string[]} The ids of the projects it takes no job of now
 */
export const heldClones = (nodeId, now) =>
  [...(nodes.get(nodeId) ?? [])]
    .filter(([, held]) => held.until > now)
    .map(([project]) => project);

/**
 * @param {string} nodeId - This node
 * @returns {string | undefined} What is wrong with its clones, empty once
 * nothing is, or undefined before any clone was looked at
 */
export const cloneProblemOf = nodeId => {
  const held = nodes.get(nodeId);
  return held && [...held.values()].map(({ text }) => text).join(' ');
};

/**
 * @param {ModuleContext} ctx - The module context
 * @param {Logger} log - The executor's logger
 * @param {string} project - Its id
 * @param {Record<string, unknown>} data - The alert
 */
const alert = async (ctx, log, project, data) => {
  try {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'project', id: project },
      data: { ...data, nodeId: ctx.nodeId },
    });
  } catch (error) {
    log.warn({ err: scrubError(error) }, 'could not raise alert');
  }
};

/**
 * @param {ModuleContext} ctx - The module context
 * @param {Logger} log - The executor's logger
 * @returns {(report: CloneReport) => Promise<void>} Keeps the holds, raises one
 * alert for a repair and one for a clone that stays damaged, and ends that one
 */
export const cloneReports =
  (ctx, log) =>
  async ({ project, state, text }) => {
    const held = nodes.get(ctx.nodeId) ?? new Map();
    nodes.set(ctx.nodeId, held);
    const known = held.has(project.id);
    if (state === 'damaged') {
      const until = ctx.clock.now() + CLONE_HOLD_MS;
      held.set(project.id, { until, text: String(text) });
      if (!known) {
        const data = { level: 'error', kind: 'clone.damaged', text };
        await alert(ctx, log, project.id, data);
      }
      return;
    }
    held.delete(project.id);
    if (known) {
      await alert(ctx, log, project.id, {
        level: 'info',
        kind: 'clone.damaged_works',
        text: `The clone of ${project.name} is sound again`,
      });
    }
    if (state === 'repaired') {
      const data = { level: 'warn', kind: 'clone.repaired', text };
      await alert(ctx, log, project.id, data);
    }
  };
