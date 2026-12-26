import { needsSignIn } from '../../components/account-status.mjs';
import { Icon } from '../../components/icons.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { html } from '../../lib/html.mjs';
import { needsReview } from './card.mjs';
import { SECTIONS } from './sections.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Count each affected connection once, plus nodes lacking a configured CLI.
 * @param {any[]} items - Integration summaries
 * @param {any[]} nodes - Node update reports
 * @returns {Record<string, number>} Counts of entries needing attention, keyed
 * by group
 */
export function attentionCounts(items, nodes) {
  const counts = /** @type {Record<string,number>} */ ({});
  const agents = new Set();
  for (const item of items) {
    if (item.status === 'disabled') {
      continue;
    }
    const group = ['ollama', 'mlx'].includes(item.kind) ? 'models' : item.group;
    if (group === 'agent') {
      agents.add(`agent:${item.kind}`);
    }
    if (
      needsReview(item) ||
      needsSignIn(item) ||
      ['failing', 'needs_setup', 'needs_pairing'].includes(item.status)
    ) {
      counts[group] = (counts[group] ?? 0) + 1;
    }
  }
  for (const node of nodes) {
    if (
      node.report?.items?.some(
        (/** @type {any} */ tool) =>
          agents.has(tool.id) && tool.state === 'missing'
      )
    ) {
      counts.agent = (counts.agent ?? 0) + 1;
    }
  }
  return counts;
}

/** @param {Record<string,number>} counts - Items needing attention per group
 * @param {boolean} failed - Whether health data is unavailable
 * @returns {{id: string; text: string; label: Markup}[]} Tab IDs, plain labels,
 * and labels with attention indicators
 */
export const integrationTabs = (counts, failed) =>
  SECTIONS.map(({ id, group, label, icon }) => {
    const count =
      id === 'installed'
        ? Object.values(counts).reduce((sum, value) => sum + value, 0)
        : counts[group ?? id];
    const unavailable = failed && id === 'installed';
    const detail = [
      count ? `${count} needing attention` : '',
      unavailable ? 'Status unavailable' : '',
    ]
      .filter(Boolean)
      .join(', ');
    const badge = html`${
      count
        ? html`<${Badge} plain tone="warn"
            >${count}<span class="sr-only"> needing attention</span><//
          >`
        : null
    }${
      unavailable
        ? html`<span class="status-error"
            ><span class="sr-only">Status unavailable</span></span
          >`
        : null
    }`;
    return {
      id,
      text: detail ? `${label} · ${detail}` : label,
      label: html`<${Icon} name=${icon} />${label}${badge}`,
    };
  });
