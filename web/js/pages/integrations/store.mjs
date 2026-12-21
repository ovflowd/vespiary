import { SearchField, SelectField } from '../../components/fields.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import {
  Marketplace,
  Results,
  changeFilter,
} from '../../components/marketplace.mjs';
import { ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href, location, navigate } from '../../lib/router.mjs';
import { Activity } from './activity.mjs';
import { listing } from './catalogue-detail.mjs';
import { modelListing } from './families.mjs';
import {
  installedAgents,
  inventoryNodes,
  runnerCards,
} from './installed-tools.mjs';
import { listings } from './listings.mjs';
import { IntegrationsList, useIntegrations } from './overview.mjs';
import { GROUP_TITLES } from './sections.mjs';
import { Sources } from './sources.mjs';

const path = '/integrations/marketplace';
const categories = {
  models: 'Models',
  ...GROUP_TITLES,
  ci: 'Runners',
  servers: 'MCP servers',
  skills: 'Skills',
};
/** @param {Record<string,string>} labels - Choices */
const options = labels =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

/** @param {{nodes:any[],activity:boolean}} props - Scope */
export const Controls = ({ nodes, activity }) => {
  const { query } = location.value;
  const status = {
    '': 'All statuses',
    ok: 'Ready',
    untested: 'Untested',
    disabled: 'Disabled',
    failing: 'Failing',
    needs_setup: 'Needs setup',
    needs_pairing: 'Needs pairing',
    pending: 'Pending approval',
    update: 'Update available',
  };
  return html`<div class="row filters">
      <${SearchField}
        label="Search"
        value=${query.get('q') ?? ''}
        onChange=${changeFilter('q')}
        maxLength=${200}
      />
      ${
        activity
          ? null
          : html`<${SelectField}
                label="Status"
                value=${query.get('status') ?? ''}
                options=${options(status)}
                onChange=${changeFilter('status')}
              />
              <${SelectField}
                label="Node scope"
                value=${query.get('node') ?? ''}
                options=${[{ value: '', label: 'All nodes' }, { value: 'global', label: 'Installation' }, ...nodes.map(({ node }) => ({ value: node.id, label: node.name }))]}
                onChange=${changeFilter('node')}
              /> `
      }
    </div>
    <${FilterChips}
      label="Kind"
      value=${query.get('category') ?? ''}
      chips=${options({ '': 'All', ...categories })}
      onChange=${changeFilter('category')}
    />`;
};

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
        meta: [model.detail, model.loaded ? 'In memory' : 'Installed']
          .filter(Boolean)
          .join(' · '),
        destination: '/integrations/models',
      }))
    )
  );
}

/** @param {{nodes:any[],pins:any[],list:any,items:any[],tools?:any[]}} props - Installed data */
export function Installed({ nodes, pins, list, items, tools = [] }) {
  const { query } = location.value;
  const status = query.get('status');
  const node = query.get('node');
  const category = query.get('category');
  const words = (query.get('q') ?? '').trim().toLowerCase().split(/\s+/);
  /** @param {any} row - Connection or pin */
  const matches = row =>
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
  const connections = items.filter(matches);
  const extra = [...inventory(nodes), ...installedPins(pins), ...tools].filter(
    matches
  );
  return html`<div class="stack">
    ${!connections.length && !extra.length && !list.loading ? html`<p>No matching installations. <a href=${href(path)}>Browse Marketplace</a></p>` : null}
    ${Object.entries(categories).map(([key, title]) => {
      const rows = extra.filter(row => row.category === key);
      return rows.length
        ? html`<section class="stack">
            <h2>${title}</h2>
            <${Results} items=${rows} path=${path} query=${query} />
          </section>`
        : null;
    })}
    <${IntegrationsList}
      items=${connections}
      list=${list}
      onConnect=${(/** @type {string} */ group) => navigate(`${path}?category=${group}`)}
    />
  </div>`;
}

/** Share health data across the overview, tabs and installed inventory. */
export function useInventory() {
  const list = useIntegrations(null);
  const reports = useResource(signal => api.get('/updates', { signal }), [], {
    events: ['node.*'],
  });
  return { list, reports };
}

/** @param {ReturnType<typeof useInventory> & {marketplace:boolean,onChange:(id:string)=>void}} props - Inventory and selected view */
export function Store({ marketplace, list, reports, onChange }) {
  const owner = isAdmin();
  const query = location.value.query;

  const catalog = useResource(
    signal =>
      owner ? api.get('/mcp-servers', { signal }) : Promise.resolve({}),
    [owner]
  );
  const models = useResource(signal => api.get('/models', { signal }), []);
  const { families, kinds } = useOffers(marketplace);
  const data = catalog.data ?? {};
  const items = list.data?.integrations ?? [];
  const nodes = models.data?.nodes ?? [];
  const pins = owner ? listings(data) : [];
  /** Keep discovery in sync when a disabled model source returns. */
  const reload = async () => {
    await catalog.reload();
    await families.reload();
  };
  const offers = available({
    kinds,
    items,
    nodes,
    query,
    families,
    data,
    pins,
  });
  return html`<div class="stack">
    <div class="store-switch">
      <${FilterChips}
        label="Marketplace view"
        value=${marketplace ? 'marketplace' : 'installed'}
        onChange=${onChange}
        chips=${options({ installed: 'Installed', marketplace: 'Marketplace' })}
      />
    </div>
    ${[catalog, models, kinds, families].map(resource => (resource.error ? html`<${ErrorNotice} error=${resource.error} retry=${resource.reload} />` : null))}
    ${owner ? html`<${Sources} data=${data} reload=${reload} visible=${Boolean(marketplace)} />` : null}
    ${
      marketplace
        ? html`<${Marketplace}
            path=${path}
            categories=${categories}
            items=${offers}
            loading=${kinds.loading || families.loading || catalog.loading}
          /> `
        : html`<${Inventory}
            ...${{ owner, query, nodes, data, list, pins, items, reports }}
          />`
    }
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
          other.version.localeCompare(row.version, 'en', { numeric: true }) > 0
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
/** @param {any} input - Catalogue responses */
function available({ kinds, items, nodes, query, families, data, pins }) {
  const entries = (kinds.data?.kinds ?? []).map((/** @type {any} */ kind) => {
    const connections = items.filter(
      (/** @type {any} */ item) =>
        item.kind === kind.kind && item.group === kind.group
    );
    return {
      ...listing(kind, connections, connections.length),
      path: '/integrations/catalogue',
    };
  });
  const selected =
    nodes.find(
      (/** @type {any} */ entry) => entry.node.id === query.get('node')
    ) ?? nodes[0];
  const downloads = (families.data?.models ?? [])
    .filter(
      (/** @type {any} */ model) => data.sources?.[model.runtime] !== false
    )
    .map((/** @type {any} */ model) => ({
      ...modelListing(model, nodes, selected),
      category: 'models',
      downloads: undefined,
      path: '/integrations/models',
    }));
  const groups = [entries, pins, downloads];
  return Array.from(
    { length: Math.max(...groups.map(group => group.length)) },
    (_, index) => groups.flatMap(group => group.slice(index, index + 1))
  ).flat();
}

/** @param {boolean} [marketplace] - Load discovery metadata */
function useOffers(marketplace) {
  const families = useResource(
    signal =>
      marketplace
        ? api.get('/models/catalogue', { signal })
        : Promise.resolve({}),
    [marketplace]
  );
  const kinds = useResource(
    signal =>
      marketplace
        ? api.get('/integrations/kinds', { signal })
        : Promise.resolve({}),
    [marketplace]
  );
  return { families, kinds };
}

/** @param {any} props - Inventory and owner controls */
function Inventory({ owner, query, nodes, data, list, pins, items, reports }) {
  const activity = owner && query.get('view') === 'activity';

  const pools = useResource(
    signal => (owner ? api.get('/runners', { signal }) : Promise.resolve({})),
    [owner]
  );
  const updates = reports.data?.nodes ?? [];
  const tools = [
    ...installedAgents(updates),
    ...runnerCards(pools.data?.pools ?? []),
  ];
  return html`${owner ? html`<${FilterChips} label="Installed view" chips=${options({ '': 'Inventory', activity: 'Activity' })} value=${activity ? 'activity' : ''} onChange=${changeFilter('view')} />` : null}
    <${ErrorNotice} error=${reports.error} retry=${reports.reload} />
    <${ErrorNotice} error=${pools.error} retry=${pools.reload} />
    <${Controls} nodes=${inventoryNodes(nodes, updates)} activity=${activity} />
    ${activity ? html`<${Activity} category=${query.get('category')} q=${query.get('q') ?? ''} receipts=${data.history ?? []} />` : html`<${Installed} tools=${tools} nodes=${nodes} list=${list} pins=${pins} items=${items} />`} `;
}
