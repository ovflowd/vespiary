import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons/action-button.mjs';
import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { Time } from '../components/ui/time.mjs';
import { advisoryError } from '../lib/advisories.mjs';
import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { needsUpdate, uncheckedItems } from '../lib/updates.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { SkillUpdates } from './integrations/catalog.mjs';
import { SecurityFilter, SecurityView } from './updates/advisories.mjs';
import { ClusterUpdate } from './updates/cluster.mjs';
import {
  CurrentNode,
  NodeUpdatesCard,
  requestCheck,
} from './updates/node-updates.mjs';

/** @import { Markup } from '../types.d.ts' */

/** How often the page reloads, to follow a pending update. */
const REFRESH_MS = 5000;

/**
 * Asks every node to check, this one at once and the others on their next
 * round, and says so once.
 *
 * @param {any[]} nodes - The rows of GET /updates
 * @param {() => Promise<void>} reload - Reloads the page
 * @returns {Promise<void>}
 */
const checkAll = async (nodes, reload) => {
  let queued = 0;

  for (const node of nodes) {
    const result = await requestCheck(node);

    queued += result.queued ? 1 : 0;
  }

  const later =
    queued === 1 ? 'One other node checks' : `${queued} other nodes check`;

  toast(
    queued > 0
      ? `Checked this node. ${later} on the next round.`
      : 'Checked for updates.',
    'ok'
  );
  await reload();
};

/**
 * What the page shows when no node has anything to update: since when, and
 * where every installed version is. Only when every component could be
 * checked is it everything up to date.
 *
 * @param {{ nodes: any[] }} props - The rows of GET /updates, all checked
 * @returns {Markup} The card
 */
const AllCurrent = ({ nodes }) => {
  const oldest = Math.min(...nodes.map(node => node.report.checkedAt));
  const sure = nodes.every(
    node => uncheckedItems(node).length === 0 && !advisoryError(node)
  );

  return html`<${Card}>
    <${Empty} title=${sure ? 'Everything is up to date' : 'Nothing to update'}>
      <p class="muted small">
        Checked <${Time} at=${oldest} /> on
        ${nodes.length === 1 ? 'the only node' : `all ${nodes.length} nodes`}.
        Each node's installed versions are under Info on the
        <a href=${href('/nodes')}>Nodes</a> page.
      </p>
    <//>
  <//>`;
};

/**
 * Every node with something to update, then one slim line for each node
 * with nothing; when none has anything, since when all are, first.
 *
 * @param {{ due: any[], current: any[], nodes: any[], reload: () => Promise<void> }}
 * props - The nodes with and without something to update, all of them, and
 * a reload
 * @returns {Markup} The cards
 */
const AllUpdates = ({ due, current, nodes, reload }) =>
  html`${due.length === 0 ? html`<${AllCurrent} nodes=${nodes} />` : null}
  ${due.map(
    node =>
      html`<${NodeUpdatesCard} key=${node.id} node=${node} reload=${reload} />`
  )}
  ${current.length > 0 ? html`<div class="stack slim-rows">${current.map(node => html`<${CurrentNode} key=${node.id} node=${node} reload=${reload} />`)}</div>` : null}`;

/**
 * The updates available across every node, grouped by node, with the ones
 * Vespiary applies itself and the commands for the rest. Up-to-date
 * components are not listed: each node's Info, on the Nodes page, has them.
 *
 * @returns {Markup} The page
 */
export const UpdatesPage = () => {
  const updates = useResource(signal => api.get('/updates', { signal }), [], {
    events: ['node.*'],
    intervalMs: REFRESH_MS,
  });
  /** @type {any[]} */
  const nodes = updates.data?.nodes ?? [];
  const due = nodes.filter(needsUpdate);
  const current = nodes.filter(node => !needsUpdate(node));
  const [show, setShow] = useState('all');

  return html`<${PageHeader}
      title="Updates"
      description="Available updates on each node. Vespiary updates the agent CLIs itself and gives you the commands for the rest."
    >
      <${CliCommands} commands=${['vespiary updates ls']} />
      ${
        nodes.length > 0
          ? html`<${ActionButton}
              onClick=${() => checkAll(nodes, updates.reload)}
              ><${Icon} name="refresh" />Check all now<//
            >`
          : null
      }
    <//>
    ${isAdmin() ? html`<${SkillUpdates} />` : null}
    ${isAdmin() && nodes.some(node => node.self && node.role !== 'satellite') ? html`<${ClusterUpdate} />` : null}
    <${ErrorNotice} error=${updates.error} retry=${updates.reload} />
    <${Loaded}
      loading=${updates.loading}
      skeleton=${html`<${SkeletonCard} grid="stack" label="Loading updates" />`}
      empty=${nodes.length === 0}
      fallback=${html`<${Card}><${Empty} title="No nodes yet" /><//>`}
    >
      <${SecurityFilter} nodes=${nodes} value=${show} onChange=${setShow} />
      ${
        show === 'security'
          ? html`<${SecurityView} nodes=${nodes} reload=${updates.reload} />`
          : html`<${AllUpdates}
              due=${due}
              current=${current}
              nodes=${nodes}
              reload=${updates.reload}
            />`
      }
    <//>`;
};
