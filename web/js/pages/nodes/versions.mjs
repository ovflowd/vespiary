import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { NodeReadings } from '../../components/node-card.mjs';
import { SkeletonRow } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { jobLimitText } from '../../lib/node-stats.mjs';
import { href } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import {
  AvailableUpdates,
  CheckedLine,
  checkNode,
  ComponentsTable,
} from '../updates/node-updates.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** What people call the systems Node.js names.
 * @type {Record<string, string>} */
const PLATFORMS = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

/** How often an open dialog reloads, to follow a pending update. */
const REFRESH_MS = 5000;

/**
 * One node's row of GET /updates, kept fresh while the dialog is open.
 *
 * @param {string} nodeId - The node
 * @returns {{ row: any, loading: boolean, error: unknown, reload: () => Promise<void> }}
 * The row (null until loaded, or for a node the updates module does not
 * know), and the load's state
 */
const useNodeUpdates = nodeId => {
  const updates = useResource(signal => api.get('/updates', { signal }), [], {
    events: ['node.*'],
    intervalMs: REFRESH_MS,
  });
  /** @type {any[]} */
  const nodes = updates.data?.nodes ?? [];

  return {
    row: nodes.find(node => node.id === nodeId) ?? null,
    loading: updates.loading,
    error: updates.error,
    reload: updates.reload,
  };
};

/**
 * What can be updated on one node, with the same rules as the Updates page:
 * an agent CLI updates after the node drains and once typed to confirm, and
 * whatever needs root shows its command.
 *
 * @param {{ node: any }} props - The node (a /cluster/status entry)
 * @returns {Markup} The dialog's content
 */
export const NodeUpdatesPanel = ({ node }) => {
  const { row, loading, error, reload } = useNodeUpdates(node.id);

  if (loading) {
    return html`<${SkeletonRow} />`;
  }

  if (!row) {
    return error
      ? html`<${ErrorNotice} error=${error} retry=${reload} />`
      : html`<p class="muted small">
          ${node.name} has not reported its versions yet.
        </p>`;
  }

  /** Checks the node and reloads. */
  const check = async () => {
    await checkNode(row);
    await reload();
  };

  return html`<div class="card-flow">
    <${ErrorNotice} error=${error} retry=${reload} />
    <div class="row between">
      <${CheckedLine} node=${row} />
      <${ActionButton} class="small" onClick=${check}
        ><${Icon} name="refresh" />Check now<//
      >
    </div>
    <${AvailableUpdates} node=${row} reload=${reload} />
    <p class="muted small">
      Installed versions are under Info. Updates for every node are on the
      <a href=${href('/updates')}>Updates</a> page.
    </p>
  </div>`;
};

/**
 * Who a node is: its id, role, platform, version, what it does, since when
 * it runs and what it reports.
 *
 * @param {{ node: any }} props - The node (a /cluster/status entry)
 * @returns {Markup} The key-value list
 */
const NodeFacts = ({ node }) =>
  html`<${KeyValues} small=${true}>
    <${Entry} term="Id"><code>${node.id}</code><//>
    <${Entry} term="Role"
      >${sentenceCase(node.role)}${node.leader ? ', leader' : ''}<//
    >
    <${Entry} term="Vespiary">${node.version}<//>
    ${node.platform ? html`<${Entry} term="Platform">${PLATFORMS[node.platform] ?? node.platform}<//>` : null}
    ${node.address ? html`<${Entry} term="Address">${node.address}<//>` : null}
    <${Entry} term="Capabilities"
      >${sentenceCase(node.capabilities?.join(', ') || 'none')}<//
    >
    <${Entry} term="Jobs at once">${jobLimitText(node)}<//>
    ${node.startedAt ? html`<${Entry} term="Started"><${Time} at=${node.startedAt} /><//>` : null}
    <${NodeReadings} node=${node} />
  <//>`;

/**
 * A node's facts and every component it runs, with its installed and latest
 * versions, where the latest came from and its status: up-to-date ones too,
 * which the Updates page leaves out.
 *
 * @param {{ node: any }} props - The node (a /cluster/status entry)
 * @returns {Markup} The dialog's content
 */
export const NodeInfo = ({ node }) => {
  const { row, loading, error, reload } = useNodeUpdates(node.id);

  return html`<div class="card-flow">
    <${NodeFacts} node=${node} />
    <h3>Versions</h3>
    <${ErrorNotice} error=${error} retry=${reload} />
    ${loading ? html`<${SkeletonRow} />` : null}
    ${
      row
        ? html`<${CheckedLine} node=${row} /><${ComponentsTable} node=${row} />`
        : null
    }
  </div>`;
};
