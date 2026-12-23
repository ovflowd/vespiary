import { Results } from '../../components/marketplace.mjs';
import {
  modelNodeLabel,
  PullProgress,
  RUNTIME_LABELS,
} from '../../components/model-catalogue.mjs';
import { Empty } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';
import { releaseOrder } from '../../lib/release-notes.mjs';
import { href, location, navigate } from '../../lib/router.mjs';
import { IntegrationsList } from './overview.mjs';
import { GROUP_TITLES } from './sections.mjs';

export const path = '/integrations/marketplace';
export const categories = {
  models: 'Models',
  ...GROUP_TITLES,
  ci: 'Runners',
  servers: 'MCP servers',
  skills: 'Skills',
};
/** @param {any[]} reports - Update reports from every node */
export function installedAgents(reports) {
  return reports.flatMap(node =>
    (node.report?.items ?? [])
      .filter(
        (/** @type {any} */ item) => item.kind === 'agent' && item.installed
      )
      .map((/** @type {any} */ item) => ({
        id: item.id,
        name: item.label,
        icon: item.id.slice(6),
        category: 'agent',
        node: node.id,
        status: 'ok',
        update: item.state === 'outdated',
        description: node.name,
        selectionScope: node.name,
        tags: ['Agent CLI'],
        meta:
          item.state === 'outdated'
            ? `${item.installed} → ${item.latest} · Update available`
            : item.installed,
        destination:
          item.state === 'outdated' ? '/updates' : '/integrations/agents',
      }))
  );
}

/** GitHub pools already have full integration cards.
 * @param {any[]} pools - Configured runner pools */
export function runnerCards(pools) {
  return pools
    .filter(pool => pool.kind !== 'github')
    .map(pool => ({
      id: pool.id,
      name: pool.name,
      icon: pool.kind,
      category: 'ci',
      node: pool.nodeId,
      status: pool.enabled === false ? 'disabled' : 'ok',
      description: pool.nodeId,
      tags: [pool.kind],
      meta: pool.status?.state ?? pool.desired,
      destination: '/integrations/runners',
    }));
}

/** @param {any[]} nodes - Runtime nodes
 * @param {any[]} reports - Update nodes */
export function inventoryNodes(nodes, reports) {
  const all = new Map(reports.map(node => [node.id, { node }]));
  for (const entry of nodes) {
    all.set(entry.node.id, entry);
  }
  return [...all.values()];
}

/** @param {URLSearchParams} query - Current inventory filters */
function installedFilter(query) {
  const status = query.get('status');
  const node = query.get('node');
  const category = query.get('category');
  const words = (query.get('q') ?? '').trim().toLowerCase().split(/\s+/);
  /** @param {any} row - Connection or pin */
  return row =>
    (!node || (row.node ?? row.nodeId ?? 'global') === node) &&
    (!category || category === (row.category ?? row.group)) &&
    (!status || status === row.status || (status === 'update' && row.update)) &&
    words.every(word =>
      [
        row.name,
        row.kind,
        row.detail,
        row.description,
        row.meta,
        row.tags,
        row.publisher,
      ]
        .join(' ')
        .toLowerCase()
        .includes(word)
    );
}

/** @param {URLSearchParams} query - Current inventory filters
 * @param {boolean} filtered - Whether filters restrict the inventory */
function installedEmpty(query, filtered) {
  if (!filtered) {
    return html`<${Empty} title="Nothing installed yet"
      ><a href=${href(path)}>Browse Marketplace</a><//
    >`;
  }
  const category = query.get('category');
  const target =
    category && Object.hasOwn(categories, category)
      ? `${path}?category=${category}`
      : path;
  return html`<${Empty} title="No matching installations">
    <span class="row">
      <a href=${href(target)}>Connect</a>
      <a href=${href('/integrations/installed')}>Clear filters</a>
    </span>
  <//>`;
}

/** @param {any[]} nodes - Runtime inventory */
function inventory(nodes) {
  return nodes.flatMap(({ node, runtimes }) =>
    runtimes.flatMap((/** @type {any} */ runtime) =>
      runtime.models.map((/** @type {any} */ model) => ({
        id: model.name,
        icon: runtime.runtime,
        category: 'models',
        name: model.name,
        node: node.id,
        status: 'ok',
        tags: [runtime.runtime],
        description: node.name,
        selectionScope: `${node.name} · ${RUNTIME_LABELS[runtime.runtime] ?? runtime.runtime}`,
        meta: [model.detail, model.loaded ? 'In memory' : 'Installed']
          .filter(Boolean)
          .join(' · '),
        destination: '/integrations/models',
      }))
    )
  );
}

/** @param {{nodes:any[],pins:any[],list:any,items:any[],tools?:any[],loading?:boolean,failed?:boolean}} props - Installed data */
export function Installed({
  nodes,
  pins,
  list,
  items,
  tools = [],
  loading,
  failed,
}) {
  const { query } = location.value;
  const matches = installedFilter(query);
  const connections = items.filter(matches);
  const extra = [...inventory(nodes), ...installedPins(pins), ...tools].filter(
    matches
  );
  const transfers = modelTransfers(nodes, query);
  const unreachable = unreachableNodes(nodes, query);
  const ready = !failed && !loading && !list.loading && !list.error;
  const filtered = ['q', 'node', 'category', 'status'].some(key =>
    query.get(key)?.trim()
  );
  const groups = Object.keys(GROUP_TITLES).filter(
    group =>
      connections.some(item => item.group === group) ||
      (ready && !filtered && isEmptyGroup(group, extra, unreachable))
  );
  const empty = !connections.length && !extra.length && !transfers.length;
  return html`<div class="stack">
    ${unreachable.map(entry => html`<p class="muted">${modelNodeLabel(entry.node)} · ${entry.error}</p>`)}
    ${empty && ready && !unreachable.length ? installedEmpty(query, filtered) : null}
    ${
      transfers.length
        ? html`<section class="stack">
            <h2>Model transfers</h2>
            ${transfers}
          </section>`
        : null
    }
    ${Object.entries(categories).map(([key, title]) => {
      const rows = extra.filter(row => row.category === key);
      return rows.length
        ? html`<section class="stack" key=${key} aria-label=${title}>
            <${Results}
              key=${query.toString()}
              title=${title}
              items=${rows}
              path=${path}
              query=${query}
            />
          </section>`
        : null;
    })}
    <${IntegrationsList}
      groups=${groups}
      items=${connections}
      list=${list}
      onConnect=${(/** @type {string} */ group) => navigate(`${path}?category=${group}`)}
    />
  </div>`;
}

/** @param {any[]} pins - Publications */
function installedPins(pins) {
  return pins
    .filter(row => row.entry)
    .map(row => {
      const update = pins.find(
        other =>
          !other.entry &&
          other.category === row.category &&
          other.name === row.name &&
          other.hub === row.hub &&
          releaseOrder(other.version, row.version) > 0
      );
      return {
        ...row,
        update,
        status: row.entry.approved ? 'ok' : 'pending',
        meta: [
          row.version,
          row.entry.approved ? 'Approved' : 'Pending approval',
          update ? 'Update available' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      };
    });
}

/** Nodes whose models are unknown, so an empty result proves nothing.
 * @param {any[]} nodes - Runtime inventory
 * @param {URLSearchParams} query - Inventory filters */
const unreachableNodes = (nodes, query) =>
  nodes.filter(
    entry =>
      entry.error &&
      [null, '', entry.node.id].includes(query.get('node')) &&
      [null, '', 'models'].includes(query.get('category'))
  );

/** The empty agent card says there are no local models, which takes an answer
 * from every node.
 * @param {string} group - Integration group without connections
 * @param {any[]} extra - Installed models, tools and publications
 * @param {any[]} unreachable - Nodes that gave no answer */
const isEmptyGroup = (group, extra, unreachable) =>
  !(group === 'agent' && unreachable.length) &&
  !extra.some(row => row.category === group);

/** @param {any[]} nodes - Live model transfers
 * @param {URLSearchParams} query - Inventory filters */
function modelTransfers(nodes, query) {
  const category = query.get('category');
  const nodeId = query.get('node');
  const status = query.get('status');
  if ((category && category !== 'models') || status) {
    return [];
  }
  const search = (query.get('q') ?? '').trim().toLowerCase();
  return nodes
    .filter(({ node }) => !nodeId || nodeId === node.id)
    .flatMap(({ node, pulls }) =>
      (pulls ?? [])
        .filter((/** @type {any} */ pull) =>
          `${pull.model} ${node.name}`.toLowerCase().includes(search)
        )
        .map(
          (/** @type {any} */ pull) =>
            html`<div>
              <strong>${modelNodeLabel(node)}</strong>
              <${PullProgress} pull=${pull} />
            </div>`
        )
    );
}
