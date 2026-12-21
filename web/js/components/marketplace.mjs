import { useBulk } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { browse } from '../lib/marketplace.mjs';
import { href, location, navigate } from '../lib/router.mjs';
import { SearchField, SelectField } from './fields.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { FilterBar } from './list-controls.mjs';
import { Markdown } from './markdown.mjs';
import { useRecords } from './pagination.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { Toggletip } from './tooltip.mjs';
import { Badge, Card, Empty, Loaded } from './ui.mjs';

/** @import {Listing} from '../lib/marketplace.mjs' */
/** @import {Markup} from '../types.d.ts' */

/**
 * Preserve browse state across detail links and browser history.
 * @param {string} path - Destination
 * @param {URLSearchParams} query - Filters
 * @returns {string} Dashboard link
 */
export const catalogueHref = (path, query) =>
  href(query.size ? `${path}?${query}` : path);

/**
 * Update a filter without losing keyboard focus or adding history.
 * @param {string} key - Filter name
 * @returns {(value:string)=>void} Filter handler
 */
export const changeFilter = key => value => {
  const { path, query } = location.value;
  const next = new URLSearchParams(query);
  if (key !== 'node') {
    next.delete('limit');
    next.delete('modelpage');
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
 * @param {{item:Listing}} props - Listing
 * @returns {Markup} Category and capability badges
 */
const Tags = ({ item }) =>
  html`<span class="market-tags"
    >${item.tags.map(tag => html`<${Badge} plain=${true}>${tag}<//>`)}</span
  >`;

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
      (['limit', 'modelpage', 'modelsize'].includes(key) &&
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
 * @param {{items:Listing[],all?:Listing[],path:string,query:URLSearchParams}} props - Visible entries
 * @returns {Markup} Links back to the same catalogue state
 */
export const Results = ({ items, all = items, path, query }) => {
  const bulk = useBulk(
    'marketplace',
    all,
    i => [i.path, i.id].join('/'),
    i => i.name
  );
  return html`${bulk.bar()}
    <div class="market-list">
      ${items.map(
        item =>
          html`<div class="bulk-card">
            ${bulk.check(item)}<a
              class="market-entry"
              href=${item.destination ? href(item.destination) : catalogueHref(`${item.path ?? path}/${encodeURIComponent(item.id)}`, query)}
            >
              <${IntegrationIcon} kind=${item.icon} group=${item.category} />
              <span class="market-copy"
                ><strong>${item.name}</strong
                ><span class="muted small">${item.description}</span
                ><${Tags} item=${item}
              /></span>
              <span class="small muted market-meta">${item.meta}</span></a
            >
          </div>`
      )}
    </div> `;
};

/**
 * @param {number} limit - Current page boundary
 * @returns {(event:MouseEvent)=>void} Reveal and focus the next page
 */
const showMore = limit => event => {
  const list = /** @type {HTMLElement} */ (event.currentTarget)
    .previousElementSibling;
  changeFilter('limit')(String(limit + 12));
  requestAnimationFrame(() => list?.querySelectorAll('a')[limit]?.focus());
};

/**
 * @typedef {Pick<BrowseProps,'categories'|'path'|'compact'> & {categoryLabel:string,filters:NonNullable<BrowseProps['filters']>,query:URLSearchParams,count:string}} Controls
 */
/** @param {Controls} props - Search and dropdown choices */
const BrowseControls = ({ query, filters, compact, count }) => html`
  <${FilterBar}
    summary=${html`<span class="small muted" aria-live="polite">${count}</span>`}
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
      if (key === 'size' && !current) {
        return null;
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
      html`<div class="row">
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
        <a href=${href(path)}>Clear filters</a>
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
  // The model catalogue already uses size for its download filter.
  const page = useRecords(results, 'model', loading || !paginated);
  const limit = Math.max(12, Number(query.get('limit')));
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
      fallback=${html`<${Empty} title="No matches"><a href=${href(path)}>Clear filters</a><//>`}
    >
      ${paginated ? page.anchor : null}<${Results}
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

/**
 * @param {{item:any,action:Markup,metadata:Markup,children:Markup}} props - Item and controls
 * @returns {Markup} Detail header, variants and installation metadata
 */
export const MarketplaceDetail = ({ item, action, metadata, children }) =>
  html`<header class="market-hero stack">
      <div class="row between">
        <div class="row">
          <${IntegrationIcon} kind=${item.icon} group=${item.category} />
          <div>
            <h2>${item.name}</h2>
            <span class="muted small"
              >${item.publisher ?? item.source ?? 'Vespiary'} ·
              ${item.status ?? (item.publisher ? 'Unverified' : 'Built-in catalogue')}
              ${item.version}</span
            >
          </div>
        </div>
        <div class="row">${action}</div>
      </div>
      <div class="row">
        <${Badge}>${item.kindLabel ?? item.category}<//><${Tags} item=${item} />
      </div>
      <div class="small muted">
        ${[item.license ?? 'Check publisher license', item.hub, item.updatedAt, item.size, Number.isFinite(item.installCount) ? `${item.installCount} installs` : null].filter(Boolean).join(' · ')}
      </div>
    </header>
    <div class="market-detail">
      <div class="stack">
        <h3>Overview</h3>
        <p>${item.description}</p>
        ${item.files?.['SKILL.md'] ? html`<${Markdown} text=${item.files['SKILL.md']} />` : null}
        ${children}
        <h3>Related</h3>
        <a
          href=${href(`/integrations/marketplace?category=${encodeURIComponent(item.category)}`)}
          >Browse similar integrations</a
        >
      </div>
      <${Card} title="Details">${metadata}<//>
    </div>`;
