import { useState } from 'preact/hooks';

import { AdvisoryCheckFailed } from '../components/advisories.mjs';
import { ActionButton } from '../components/buttons.mjs';
import { Icon } from '../components/icons.mjs';
import {
  Card,
  CliHint,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
  Time,
} from '../components/ui.mjs';
import { advisoryError } from '../lib/advisories.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { needsUpdate, uncheckedItems } from '../lib/updates.mjs';
import { SecurityFilter, SecurityView } from './updates/advisories.mjs';
import {
  NodeUpdatesCard,
  requestCheck,
  UncheckedLine,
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
 * Where the Updates page sends people to read why a check failed.
 *
 * @returns {Markup} The words and link
 */
const WhereWhy = () =>
  html`See each node's Info on the <a href=${href('/nodes')}>Nodes</a> page for
    the reason`;

/**
 * Whether a node with nothing to update may be called up to date: every
 * latest version and its security advisories could be checked.
 *
 * @param {any} node - A row of GET /updates
 * @returns {boolean} True when it may
 */
const certain = node =>
  uncheckedItems(node).length === 0 && !advisoryError(node);

/**
 * The nodes with nothing to update whose advisory lookup failed, one line
 * each.
 *
 * @param {{ nodes: any[] }} props - The nodes with nothing to update
 * @returns {Markup} The lines
 */
const AdvisoryFailedLines = ({ nodes }) =>
  html`${nodes
    .filter(node => advisoryError(node))
    .map(
      node =>
        html`<${AdvisoryCheckFailed}
          key=${node.id}
          name=${node.name}
          error=${advisoryError(node)}
        />`
    )}`;

/**
 * The nodes with nothing to update and nothing left unchecked, named in one
 * line under the ones that have something.
 *
 * @param {{ nodes: any[] }} props - The nodes with nothing to update
 * @returns {Markup} The line, or nothing
 */
const UpToDateLine = ({ nodes }) => {
  const sure = nodes.filter(certain);

  return sure.length > 0
    ? html`<p class="muted small">
        Up to date: ${sure.map(node => node.name).join(', ')}.
      </p>`
    : null;
};

/**
 * What the page shows when no node has anything to update: when they last
 * looked, and where every installed version is. Only when every component
 * could be checked is it everything up to date.
 *
 * @param {{ nodes: any[] }} props - The rows of GET /updates, all checked
 * @returns {Markup} The card
 */
const AllCurrent = ({ nodes }) => {
  const oldest = Math.min(...nodes.map(node => node.report.checkedAt));
  const sure = nodes.every(certain);

  return html`<${Card}>
    <${Empty} title=${sure ? 'Everything is up to date' : 'Nothing to update'}>
      <p class="muted small">
        Checked <${Time} at=${oldest} /> on
        ${nodes.length === 1 ? 'the only node' : `all ${nodes.length} nodes`}.
        Each node's installed versions are under Info on the
        <a href=${href('/nodes')}>Nodes</a> page.
      </p>
      <${UncheckedLine} nodes=${nodes} where=${html`<${WhereWhy} />`} />
      <${AdvisoryFailedLines} nodes=${nodes} />
    <//>
  <//>`;
};

/**
 * Every node with something to update, then the nodes that are up to date
 * and what could not be checked; or, when none has anything, since when all
 * are.
 *
 * @param {{ due: any[], current: any[], nodes: any[], reload: () => Promise<void> }}
 * props - The nodes with and without something to update, all of them, and
 * a reload
 * @returns {Markup} The cards
 */
const AllUpdates = ({ due, current, nodes, reload }) =>
  due.length === 0
    ? html`<${AllCurrent} nodes=${nodes} />`
    : html`${due.map(
          node =>
            html`<${NodeUpdatesCard}
              key=${node.id}
              node=${node}
              reload=${reload}
            />`
        )} <${UpToDateLine} nodes=${current} />
        <${UncheckedLine} nodes=${current} where=${html`<${WhereWhy} />`} />
        <${AdvisoryFailedLines} nodes=${current} />`;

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
      ${
        nodes.length > 0
          ? html`<${ActionButton}
              onClick=${() => checkAll(nodes, updates.reload)}
              ><${Icon} name="refresh" />Check all now<//
            >`
          : null
      }
    <//>
    <${ErrorNotice} error=${updates.error} retry=${updates.reload} />
    <${Loaded}
      loading=${updates.loading}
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
    <//>
    <${CliHint} cli="vespiary updates ls" />`;
};
