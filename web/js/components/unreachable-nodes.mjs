import { html } from '../lib/html.mjs';
import { nodeNames } from '../lib/node-names.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The nodes that gave no answer. Offline ones share one line. Any other
 * reason stands beside its node's name.
 *
 * @param {{ entries: { node: { id: string, name: string }, error?: string }[] }} props
 * - The nodes, those with an error counted
 * @returns {Markup} The lines, or nothing when all answered
 */
export const UnreachableNodes = ({ entries }) => {
  const failed = entries.filter(entry => entry.error);
  const { offline = [], other = [] } = Object.groupBy(
    failed,
    ({ node, error }) =>
      error?.startsWith(`${node.name} is offline`) ? 'offline' : 'other'
  );

  return html`${
    offline.length > 0 &&
    html`<p class="muted">
      ${`${nodeNames(offline.map(({ node }) => node.name))} ${offline.length === 1 ? 'is' : 'are'} offline.`}
    </p>`
  }
  ${other.map(({ node, error }) => html`<p key=${node.id} class="muted">${node.name} · ${error}</p>`)}`;
};
