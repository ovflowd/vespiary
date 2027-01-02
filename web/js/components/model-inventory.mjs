import { ago, bytes, plural } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { nodeNames } from '../lib/node-names.mjs';
import { ActionMenu } from './action-menu.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import {
  NodeSummary,
  PullProgress,
  nodeLabels,
  RUNTIME_LABELS,
} from './model-catalogue.mjs';
import { ActionsCell } from './row-actions.mjs';
import { RowCards } from './row-cards.mjs';
import { SplitButton } from './split-button.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';
import { ACTIONS_COLUMN } from './ui/data-table.mjs';
import { Empty } from './ui/empty.mjs';
import { UnreachableNodes } from './unreachable-nodes.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @typedef {{runtime:string,name:string,copies:{entry:any,model:any}[]}} InventoryRow */
/** @typedef {(action:string,row:InventoryRow)=>unknown} Choose */

/**
 * Keep each installation's metadata even when tags match across nodes.
 * @param {any[]} nodes - Node reports
 * @returns {InventoryRow[]} One row per runtime and tag
 */
export const inventoryRows = nodes => {
  /** @type {Map<string,InventoryRow>} */
  const rows = new Map();
  for (const entry of nodes) {
    for (const { runtime, models } of entry.runtimes) {
      for (const model of models) {
        const key = `${runtime}:${model.name}`;
        /** @type {InventoryRow} */
        const row = rows.get(key) ?? { runtime, name: model.name, copies: [] };
        row.copies.push({ entry, model });
        rows.set(key, row);
      }
    }
  }
  return [...rows.values()];
};

/**
 * @param {{row:InventoryRow,admin:boolean,choose:Choose}} props - Available actions
 * @returns {Markup} Default action and menus
 */
const ModelActions = ({ row, admin, choose }) => {
  /**
   * @param {string} action - Menu choice
   * @param {string} [icon] - Its icon
   * @param {boolean} [danger] - Whether it deletes
   * @returns {Markup} Markup for the action button.
   */
  const option = (action, icon, danger) =>
    html`<${ActionButton}
      class=${classes('small ghost', danger && 'danger')}
      onClick=${() => choose(action, row)}
      >${icon && html`<${Icon} name=${icon} />`}${action}<//
    >`;
  return html`<${ActionsCell}>
    ${
      admin &&
      html`<${SplitButton}
        small
        iconOnly
        label=${`Use for swarm: ${row.name}`}
        menuLabel=${`Use options for ${row.name}`}
        onClick=${() => choose('Use for swarm', row)}
        menu=${['Use for swarm', 'Use for orchestrator', 'Use for a project'].map(use => option(use))}
        ><${Icon} name="check"
      /><//>`
    }
    <${ActionMenu} label=${`More actions for ${row.name}`}>
      ${option('Details', 'info')}
      ${admin && option('Pull to another node…', 'download')}
      ${
        admin &&
        row.runtime === 'ollama' &&
        option('Remove from a node…', 'trash', true)
      }
    <//>
  <//>`;
};

/**
 * @param {{row:InventoryRow,admin:boolean,choose:Choose,label:ReturnType<typeof nodeLabels>}} props - Grouped installations and what to call their nodes
 * @returns {Markup} A model with its most recent use across nodes
 */
const ModelRow = ({ row, admin, choose, label }) => {
  const { runtime, name, copies } = row;
  const last = Math.max(...copies.map(({ model }) => model.lastUsedAt ?? 0));
  const sizes = [...new Set(copies.map(({ model }) => bytes(model.sizeBytes)))];
  return html`<tr>
    <th scope="row">
      <span class="with-icon"
        ><${IntegrationIcon} kind=${runtime} group=${runtime} size="small" />
        <${TruncatedText} text=${name}><code>${name}</code><//>
        ${copies.some(({ model }) => model.loaded) && html`<${Badge} tone="info">In memory<//>`}</span
      >
    </th>
    <td data-label="Runtime">${RUNTIME_LABELS[runtime] ?? runtime}</td>
    <td data-label="Size" class="nowrap">
      ${sizes.length === 1 ? sizes[0] : 'Varies'}
    </td>
    <td data-label="Installed on">
      <${NodeSummary}
        label=${copies.length === 1 ? label(copies[0].entry.node) : plural(copies.length, 'node')}
      >
        ${copies.map(({ entry, model }) => html`<li key=${entry.node.id}><${Badge} plain detail=${`${bytes(model.sizeBytes)} · Pulled ${ago(model.modifiedAt)}`}>${label(entry.node)}<//></li>`)}
      <//>
    </td>
    <td data-label="Last used" class="nowrap">${last ? ago(last) : 'never'}</td>
    <${ModelActions} ...${{ row, admin, choose }} />
  </tr>`;
};

/**
 * @param {{nodes:any[],nodeId:string,select:(id:string)=>void,admin:boolean,choose:Choose,install:()=>void}} props - Fleet and selection
 * @returns {Markup} Installed models and transfer status
 */
export const InstalledModels = ({
  nodes,
  nodeId,
  select,
  admin,
  choose,
  install,
}) => {
  const visible = nodes.filter(entry => !nodeId || entry.node.id === nodeId);
  const label = nodeLabels(nodes);
  const rows = inventoryRows(visible);
  const empty = nodes.filter(
    entry =>
      !entry.error &&
      !entry.runtimes.some((/** @type {any} */ r) => r.models.length)
  );
  const add =
    admin &&
    html`<button type="button" class="small" onClick=${install}>
      Install on…
    </button>`;
  return html`<section class="stack" aria-label="Installed models">
    <${FilterChips}
      label="Nodes"
      value=${nodeId}
      onChange=${select}
      chips=${[{ value: '', label: 'All nodes' }, ...nodes.map(({ node }) => ({ value: node.id, label: label(node) }))]}
    />
    <${UnreachableNodes} entries=${visible} />
    ${nodes.flatMap(entry => entry.pulls.map((/** @type {any} */ pull) => html`<div><strong>${label(entry.node)}</strong><${PullProgress} pull=${pull} /></div>`))}
    ${
      rows.length
        ? html`<${RowCards}
            card
            caption="Installed models"
            columns=${['Model', 'Runtime', 'Size', 'Installed on', 'Last used', ACTIONS_COLUMN]}
          >
            ${rows.map(row => html`<${ModelRow} key=${`${row.runtime}:${row.name}`} ...${{ row, admin, choose, label }} />`)}
          <//>`
        : html`<${Card}
            ><${Empty}
              title=${nodes.length ? 'No installed models' : 'No node runs agents'}
              >${empty.length > 0 && add}<//
            ><//
          >`
    }
    ${
      rows.length > 0 &&
      empty.length > 0 &&
      html`<div class="row muted small">
        No local models on ${nodeNames(empty.map(entry => entry.node.name))}
        ${add}
      </div>`
    }
  </section>`;
};
