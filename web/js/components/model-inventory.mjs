import { ago, bytes, plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import {
  PullProgress,
  modelNodeLabel,
  RUNTIME_LABELS,
} from './model-catalogue.mjs';
import { ActionsCell } from './row-actions.mjs';
import { Toggletip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { ACTIONS_COLUMN, Badge, DataTable, Empty } from './ui.mjs';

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
  /** @param {string} action - Menu choice */
  const option = action =>
    html`<${ActionButton}
      class="small ghost"
      onClick=${() => choose(action, row)}
      >${action}<//
    >`;
  return html`<${ActionsCell}>
    ${
      admin &&
      html`<div class="model-use">
        <${ActionButton}
          class="small primary"
          label=${`Use for swarm: ${row.name}`}
          onClick=${() => choose('Use for swarm', row)}
          >Use<//
        >
        <${Toggletip}
          label=${`Use options for ${row.name}`}
          triggerClass="small icon primary"
          class="inventory-menu"
          closeOnSelect
          icon=${html`<${Icon} name="down" />`}
        >
          ${['Use for swarm', 'Use for orchestrator', 'Use for a project'].map(option)}
        <//>
      </div>`
    }
    <${Toggletip}
      label=${`More actions for ${row.name}`}
      class="inventory-menu"
      closeOnSelect
      icon=${html`<${Icon} name="more" />`}
    >
      ${admin && row.runtime === 'ollama' && option('Remove from a node…')}
      ${admin && option('Pull to another node…')} ${option('Details')}
    <//><//
  >`;
};

/**
 * @param {{row:InventoryRow,admin:boolean,choose:Choose}} props - Grouped installations
 * @returns {Markup} A model with its most recent use across nodes
 */
const ModelRow = ({ row, admin, choose }) => {
  const { runtime, name, copies } = row;
  const last = Math.max(...copies.map(({ model }) => model.lastUsedAt ?? 0));
  const sizes = [...new Set(copies.map(({ model }) => bytes(model.sizeBytes)))];
  const family = name.split('/').pop()?.split(':')[0];
  return html`<tr>
    <td>
      <div class="inventory-name">
        <${IntegrationIcon} kind=${runtime} group=${runtime} />
        <${TruncatedText} text=${name}><code>${name}</code><//>
        <${Badge} plain>${family}<//>
        ${copies.some(({ model }) => model.loaded) && html`<${Badge} tone="info">in memory<//>`}
      </div>
    </td>
    <td>${RUNTIME_LABELS[runtime] ?? runtime}</td>
    <td class="num">${sizes.length === 1 ? sizes[0] : 'Varies'}</td>
    <td>
      <div class="model-nodes">
        ${copies.length > 1 && html`<strong>${plural(copies.length, 'node')}</strong>`}
        ${copies.map(({ entry, model }) => html`<${Badge} plain detail=${`${bytes(model.sizeBytes)} · Pulled ${ago(model.modifiedAt)}`}>${modelNodeLabel(entry.node)}<//>`)}
      </div>
    </td>
    <td>${last ? ago(last) : 'never'}</td>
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
  const rows = inventoryRows(visible);
  const empty = nodes.filter(
    entry =>
      !entry.error &&
      !entry.runtimes.some((/** @type {any} */ r) => r.models.length)
  );
  return html`<section class="stack" aria-label="Installed models">
    <${FilterChips}
      label="Nodes"
      value=${nodeId}
      onChange=${select}
      chips=${[{ value: '', label: 'All nodes' }, ...nodes.map(({ node }) => ({ value: node.id, label: modelNodeLabel(node) }))]}
    />
    ${visible.map(entry => (entry.error ? html`<p class="muted">${modelNodeLabel(entry.node)} · ${entry.error}</p>` : entry.pulls.map((/** @type {any} */ pull) => html`<div><strong>${modelNodeLabel(entry.node)}</strong><${PullProgress} pull=${pull} /></div>`)))}
    ${
      rows.length
        ? html`<${DataTable}
            class="table-wrap model-inventory"
            caption="Installed models"
            columns=${['Model', 'Runtime', { label: 'Size', class: 'num' }, 'Where installed', 'Last used', ACTIONS_COLUMN]}
          >
            ${rows.map(row => html`<${ModelRow} key=${`${row.runtime}:${row.name}`} ...${{ row, admin, choose }} />`)}
          <//>`
        : html`<${Empty}
            title=${nodes.length ? 'No installed models' : 'No node runs agents'}
          />`
    }
    ${
      empty.length > 0 &&
      html`<div class="row muted small">
        No local models on ${empty.map(entry => entry.node.name).join(', ')}
        ${admin && html`<button type="button" class="small" onClick=${install}>Install on…</button>`}
      </div>`
    }
  </section>`;
};
