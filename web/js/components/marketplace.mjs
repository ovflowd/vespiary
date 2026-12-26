import { plural, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  browse,
  browseParams,
  detailTab,
  detailTabs,
} from '../lib/marketplace.mjs';
import { href, location, navigate } from '../lib/router.mjs';
import { useRecords } from '../lib/use-pagination.mjs';
import { SearchField } from './fields/search-field.mjs';
import { SelectField } from './fields/select-field.mjs';
import { FilterChips } from './filter-chips.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { FilterBar } from './list-controls.mjs';
import { Markdown } from './markdown.mjs';
import { catalogueHref, Results, Tags } from './market-results.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { SkillBrowser } from './skill-browser.mjs';
import { Tabs, TabPanel } from './tabs.mjs';
import { Toggletip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';
import { Empty } from './ui/empty.mjs';
import { Loaded } from './ui/loaded.mjs';
import { markOf, VerifiedMark } from './verified-mark.mjs';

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
      ['q', 'node'].includes(key) ||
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

/** @typedef {Pick<BrowseProps,'categories'|'path'|'compact'> & {categoryLabel:string,filters:NonNullable<BrowseProps['filters']>,query:URLSearchParams,count:string}} Controls */
/**
 * @param {Controls} props - Search and dropdown choices
 * @returns {Markup} Markup for the filter bar.
 */
const BrowseControls = ({ query, filters, compact, count }) => html`
  <${FilterBar}
    active=${Object.keys(filters).filter(key => query.get(key)).length}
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
/**
 * @param {Controls & {showClear:boolean}} props - Applied choices
 * @returns {Markup} Markup for the row.
 */
const ActiveFilters = ({
  query,
  filters,
  categories,
  categoryLabel,
  path,
  showClear,
}) => {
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
        ${showClear && html`<a class="button ghost" href=${href(path)}>Reset filters</a>`}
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

/** @param {URLSearchParams} query - Validated catalogue query
 * @param {string} path - Unfiltered catalogue
 * @returns {Markup} Markup for “No matches”.
 */
const browseEmpty = (query, path) =>
  [...query.keys()].some(
    key => !['sort', 'limit', 'page', 'rows'].includes(key) && query.get(key)
  )
    ? html`<${FilteredEmpty}
        title="No matches"
        onReset=${() => navigate(path, { replace: true })}
      />`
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
  const shown = paginated ? page.items.length : Math.min(limit, results.length);
  const controls = {
    categories,
    path,
    compact,
    categoryLabel,
    filters,
    query,
    count: compact
      ? plural(results.length, 'model')
      : `${shown} of ${results.length} results`,
  };
  return html`<div class="stack">
    <${BrowseControls} ...${controls} />
    ${compact && html`<${ActiveFilters} ...${controls} showClear=${results.length > 0} />`}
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
      fallback=${browseEmpty(query, path)}
    >
      ${paginated ? page.anchor : null}<${Results}
        items=${paginated ? page.items : results.slice(0, limit)}
        path=${path}
        query=${query}
      />
      ${paginated ? page.footer : null}
      ${!paginated && results.length > limit ? html`<button type="button" onClick=${showMore(limit)}>Show more</button>` : null}
    <//>
  </div>`;
};

/**
 * @param {{models?:boolean}} props - Standalone model browser or marketplace
 * @returns {Markup} Markup for the market back.
 */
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

/**
 * @param {{item:any,action?:Markup,metadata?:Markup,children?:Markup,versions?:Markup,requirements?:Markup,permissions?:Markup,releases?:Markup,history?:Markup,review?:Markup}} props - Shared item detail and publication-specific content
 * @returns {Markup} Markup for “Item details”.
 */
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
  const readme = item.files?.['README.md'] ?? item.files?.['SKILL.md'];
  const overview = readme || [children].flat().some(Boolean);
  const panels = /** @type {Record<string,Markup>} */ ({
    overview: overview
      ? html`${readme && html`<${Markdown} source=${readme} />`}${children}`
      : html`<p>${item.description}</p>`,
    files: html`<${SkillBrowser} files=${item.files} />`,
    versions,
    requirements,
    permissions,
    releases: releases ?? 'No release notes published.',
    history: history ?? 'Installation history is available to owners.',
  });
  return html`<${ItemHeader}
      item=${item}
      action=${action}
      summary=${overview && item.description}
    />
    <div class="market-detail">
      <div class="stack">
        ${review}
        <${Card} class="stack" label="Item details">
          <${Tabs}
            primary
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
      </div>
      <${About} item=${item} metadata=${metadata} />
    </div>`;
}

/**
 * @param {{item:any,metadata?:Markup}} props - Shared publication facts
 * @returns {Markup} Markup for “About”, or no content when hidden.
 */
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

/**
 * @param {{item:any,action?:Markup,summary?:string}} props - Identity, trust, install target and what the overview does not say itself
 * @returns {Markup} Markup for the integration icon, or no content when hidden.
 */
function ItemHeader({ item, action, summary }) {
  return html`<header class="market-hero stack">
    <div class="row between">
      <div class="row">
        <${IntegrationIcon} kind=${item.icon} group=${item.category} />
        <div>
          <h2 class="row">${item.name} <${VerifiedMark} item=${item} /></h2>
          <div class="row small">
            <span>${item.publisher ?? item.source ?? 'Vespiary'}</span>
            ${item.hubSigner && item.hubSigner !== 'unsigned' ? html`<${Badge} tone="ok">Signed hub<//>` : null}
            ${!markOf(item) && html`<${Badge}>${item.status && item.status !== 'verified' ? sentenceCase(item.status) : 'Unverified'}<//>`}
            ${[item.version, item.size].filter(Boolean).join(' · ')}
          </div>
        </div>
      </div>
      ${action && html`<div class="row control-row">${action}</div>`}
    </div>
    ${summary && html`<p class="market-summary">${summary}</p>`}
  </header> `;
}
