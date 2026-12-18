import { useEffect, useRef, useState } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { SelectField, TextField } from '../components/fields.mjs';
import { FilterChips } from '../components/filter-chips.mjs';
import { Icon } from '../components/icons.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { LogTable } from '../components/log-table.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
  Spinner,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { plural } from '../lib/format.mjs';
import { useDebounced, useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { subscribe } from '../lib/live.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { location, setQuery } from '../lib/router.mjs';
import {
  CATEGORY_LABELS,
  cursorOf,
  fromLive,
  LEVELS,
  logsQuery,
  passes,
  toRow,
} from './logs/rows.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { LogEntry, LogFilters } from './logs/rows.mjs' */

/** How long the search waits for typing to pause. */
const SEARCH_DEBOUNCE_MS = 300;

/** How far down the page counts as reading older entries. */
const TOP_PX = 120;

/** The most entries kept while new ones arrive live, or wait to be shown. */
const MAX_LIVE = 500;

/** The time ranges the page offers. */
const RANGES = [
  { value: '', label: 'Any time' },
  { value: '1h', label: 'Last hour' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
];

/**
 * The filters in the page's query string.
 *
 * @param {URLSearchParams} query - The query
 * @returns {LogFilters} The filters
 */
const filtersOf = query => ({
  category: query.get('category') ?? '',
  level: LEVELS.includes(query.get('level') ?? '')
    ? /** @type {string} */ (query.get('level'))
    : 'info',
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
  const settled = useDebounced(text, SEARCH_DEBOUNCE_MS);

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
  ...items.map(item => ({ value: item.id, label: item.name ?? item.id })),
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
 * The filters above the log: category chips, then severity, search, project,
 * node and time range.
 *
 * @param {{ filters: LogFilters, nodes: any[], projects: any[] }} props - The
 * filters applied, and the nodes and projects to pick from
 * @returns {Markup} The filters
 */
const LogFiltersBar = ({ filters, nodes, projects }) => {
  const categories = Object.keys(CATEGORY_LABELS).filter(
    name => name !== 'admin' || isAdmin()
  );

  return html`<div class="stack">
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
    <${FilterBar} label="Log filters">
      <${SelectField}
        label="Severity"
        value=${filters.level}
        onChange=${(/** @type {string} */ level) => setQuery({ level })}
        options=${LEVEL_OPTIONS}
      />
      <${SearchField} value=${filters.q} />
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

/**
 * Hands each live event that passes the filters, and is not shown yet, to
 * `add`.
 *
 * @param {LogFilters} filters - The filters
 * @param {{ current: Set<string> }} shown - The ids shown or waiting
 * @param {(entry: LogEntry) => void} add - Takes a new entry
 * @returns {void}
 */
const useLiveEntries = (filters, shown, add) => {
  useEffect(
    () =>
      subscribe('*', event => {
        const entry = { ...fromLive(event), fresh: true };

        if (!shown.current.has(entry.id) && passes(entry, filters)) {
          shown.current.add(entry.id);
          add(entry);
        }
      }),
    [JSON.stringify(filters)]
  );
};

/**
 * @typedef {object} PageSetters
 * @property {(update: (current: LogEntry[]) => LogEntry[]) => void} setEntries
 * - Changes the entries shown
 * @property {(next: string | null) => void} setNext - Keeps the next cursor
 * @property {(error: Error | null) => void} setError - Keeps the last error
 */

/**
 * A reader of a page of the log, which adds it after what is shown, or in
 * its place for the first page.
 *
 * @param {LogFilters} filters - The filters
 * @param {{ current: Set<string> }} shown - The ids shown or waiting
 * @param {PageSetters} set - Where the page goes
 * @returns {(before: string | null, signal?: AbortSignal) => Promise<void>}
 * Reads the page at a cursor, null for the first
 */
const pageReader = (filters, shown, set) => async (before, signal) => {
  try {
    const page = await api.get(`/logs?${logsQuery(filters, before)}`, {
      signal,
    });

    if (signal?.aborted) {
      return;
    }

    /** @type {LogEntry[]} */
    const fresh = before
      ? page.entries.filter(
          (/** @type {LogEntry} */ entry) => !shown.current.has(entry.id)
        )
      : page.entries;

    for (const entry of fresh) {
      shown.current.add(entry.id);
    }

    set.setEntries(current => (before ? [...current, ...fresh] : fresh));
    set.setNext(page.next);
    set.setError(null);
  } catch (caught) {
    if (!signal?.aborted) {
      set.setError(/** @type {Error} */ (caught));
    }
  }
};

/**
 * What takes a live entry: the top of the list while the reader is at the
 * top, the oldest entry dropped past `MAX_LIVE`, and the waiting list while
 * they are down the page, kept to one past `MAX_LIVE`.
 *
 * @param
 * {Omit<PageSetters, 'setError'> & { setWaiting: PageSetters['setEntries'] }}
 * set - Where the entry goes
 * @returns {(entry: LogEntry) => void} Takes an entry
 */
const liveAdder = set => entry => {
  if (window.scrollY > TOP_PX) {
    set.setWaiting(current => [entry, ...current].slice(0, MAX_LIVE + 1));

    return;
  }

  set.setEntries(current => {
    if (current.length < MAX_LIVE) {
      return [entry, ...current];
    }

    const kept = [entry, ...current].slice(0, MAX_LIVE);

    set.setNext(cursorOf(/** @type {LogEntry} */ (kept.at(-1))));

    return kept;
  });
};

/**
 * The log, newest first: the first page for the filters, older pages on
 * request, and new entries as they happen, the oldest dropped past
 * `MAX_LIVE`. While the reader is down the page, new entries wait behind a
 * button that says how many; past `MAX_LIVE` of them it reads the first page
 * again instead.
 *
 * @param {LogFilters} filters - The filters
 * @returns The entries, those waiting, the state of the reads and what
 * changes them
 */
const useLog = filters => {
  const [entries, setEntries] = useState(/** @type {LogEntry[]} */ ([]));
  const [waiting, setWaiting] = useState(/** @type {LogEntry[]} */ ([]));
  const [next, setNext] = useState(/** @type {string | null} */ (null));
  const [loading, setLoading] = useState(true);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const key = JSON.stringify(filters);
  const shown = useRef(/** @type {Set<string>} */ (new Set()));
  const controller = useRef(new AbortController());

  const read = pageReader(filters, shown, { setEntries, setNext, setError });

  /**
   * Reads the first page, with the spinner on until it is in.
   *
   * @returns {Promise<void>}
   */
  const first = async () => {
    const { signal } = controller.current;

    setLoading(true);
    setWaiting([]);
    await read(null, signal);

    if (!signal.aborted) {
      setLoading(false);
    }
  };

  useEffect(() => {
    controller.current = new AbortController();
    shown.current = new Set();
    void first();

    return () => controller.current.abort();
  }, [key]);

  useLiveEntries(
    filters,
    shown,
    liveAdder({ setEntries, setWaiting, setNext })
  );

  /**
   * Reads the page after the last one shown; a change of filters meanwhile
   * drops it.
   *
   * @returns {Promise<void>}
   */
  const loadOlder = async () => {
    const { signal } = controller.current;

    setOlder(true);
    await read(next, signal);
    setOlder(false);
  };

  /**
   * Shows the entries that arrived while the reader was down the page, and
   * goes up to them; when more arrived than are kept, the first page again.
   *
   * @returns {void}
   */
  const showWaiting = () => {
    window.scrollTo({ top: 0 });

    if (waiting.length > MAX_LIVE) {
      shown.current = new Set();
      void first();

      return;
    }

    setEntries(current => [...waiting, ...current]);
    setWaiting([]);
  };

  return {
    entries,
    waiting,
    next,
    loading,
    older,
    error,
    loadOlder,
    showWaiting,
    retry: first,
  };
};

/**
 * The log's table, or why it is empty, and the button that reads older
 * entries.
 *
 * @param
 * {{ log: ReturnType<typeof useLog>, filters: LogFilters, nodeName: (id: string) => string }}
 * props - The log, the filters and a node's name from its id
 * @returns {Markup} The list
 */
const LogList = ({ log, filters, nodeName }) => {
  const filtered = Boolean(
    filters.category ||
    filters.level !== 'info' ||
    filters.q ||
    filters.project ||
    filters.node ||
    filters.since
  );

  if (log.error && log.entries.length === 0 && !log.loading) {
    return null;
  }

  return html`<${Loaded}
    loading=${log.loading}
    empty=${log.entries.length === 0}
    fallback=${html`<${Card}>
      <${Empty}
        title=${filtered ? 'No matching log entries' : 'No log entries yet'}
      >
        ${filters.level === 'debug' ? null : html`<p class="muted small">Lower the severity to see more.</p>`}
      <//>
    <//>`}
  >
    <${LogTable} rows=${log.entries.map(entry => toRow(entry, nodeName))} />
    ${
      log.next
        ? html`<div class="row">
            <button
              type="button"
              class="small"
              disabled=${log.older}
              onClick=${log.loadOlder}
            >
              ${log.older ? html`<${Spinner} />` : html`<${Icon} name="down" />`}
              Load older
            </button>
          </div>`
        : null
    }
  <//>`;
};

/**
 * What the button over the log says of the entries waiting.
 *
 * @param {number} count - How many wait, one past `MAX_LIVE` for more
 * @returns {string} The text
 */
const waitingText = count =>
  count > MAX_LIVE
    ? `More than ${MAX_LIVE} new entries`
    : plural(count, 'new entry', 'new entries');

/**
 * Every event, alert and, for an owner, admin action across the cluster, in
 * one filterable list, live.
 *
 * @returns {Markup} The page
 */
export const LogsPage = () => {
  const filters = filtersOf(location.value.query);
  const log = useLog(filters);
  const nodes = useResource(signal => api.get('/nodes', { signal }), []);
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const nodeList = nodes.data?.nodes ?? [];
  /** @type {Map<string, string>} */
  const names = new Map(nodeList.map(node => [node.id, node.name ?? node.id]));
  /** @param {string} id - A node's id */
  const nodeName = id => names.get(id) ?? id;

  return html`<${PageHeader}
      title="Logs"
      description="Events, alerts and errors from every node, newest first."
    >
      <${CliCommands} commands=${['vespiary logs --follow']} />
    <//>
    <${LogFiltersBar}
      filters=${filters}
      nodes=${nodeList}
      projects=${projects.data?.projects ?? []}
    />
    ${
      log.waiting.length > 0
        ? html`<button
            type="button"
            class="small logs-new"
            onClick=${log.showWaiting}
          >
            <${Icon} name="up" />${waitingText(log.waiting.length)}
          </button>`
        : null
    }
    <span class="sr-only" aria-live="polite"
      >${log.waiting.length > 0 ? waitingText(log.waiting.length) : ''}</span
    >
    <${ErrorNotice} error=${log.error} retry=${log.retry} />
    <${LogList} log=${log} filters=${filters} nodeName=${nodeName} />`;
};
