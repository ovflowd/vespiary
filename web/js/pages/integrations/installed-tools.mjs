import { Results } from '../../components/marketplace.mjs';
import {
  PullProgress,
  RUNTIME_LABELS,
} from '../../components/model-catalogue.mjs';
import { Empty } from '../../components/ui.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { nodeNames } from '../../lib/node-names.mjs';
import { releaseOrder } from '../../lib/release-notes.mjs';
import { href, location, navigate } from '../../lib/router.mjs';
import { IntegrationsList } from './overview.mjs';
import { CATEGORIES, GROUP_TITLES } from './sections.mjs';

export const path = '/integrations/marketplace';
/** One row per program and node, as the node filter needs them.
 * @param {any[]} reports - Update reports from every node */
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
        place: node.name,
        status: 'ok',
        update: item.state === 'outdated',
        version: item.installed,
        latest: item.state === 'outdated' ? item.latest : undefined,
        tags: [],
      }))
  );
}

/**
 * One card per program, with a line for each version and the nodes that have
 * it, those with an update first.
 *
 * @param {ReturnType<typeof installedAgents>} rows - A program on a node each
 * @returns {import('../../lib/marketplace.mjs').Listing[]} The cards
 */
export const programCards = rows =>
  Object.values(Object.groupBy(rows, row => row.id)).flatMap(copies => {
    const [first] = copies ?? [];
    if (!copies || !first) {
      return [];
    }
    const versions = Object.groupBy(copies, copy =>
      JSON.stringify([copy.version, copy.latest])
    );
    const outdated = copies.some(copy => copy.latest);
    const lines = Object.values(versions)
      .flatMap(same => (same?.[0] ? [{ ...same[0], same }] : []))
      .toSorted((a, b) => Number(!a.latest) - Number(!b.latest))
      .map(({ version, latest, same }) =>
        [
          `${nodeNames(same.map((/** @type {any} */ copy) => copy.place))}: ${version}`,
          latest && `update to ${latest}`,
        ]
          .filter(Boolean)
          .join(', ')
      );
    return [
      {
        ...first,
        node: undefined,
        lines,
        badge: outdated ? 'Update available' : undefined,
        meta: '',
        count: copies.length,
        recent: 0,
        destination: outdated ? '/updates' : '/integrations/agents',
      },
    ];
  });

/** GitHub pools already have full integration cards.
 * @param {any[]} pools - Configured runner pools
 * @param {any[]} [nodes] - Nodes with their names */
export function runnerCards(pools, nodes = []) {
  const names = new Map(nodes.map(({ node }) => [node.id, node.name]));
  return pools
    .filter(pool => pool.kind !== 'github')
    .map(pool => ({
      id: pool.id,
      name: pool.name,
      icon: pool.kind,
      category: 'ci',
      node: pool.nodeId,
      status: pool.enabled === false ? 'disabled' : 'ok',
      description: names.get(pool.nodeId) ?? 'Unknown node',
      tags: [],
      meta: sentenceCase(String(pool.status?.state ?? pool.desired ?? '')),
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
        row.place,
        row.version,
        row.meta,
        row.lines,
        row.tags,
        row.publisher,
      ]
        .join(' ')
        .toLowerCase()
        .includes(word)
    );
}

/** @param {URLSearchParams} query - Current inventory filters */
function installedEmpty(query) {
  const category = query.get('category');
  const target =
    category && Object.hasOwn(CATEGORIES, category)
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
        place: node.name,
        status: 'ok',
        tags: [],
        loaded: Boolean(model.loaded),
        description: RUNTIME_LABELS[runtime.runtime] ?? runtime.runtime,
        destination: '/integrations/models',
      }))
    )
  );
}

/** One card per model, with the nodes that have it.
 * @param {ReturnType<typeof inventory>} rows - A model on a node each */
const modelCards = rows =>
  Object.values(
    Object.groupBy(rows, (/** @type {any} */ row) => `${row.icon} ${row.id}`)
  ).flatMap(copies => {
    const [first] = copies ?? [];
    return first
      ? [
          {
            ...first,
            description: undefined,
            lines: [
              `${first.description} on ${nodeNames((copies ?? []).map(copy => copy.place))}`,
            ],
            meta: copies?.some(copy => copy.loaded) ? 'In memory' : '',
          },
        ]
      : [];
  });

/** What a section of the page is called where the filter's word is not enough. */
const SECTION_TITLES = /** @type {Record<string, string>} */ ({
  ...CATEGORIES,
  agent: 'Agent programs',
  ci: 'Runner pools',
});

/**
 * The cards of one section.
 * @param {string} key - Its category
 * @param {any[]} rows - What the filters leave
 */
const sectionCards = (key, rows) => {
  if (key === 'agent') {
    return programCards(rows);
  }
  return key === 'models' ? modelCards(rows) : rows;
};

/** @param {{rows:any[],query:URLSearchParams}} props - What the filters leave and the filters */
const Sections = ({ rows, query }) =>
  Object.entries(SECTION_TITLES).map(([key, title]) => {
    const own = rows.filter(row => row.category === key);
    return own.length
      ? html`<section
          class="stack integration-group"
          key=${key}
          aria-label=${title}
        >
          <h2>${title}</h2>
          <${Results}
            items=${sectionCards(key, own)}
            path=${path}
            query=${query}
          />
        </section>`
      : null;
  });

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
  return html`<div class="stack installed">
    <${Unreachable} entries=${unreachable} />
    ${empty && ready && filtered && !unreachable.length ? installedEmpty(query) : null}
    ${
      transfers.length
        ? html`<section class="stack integration-group">
            <h2>Model transfers</h2>
            ${transfers}
          </section>`
        : null
    }
    <${Sections} rows=${extra} query=${query} />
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
        badge: update ? 'Update available' : undefined,
        lines: [
          [row.version, row.entry.approved ? 'Approved' : 'Pending approval']
            .filter(Boolean)
            .join(' · '),
        ],
        meta: '',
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

/** Offline nodes share one line. Any other reason says its node's name.
 * @param {{entries:any[]}} props - Nodes that gave no answer */
function Unreachable({ entries }) {
  const { offline = [], other = [] } = Object.groupBy(
    entries,
    ({ node, error }) =>
      error.startsWith(`${node.name} is offline`) ? 'offline' : 'other'
  );
  return html`${
    offline.length > 0 &&
    html`<p class="muted">
      ${`${nodeNames(offline.map(({ node }) => node.name))} ${offline.length === 1 ? 'is' : 'are'} offline.`}
    </p>`
  }
  ${other.map(({ node, error }) => html`<p key=${node.id} class="muted">${node.name} · ${error}</p>`)}`;
}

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
              <strong>${node.name}</strong>
              <${PullProgress} pull=${pull} />
            </div>`
        )
    );
}
