import { KV_NAMESPACE } from '../constants.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeReport, UpdateItem } from '../types.d.ts' */
/** @import { AdvisoryAlertState } from './types.d.ts' */

/**
 * The key of the advisories a node's last alert named.
 *
 * @param {string} nodeId - The node
 * @returns {string} The key
 */
export const advisoryAlertKey = nodeId => `advisory-alert:${nodeId}`;

/**
 * The advisories of a report that a newer version fixes, as
 * `<component>:<advisory>`, sorted.
 *
 * @param {NodeReport} report - The report
 * @returns {string[]} The ids
 */
export const fixableIds = report =>
  report.items
    .flatMap(item =>
      (item.advisories ?? [])
        .filter(advisory => advisory.fixed !== null)
        .map(advisory => `${item.id}:${advisory.id}`)
    )
    .toSorted();

/**
 * The ids named before that a report whose lookup failed cannot tell about:
 * of a component it still lists but without any advisories looked up. An id
 * of a component that was looked up, or is gone, is not held.
 *
 * @param {NodeReport} report - The report
 * @param {string[]} previous - The ids named before
 * @returns {string[]} The ids still unknown
 */
export const heldIds = (report, previous) =>
  report.advisories?.error
    ? previous.filter(id =>
        report.items.some(
          item => id.startsWith(`${item.id}:`) && item.advisories === undefined
        )
      )
    : [];

/**
 * The components with fixable advisories and how many each has, such as
 * `Claude Code (2), git (1)`.
 *
 * @param {UpdateItem[]} items - The components
 * @returns {string} The list
 */
const counts = items =>
  items
    .map(item => ({
      label: item.label,
      count: (item.advisories ?? []).filter(advisory => advisory.fixed !== null)
        .length,
    }))
    .filter(entry => entry.count > 0)
    .map(entry => `${entry.label} (${entry.count})`)
    .join(', ');

/**
 * The next alert, if any: one when advisories with a fix appear that the
 * last alert did not name, and one when the last of them is gone.
 *
 * @param {{ name: string, report: NodeReport, previous: string[], ids: string[] }}
 * input - The node's name, its report, and the ids named before and now
 * @returns {{ level: string, kind: string, text: string } | null} The alert
 */
export const advisoryAlert = ({ name, report, previous, ids }) => {
  const named = new Set(previous);
  const fresh = ids.filter(id => !named.has(id));

  if (fresh.length > 0) {
    const total = ids.length;

    return {
      level: 'warn',
      kind: 'updates.security',
      text: `${name} has ${total} security ${total === 1 ? 'advisory' : 'advisories'} fixed in a newer version: ${counts(report.items)}. Updates lists them.`,
    };
  }

  if (ids.length === 0 && previous.length > 0) {
    return {
      level: 'info',
      kind: 'updates.security.resolved',
      text: `${name} has no security advisories with a fix left.`,
    };
  }

  return null;
};

/**
 * Raises an overview alert when a node's report shows security advisories
 * with a fix that no alert named yet, and one when they are all resolved.
 * The ids named last are kept per node, so a report sent again, or by
 * another process sharing the store, does not repeat it. Where a lookup
 * failed, a component whose advisories are unknown keeps its ids, since they
 * may not be resolved. Never throws.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeReport} report - The node's report
 * @returns {Promise<void>}
 */
export const alertAdvisories = async (ctx, report) => {
  const key = advisoryAlertKey(report.nodeId);

  try {
    /** @type {AdvisoryAlertState | undefined} */
    const stored = await ctx.services.kv.get(KV_NAMESPACE, key);
    const previous = stored?.ids ?? [];
    const status = report.advisories;
    const ids = status?.enabled
      ? [
          ...new Set([...fixableIds(report), ...heldIds(report, previous)]),
        ].toSorted()
      : [];

    if (ids.join('\n') === previous.join('\n')) {
      return;
    }

    const saved = await ctx.services.kv.compareAndSet(
      KV_NAMESPACE,
      key,
      stored,
      ids.length > 0 ? { ids } : undefined
    );
    const node = await ctx.services.nodes.get(report.nodeId);
    const alert = status?.enabled
      ? advisoryAlert({ name: node.name, report, previous, ids })
      : null;

    if (!saved || !alert) {
      return;
    }

    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: report.nodeId },
      data: { ...alert, nodeId: report.nodeId },
    });
  } catch (error) {
    ctx.log.warn(
      { err: error, nodeId: report.nodeId },
      'advisory alert failed'
    );
  }
};
