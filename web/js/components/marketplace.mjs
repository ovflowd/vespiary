import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  browse,
  browseParams,
  detailTab,
  detailTabs,
} from '../lib/marketplace.mjs';
import { href, location, navigate } from '../lib/router.mjs';
import { SearchField, SelectField } from './fields.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { FilterBar } from './list-controls.mjs';
import { Markdown } from './markdown.mjs';
import { catalogueHref, Results, Tags } from './market-results.mjs';
import { useRecords } from './pagination.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { Tabs, TabPanel } from './tabs.mjs';
import { Toggletip, Tooltip } from './tooltip.mjs';
import { Badge, Card, Empty, Loaded } from './ui.mjs';

/** @import {Listing} from '../lib/marketplace.mjs' */
/** @import {Markup} from '../types.d.ts' */

export { catalogueHref, Results };

/**
 * Update a filter without losing keyboard focus or adding history.
 * @param {string} key - Filter name
 * @returns {(value:string)=>void} Filter handler
 */
export const changeFilter = key => value => {
  const { path, query } = location.value;
  const next = new URLSearchParams(query);
  if (key !== 'node' && key !== 'tab') {
    next.delete('limit');
    next.delete('page');
  }
  if (value) {
    next.set(key, value);
  } else {
    next.delete(key);
  }
  navigate(next.size ? `${path}?${next}` : path, {
    replace: true,
    keepFocus: true,
  });
};

/**
 * @param {Record<string,string>} labels - Labels by value
 * @returns {{value:string,label:string}[]} Field options
 */
const options = labels =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

/**
 * @typedef {object} BrowseProps
 * @property {Listing[]} items
 * @property {string} path
 * @property {Record<string,string>} categories
 * @property {boolean} [loading]
 * @property {boolean} [paginated]
 * @property {boolean} [compact]
 * @property {string} [categoryLabel]
 * @property {Record<string,{label:string,values:Record<string,string>}>} [filters]
 * @property {URLSearchParams} [query]
 */

/**
 * @param {URLSearchParams} raw - URL filters
 * @param {BrowseProps['categories']} categories - Supported categories
 * @param {NonNullable<BrowseProps['filters']>} filters - Supported choices
 * @returns {URLSearchParams} Valid selections for this catalogue
 */
export const browseQuery = (raw, categories, filters) => {
  const query = new URLSearchParams();
  for (const [key, value] of raw) {
    if (
      key === 'q' ||
      key === 'node' ||
      (['limit', 'page', 'rows'].includes(key) &&
        /^[1-9][0-9]{0,5}$/.test(value)) ||
      (key === 'category' && Object.hasOwn(categories, value)) ||
      (Object.hasOwn(filters, key) && Object.hasOwn(filters[key].values, value))
    ) {
      query.set(key, value);
    }
  }
  return query;
};

/**
 * @param {number} limit - Current page boundary
 * @returns {(event:MouseEvent)=>void} Reveal and focus the next page
 */
const showMore = limit => event => {
  const list = /** @type {HTMLElement} */ (event.currentTarget)
    .previousElementSibling;
  changeFilter('limit')(String(limit + 12));
  requestAnimationFrame(() => {
    const links = /** @type {NodeListOf<HTMLAnchorElement> | undefined} */ (
      list?.querySelectorAll('.market-entry')
    );
    links?.[limit]?.focus();
  });
};

/**
 * @typedef {Pick<BrowseProps,'categories'|'path'|'compact'> & {categoryLabel:string,filters:NonNullable<BrowseProps['filters']>,query:URLSearchParams,count:string}} Controls
 */
/** @param {Controls} props - Search and dropdown choices */
const BrowseControls = ({ query, filters, compact, count }) => html`
  <${FilterBar}
    summary=${html`<span class="page-count" aria-live="polite">${count}</span>`}
  >
    <${SearchField}
      label=${compact ? html`<span class="sr-only">Search models</span>` : 'Search'}
      showIcon=${compact}
      placeholder=${compact ? 'Search models' : undefined}
      value=${query.get('q') ?? ''}
      onChange=${changeFilter('q')}
      maxLength=${200}
    />
    ${Object.entries(filters).map(([key, filter]) => {
      const current = query.get(key) ?? '';
      if (!compact) {
        return html`<${SelectField}
          label=${filter.label}
          value=${current}
          options=${options(filter.values)}
          onChange=${changeFilter(key)}
        />`;
      }
      const title = `${filter.label} · ${filter.values[current]}`;
      return html`<${Toggletip}
        triggerClass="small"
        label=${title}
        closeOnSelect
        class="inventory-menu"
        icon=${html`<span aria-hidden="true">${title}</span><${Icon} name="down" />`}
      >
        ${options(filter.values).map(({ value, label }) => html`<button type="button" class="small ghost" aria-pressed=${value === current} onClick=${() => changeFilter(key)(value)}>${label}</button>`)}
      <//>`;
    })}
  <//>
`;
/** @param {Controls} props - Applied choices */
const ActiveFilters = ({ query, filters, categories, categoryLabel, path }) => {
  const active = Object.entries({
    q: { label: 'Search', values: /** @type {Record<string,string>} */ ({}) },
    ...filters,
    category: { label: categoryLabel, values: categories },
  }).filter(([key]) => query.get(key));
  return html`
    ${
      active.length > 0 &&
      html`<div class="row control-row" data-size="small">
        ${active.map(([key, filter]) => {
          const value = query.get(key) ?? '';
          const label = `${filter.label} · ${key === 'q' ? value : filter.values[value]}`;
          return html`<button
            type="button"
            class="filter-chip"
            aria-label=${`Remove ${label}`}
            onClick=${() => changeFilter(key)('')}
          >
            ${label} ×
          </button>`;
        })}
        <a class="button ghost" href=${href(path)}>Clear filters</a>
      </div>`
    }
  `;
};
const defaultFilters = {
  state: {
    label: 'Status',
    values: { '': 'All', installed: 'Installed', available: 'Available' },
  },
  sort: {
    label: 'Sort',
    values: { '': 'Popular locally', newest: 'Newest checks', name: 'Name' },
  },
};

/** @param {boolean} hasItems - Whether clearing filters can reveal results
 * @param {string} path - Catalogue without filters */
const browseEmpty = (hasItems, path) =>
  hasItems
    ? html`<${Empty} title="No matches"
        ><a href=${href(path)}>Clear filters</a><//
      >`
    : html`<${Empty} title="No listings available" />`;

/**
 * Compact, searchable catalogue with shareable filters.
 * @param {BrowseProps} props - Entries and available filters
 * @returns {Markup} Results
 */
export const Marketplace = ({
  items,
  path,
  categories,
  loading,
  paginated = false,
  compact,
  categoryLabel = 'Category',
  filters = defaultFilters,
  query: raw = location.value.query,
}) => {
  const query = browseQuery(raw, categories, filters);
  const results = browse(items, query);
  const page = useRecords(results, '', loading || !paginated);
  const limit = Math.max(12, Number(query.get('limit')));
  const selection = new URLSearchParams(query);
  selection.delete('limit');
  selection.delete('page');
  selection.delete('rows');
  const shown = paginated ? page.items.length : Math.min(limit, results.length);
  const total = results.length;
  const controls = {
    categories,
    path,
    compact,
    categoryLabel,
    filters,
    query,
    count: compact ? plural(total, 'model') : `${shown} of ${total} results`,
  };
  return html`<div class="stack">
    <${BrowseControls} ...${controls} />
    ${compact && html`<${ActiveFilters} ...${controls} />`}
    <${FilterChips}
      label=${categoryLabel}
      value=${query.get('category') ?? ''}
      chips=${options({ '': 'All', ...categories })}
      onChange=${changeFilter('category')}
    />
    <${Loaded}
      loading=${loading}
      skeleton=${html`<${SkeletonCard} shape="list" rows=${6} label="Loading marketplace" />`}
      empty=${!results.length}
      fallback=${browseEmpty(Boolean(items.length), path)}
    >
      ${paginated ? page.anchor : null}<${Results}
        key=${selection.toString()}
        all=${results}
        items=${paginated ? page.items : results.slice(0, limit)}
        path=${path}
        query=${query}
      />
      ${paginated ? page.footer : null}
      ${!paginated && results.length > limit ? html`<button type="button" onClick=${showMore(limit)}>Show more</button>` : null}
    <//>
  </div>`;
};

/** @param {{models?:boolean}} props - Standalone model browser or marketplace */
export const MarketBack = ({ models }) => {
  const { query } = location.value;
  const standalone = models && query.get('from') !== 'marketplace';
  return html`<a
    href=${catalogueHref(standalone ? '/integrations/models' : '/integrations/marketplace', browseParams(query))}
    >← Back to ${standalone ? 'models' : 'marketplace'}</a
  >`;
};

/**
 * Clear the panel's keyboard focus when a pointer clicks its content.
 * @param {MouseEvent} event - Click inside a model panel
 */
const clearModelPanelFocus = event => {
  const panel = /** @type {HTMLElement} */ (event.currentTarget).closest(
    '[role="tabpanel"]'
  );
  if (event.detail > 0 && panel && document.activeElement === panel) {
    /** @type {HTMLElement} */ (panel).blur();
  }
};

/** Show the exact contents without interpreting publisher markup.
 * @param {{files:Record<string,string>}} props - Files in the selected pin */
export const SkillFiles = ({ files }) =>
  html`${Object.entries(files).map(
    ([name, text]) =>
      html`<section key=${name}>
        <h3>${name}</h3>
        <pre>${text}</pre>
      </section>`
  )}`;

/** @param {{item:any,action?:Markup,metadata?:Markup,children?:Markup,versions?:Markup,requirements?:Markup,permissions?:Markup,releases?:Markup,history?:Markup,review?:Markup}} props - Shared item detail and publication-specific content */
export function MarketplaceDetail({
  item,
  action,
  metadata,
  children,
  versions,
  requirements,
  permissions,
  releases,
  history,
  review,
}) {
  const hasFiles =
    item.category === 'skills' && Object.keys(item.files ?? {}).length > 0;
  const tabs = hasFiles
    ? detailTabs
    : detailTabs.filter(row => row.id !== 'files');
  const tab = detailTab(location.value.query, tabs);
  const readme =
    item.files?.['README.md'] ?? item.files?.['SKILL.md'] ?? item.description;
  const panels = /** @type {Record<string,Markup>} */ ({
    overview: html`${readme && html`<${Markdown} source=${readme} />`}${children}`,
    files: html`<${SkillFiles} files=${item.files} />`,
    versions,
    requirements,
    permissions,
    releases: releases ?? 'No release notes published.',
    history: history ?? 'Installation history is available to owners.',
  });
  return html`<${ItemHeader} item=${item} action=${action} />
    <div class="market-detail">
      <div class="stack">
        <${Card} class="stack" label="Item details">
          <${Tabs}
            tabs=${tabs}
            label="Item details"
            value=${tab}
            onChange=${changeFilter('tab')}
          />
          <${TabPanel} id=${tab}>
            <div
              class="stack"
              onClick=${item.category === 'models' ? clearModelPanelFocus : undefined}
            >
              ${panels[tab]}
            </div>
          <//>
        <//>
        ${review}
      </div>
      <${About} item=${item} metadata=${metadata} />
    </div>`;
}

/** @param {{item:any,metadata?:Markup}} props - Shared publication facts */
const About = ({ item, metadata }) =>
  html`<${Card} title="About" class="market-about">
    <div class="stack small">
      <div class="row">
        <${Badge}>${item.kindLabel ?? item.category}<//><${Tags} item=${item} />
      </div>
      <span>License · ${item.license ?? 'Check with publisher'}</span>
      ${item.updatedAt && html`<span>Updated ${item.updatedAt}</span>`}
      ${Number.isFinite(item.installCount) ? `${item.installCount} installs` : null}
      ${metadata}
    </div><//
  >`;

/** @param {{item:any,action?:Markup}} props - Identity, trust and install target */
function ItemHeader({ item, action }) {
  const verified =
    item.status === 'verified' &&
    (item.category === 'skills' || item.category === 'servers') &&
    !item.registry;
  return html`<header class="market-hero stack">
    <div class="row between">
      <div class="row">
        <${IntegrationIcon} kind=${item.icon} group=${item.category} />
        <div>
          <h2 class="row">
            ${item.name}
            ${
              verified &&
              html`<${Tooltip}
                content="Vespiary verified this version’s signature and checksum against a trusted hub key. This does not guarantee safety."
              >
                <button
                  type="button"
                  class="ghost icon small"
                  aria-label="Verified source"
                >
                  <svg
                    width="24"
                    height="24"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      fill="#1476cc"
                      d="M12 0 14.7 2 18 1.6 19.4 4.6 22.4 6 22 9.3 24 12 22 14.7 22.4 18 19.4 19.4 18 22.4 14.7 22 12 24 9.3 22 6 22.4 4.6 19.4 1.6 18 2 14.7 0 12 2 9.3 1.6 6 4.6 4.6 6 1.6 9.3 2Z"
                    />
                    <path
                      fill="none"
                      stroke="white"
                      stroke-width="2.4"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      d="m7 12 3.3 3.3L17 8.6"
                    />
                  </svg>
                </button>
              <//>`
            }
          </h2>
          <div class="row small">
            <span>${item.publisher ?? item.source ?? 'Vespiary'}</span>
            ${item.hubSigner && item.hubSigner !== 'unsigned' ? html`<${Badge} tone="ok">Signed hub<//>` : null}
            ${!verified && html`<${Badge}>${item.status === 'verified' ? 'Unverified' : (item.status ?? (item.publisher ? 'Unverified' : 'Built-in catalogue'))}<//>`}
            ${[item.version, item.size].filter(Boolean).join(' · ')}
          </div>
        </div>
      </div>
      <div class="row control-row">${action}</div>
    </div>
    <p class="market-summary">${item.description}</p>
  </header> `;
}
