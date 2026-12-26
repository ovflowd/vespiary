import { SearchField } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { Marketplace, changeFilter } from '../../components/marketplace.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { Activity } from './activity.mjs';
import { listing } from './catalogue-detail.mjs';
import { modelListing } from './families.mjs';
import {
  Installed,
  path,
  installedAgents,
  inventoryNodes,
  runnerCards,
} from './installed-tools.mjs';
import { listings } from './listings.mjs';
import { useModelInventory } from './models.mjs';
import { useIntegrations } from './overview.mjs';
import { CATEGORIES } from './sections.mjs';
import { Sources } from './sources.mjs';

/**
 * @typedef {{id: string; kind: string; label: string; installed: string | null;
 * latest: string | null; state: string}} UpdateItem
 */
/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { Listing } from '../../lib/marketplace.mjs' */
/** @import { CatalogueModel } from './models.mjs' */
/** @import { KindInfo } from '../../lib/integration-kinds.mjs' */
/**
 * @typedef {{nodes: {id: string; name: string; report?: {items:
 * UpdateItem[]}}[]}} UpdateReport
 */

/**
 * @param {Record<string,string>} labels - Choices
 * @returns {{ value: string; label: string }[]} Select options with their
 * values and labels
 */
const options = labels =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

/**
 * @param {{nodes:any[],activity:boolean}} props - Scope
 * @returns {Markup} Inventory search and filter controls
 */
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
  return html`<div class="row filters control-row">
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
              ${
                nodes.length
                  ? html`<${SelectField}
                      label="Node scope"
                      value=${query.get('node') ?? ''}
                      options=${[{ value: '', label: 'All nodes' }, { value: 'global', label: 'Installation' }, ...nodes.map(({ node }) => ({ value: node.id, label: node.name }))]}
                      onChange=${changeFilter('node')}
                    />`
                  : null
              }`
      }
    </div>
    <${FilterChips}
      label="Kind"
      value=${query.get('category') ?? ''}
      chips=${options({ '': 'All', ...CATEGORIES })}
      onChange=${changeFilter('category')}
    />`;
};

/** Share health data across the tabs and installed inventory.
 * @returns {{
 * list: ReturnType<typeof useIntegrations>;
 * reports: Resource<UpdateReport> & {replace: (value: UpdateReport) => void
 * }}} The catalog inventory and installation-report resources
 */
export function useInventory() {
  const list = useIntegrations(null);
  const reports = useResource(signal => api.get('/updates', { signal }), [], {
    events: ['node.*'],
  });
  return { list, reports };
}

/**
 * @param {ReturnType<typeof useInventory> & {marketplace:boolean}} props - Inventory and selected view
 * @returns {Markup} Inventory or marketplace content with loading and error
 * feedback
 */
export function Store({ marketplace, list, reports }) {
  const owner = isAdmin();
  const query = location.value.query;

  const catalog = useResource(
    signal =>
      owner ? api.get('/mcp-servers', { signal }) : Promise.resolve({}),
    [owner]
  );
  const { answer: models, nodes } = useModelInventory();
  const { families, kinds } = useOffers(marketplace);
  const data = catalog.data ?? {};
  const items = list.data?.integrations ?? [];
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
    ${[catalog, models, kinds, families].map(resource => (resource.error ? html`<${ErrorNotice} error=${resource.error} retry=${resource.reload} />` : null))}
    ${owner ? html`<${Sources} data=${data} reload=${reload} visible=${Boolean(marketplace)} />` : null}
    ${
      marketplace
        ? html`<${Marketplace}
            path=${path}
            categories=${CATEGORIES}
            items=${offers}
            loading=${kinds.loading || families.loading || catalog.loading}
          /> `
        : html`<${Inventory}
            ...${{ owner, query, nodes, data, list, pins, items, reports, models, catalog }}
          />`
    }
  </div>`;
}

/**
 * @param {any} input - Catalogue responses
 * @returns {Listing[]} Available tools interleaved by source group
 */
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

/**
 * @param {boolean} [marketplace] - Load discovery metadata
 * @returns {{
 * families: Resource<{models?: CatalogueModel[]; refreshedAt?: string}>;
 * kinds: Resource<{kinds?: KindInfo[]
 * }>}} The model family and integration kind resources
 */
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

/**
 * @param {any} props - Inventory and owner controls
 * @returns {Markup} The installed inventory or its activity feed
 */
function Inventory({
  owner,
  query,
  nodes,
  data,
  list,
  pins,
  items,
  reports,
  models,
  catalog,
}) {
  const activity = owner && query.get('view') === 'activity';

  const pools = useResource(
    signal => (owner ? api.get('/runners', { signal }) : Promise.resolve({})),
    [owner]
  );
  const updates = reports.data?.nodes ?? [];
  const known = inventoryNodes(nodes, updates);
  const tools = [
    ...installedAgents(updates),
    ...runnerCards(pools.data?.pools ?? [], known),
  ];
  const resources = [models, catalog, reports, pools];
  const loading = resources.some(resource => resource.loading);
  const failed =
    resources.some(resource => resource.error) || Boolean(list.error);
  return html`${owner ? html`<${FilterChips} label="Installed view" chips=${options({ '': 'Inventory', activity: 'Activity' })} value=${activity ? 'activity' : ''} onChange=${changeFilter('view')} />` : null}
    <${ErrorNotice} error=${reports.error} retry=${reports.reload} />
    <${ErrorNotice} error=${pools.error} retry=${pools.reload} />
    <${Controls} nodes=${known} activity=${activity} />
    ${
      activity
        ? html`<${Activity}
            category=${query.get('category')}
            q=${query.get('q') ?? ''}
            onReset=${() => setQuery({ category: null, q: null })}
            receipts=${data.history ?? []}
          />`
        : html`${loading ? html`<${SkeletonCard} label="Loading installed tools" />` : null}
            <${Installed}
              tools=${tools}
              nodes=${nodes}
              list=${list}
              pins=${pins}
              items=${items}
              loading=${loading}
              failed=${failed}
            />`
    } `;
}
