import { useEffect, useState } from 'preact/hooks';

import { SEARCH_DELAY_MS } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { html } from '../../lib/html.mjs';
import { scrubText } from '../../lib/log-text.mjs';
import { mayEverywhere } from '../../lib/rights.mjs';
import { setQuery } from '../../lib/router.mjs';
import { useDebounced } from '../../lib/use-poll.mjs';
import { CATEGORY_LABELS, LEVELS } from './rows.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { LogFilters } from './rows.mjs' */

/** The time ranges the page offers. */
const RANGES = [
  { value: '', label: 'Any time' },
  { value: '1h', label: 'Last hour' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
];

/** The severity the page starts with, which only leaves out debug entries. */
const DEFAULT_LEVEL = 'info';

/**
 * The filters in the page's query string.
 *
 * @param {URLSearchParams} query - The query
 * @returns {LogFilters} The filters
 */
export const filtersOf = query => ({
  category: query.get('category') ?? '',
  level: LEVELS.includes(query.get('level') ?? '')
    ? /** @type {string} */ (query.get('level'))
    : DEFAULT_LEVEL,
  q: query.get('q') ?? '',
  project: query.get('project') ?? '',
  node: query.get('node') ?? '',
  since: query.get('since') ?? '',
});

/**
 * The search box: it applies once typing pauses, and follows the page's
 * query when that changes elsewhere.
 *
 * @param {{ value: string }} props - The search applied
 * @returns {Markup} The field
 */
const SearchField = ({ value }) => {
  const [text, setText] = useState(value);
  const settled = useDebounced(text, SEARCH_DELAY_MS);

  useEffect(() => {
    if (settled.trim() !== value) {
      setQuery({ q: settled.trim() });
    }
  }, [settled]);

  // The search changed from outside the field, as with Back.
  useEffect(() => {
    if (value !== settled.trim()) {
      setText(value);
    }
  }, [value]);

  return html`<${TextField}
    label="Search"
    type="search"
    value=${text}
    onInput=${setText}
    placeholder="Type, text or id"
  />`;
};

/**
 * Options of a select of nodes or projects, every one first.
 *
 * @param {string} every - What the first option says
 * @param {{ id: string, name?: string }[]} items - The nodes or projects
 * @returns {{ value: string, label: string }[]} The options
 */
const pickOptions = (every, items) => [
  { value: '', label: every },
  ...items.map(item => ({
    value: item.id,
    label: scrubText(item.name ?? item.id),
  })),
];

/** The severity select's options: each level and those above it. */
const LEVEL_OPTIONS = LEVELS.map(level => {
  const name = `${level[0]?.toUpperCase()}${level.slice(1)}`;

  return {
    value: level,
    label: level === 'critical' ? name : `${name} and up`,
  };
});

/**
 * The filters above the log: category chips, then search, severity, project,
 * node and time range.
 *
 * @param {{ filters: LogFilters, nodes: any[], projects: any[] }} props - The
 * filters applied, and the nodes and projects to pick from
 * @returns {Markup} The filters
 */
export const LogFiltersBar = ({ filters, nodes, projects }) => {
  const categories = Object.keys(CATEGORY_LABELS).filter(
    name => name !== 'admin' || mayEverywhere('manage')
  );

  return html`<div class="stack log-filters">
    <${FilterChips}
      label="Category"
      value=${filters.category}
      onChange=${(/** @type {string} */ category) => setQuery({ category })}
      chips=${[
        { value: '', label: 'All' },
        ...categories.map(name => ({
          value: name,
          label: CATEGORY_LABELS[name],
        })),
      ]}
    />
    <${FilterBar}
      label="Log filters"
      active=${[filters.level !== DEFAULT_LEVEL, filters.project, filters.node, filters.since].filter(Boolean).length}
    >
      <${SearchField} value=${filters.q} />
      <${SelectField}
        label="Severity"
        value=${filters.level}
        onChange=${(/** @type {string} */ level) => setQuery({ level })}
        options=${LEVEL_OPTIONS}
      />
      <${SelectField}
        label="Project"
        value=${filters.project}
        onChange=${(/** @type {string} */ project) => setQuery({ project })}
        options=${pickOptions('Every project', projects)}
      />
      <${SelectField}
        label="Node"
        value=${filters.node}
        onChange=${(/** @type {string} */ node) => setQuery({ node })}
        options=${pickOptions('Every node', nodes)}
      />
      <${SelectField}
        label="Time"
        value=${filters.since}
        onChange=${(/** @type {string} */ since) => setQuery({ since })}
        options=${RANGES}
      />
    <//>
  </div>`;
};
