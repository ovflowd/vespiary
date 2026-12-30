import { useEffect, useRef, useState } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { FilteredEmpty } from '../components/filtered-empty.mjs';
import { Icon } from '../components/icons.mjs';
import { LiveBadge } from '../components/live-badge.mjs';
import { LogTable } from '../components/log-table.mjs';
import { usePaging } from '../components/paging.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { subscribe } from '../lib/live.mjs';
import { PageBudget, readMore, REPLAY } from '../lib/paging.mjs';
import { useProjects } from '../lib/resources.mjs';
import { location, setQuery } from '../lib/router.mjs';
import { followLive, useResource } from '../lib/use-resource.mjs';
import { LIVE_LIST_TOP_PX, scrollToNewest } from './live-list-scroll.mjs';
import { filtersOf, LogFiltersBar } from './logs/filters.mjs';
import { useLogNames } from './logs/references.mjs';
import { fromLive, logsQuery, passes, toRow } from './logs/rows.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { LogEntry, LogFilters } from './logs/rows.mjs' */

/** The most entries kept while new ones arrive live, or wait to be shown. */
const MAX_LIVE = 500;

/**
 * Puts an entry where the log has it: one that was missed can be older than
 * the newest.
 *
 * @param {LogEntry[]} entries - Newest first
 * @param {LogEntry} entry - The entry
 * @returns {LogEntry[]} All of them
 */
const insert = (entries, entry) => {
  const older = entries.findIndex(({ at }) => at <= entry.at);

  return entries.toSpliced(older < 0 ? entries.length : older, 0, entry);
};

/**
 * Hands each live event that passes the filters, and is not shown yet, to
 * `add`. One without an id is not stored, so it is no line of the log. Once
 * the feed opens late or again, reads what was missed until then as well.
 *
 * @param {LogFilters} filters - The filters
 * @param {{ current: Set<string> }} shown - The ids shown or waiting
 * @param {(entry: LogEntry) => void} add - Takes a new entry
 * @returns {void}
 */
const useLiveEntries = (filters, shown, add) => {
  useEffect(() => {
    const controller = new AbortController();

    /** @param {LogEntry} entry - One that passes the filters */
    const show = entry => {
      if (!shown.current.has(entry.id)) {
        shown.current.add(entry.id);
        add({ ...entry, fresh: true });
      }
    };
    const unsubscribe = subscribe('*', event => {
      const entry = fromLive(event);

      if (event.id !== undefined && passes(entry, filters)) {
        show(entry);
      }
    });
    const stopCatchUp = followLive([], 0, async () => {
      try {
        const newest = await api.get(`/logs?${logsQuery(filters, null)}`, {
          signal: controller.signal,
        });
        newest.entries.toReversed().forEach(show);
      } catch {
        // The list stays as it is.
      }
    });

    return () => {
      unsubscribe();
      stopCatchUp();
      controller.abort();
    };
  }, [JSON.stringify(filters)]);
};

/**
 * @typedef {object} PageSetters
 * @property {(update: (current: LogEntry[]) => LogEntry[]) => void} setEntries
 * - Changes the entries shown
 * @property {(next: string | null) => void} setNext - Keeps the next cursor
 */

/**
 * Append unseen log entries, preserving live arrivals during a replay.
 *
 * @param {LogFilters} filters - The filters
 * @param {{ current: Set<string> }} shown - The ids shown or waiting
 * @param {PageSetters} set - Where the page goes
 * @returns {(before:string|null,signal:AbortSignal,budget:PageBudget)=>Promise<number>} Reads one page
 */
const pageReader = (filters, shown, set) => async (before, signal, budget) => {
  const page = await readMore(
    before ?? '',
    signal,
    async cursor => {
      const result = await api.get(`/logs?${logsQuery(filters, cursor)}`, {
        signal,
      });
      return {
        items: /** @type {LogEntry[]} */ (result.entries),
        next: result.next,
      };
    },
    { seen: shown.current, budget }
  );
  const fresh = page.items.filter(entry => !shown.current.has(entry.id));
  for (const entry of fresh) {
    shown.current.add(entry.id);
  }

  set.setEntries(current => [...current, ...fresh]);
  set.setNext(page.next);
  return fresh.length;
};

/**
 * What takes a live entry: the list while the reader is at the top, the
 * oldest entry dropped past `MAX_LIVE`, and the waiting list while they are
 * down the page, kept to one past `MAX_LIVE`.
 *
 * @param
 * {PageSetters & { shown:{current:Set<string>}, setWaiting: PageSetters['setEntries'] }}
 * set - Where the entry goes
 * @returns {(entry: LogEntry) => void} Takes an entry
 */
const liveAdder = set => entry => {
  if (window.scrollY > LIVE_LIST_TOP_PX) {
    set.setWaiting(current => [entry, ...current].slice(0, MAX_LIVE + 1));

    return;
  }

  set.setEntries(current => {
    const all = insert(current, entry);

    if (all.length <= MAX_LIVE) {
      return all;
    }

    // A later cursor read must be able to bring discarded rows back.
    for (const dropped of all.slice(MAX_LIVE)) {
      set.shown.current.delete(dropped.id);
    }
    set.setNext(REPLAY);

    return all.slice(0, MAX_LIVE);
  });
};

/**
 * Reveals buffered live entries, reloading if the buffer overflowed.
 * @param {LogEntry[]} waiting - Entries received while reading older pages
 * @param {PageSetters['setEntries']} setEntries - Updates visible rows
 * @param {PageSetters['setEntries']} setWaiting - Clears the buffer
 * @param {()=>Promise<void>} first - Refreshes the list
 * @returns {()=>void} Click handler
 */
const reveal = (waiting, setEntries, setWaiting, first) => () => {
  scrollToNewest();
  if (waiting.length > MAX_LIVE) {
    void first();
    return;
  }
  setEntries(current => waiting.reduceRight(insert, current));
  setWaiting(() => []);
};

/**
 * The log, newest first: the first page for the filters, older pages on
 * request, and new entries as they happen, the oldest dropped past
 * `MAX_LIVE`. While the reader is down the page, new entries wait behind a
 * button that says how many; past `MAX_LIVE` of them it reads the first page
 * again instead.
 *
 * @param {LogFilters} filters - The filters
 * @returns {{
 * entries: LogEntry[], waiting: LogEntry[], loading: boolean,
 * paging: ReturnType<typeof usePaging>, error: Error | null,
 * showWaiting: () => void, retry: () => Promise<void>
 * }} Live entries, buffered updates and paging controls
 */
const useLog = filters => {
  const [entries, setEntries] = useState(/** @type {LogEntry[]} */ ([]));
  const [waiting, setWaiting] = useState(/** @type {LogEntry[]} */ ([]));
  const [next, setNext] = useState(/** @type {string | null} */ (null));
  const [loading, setLoading] = useState(true);

  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const key = JSON.stringify(filters);
  const shown = useRef(/** @type {Set<string>} */ (new Set()));
  const controller = useRef(new AbortController());

  const read = pageReader(filters, shown, { setEntries, setNext });
  const [initial, setInitial] = useState(new PageBudget(1));
  const paging = usePaging(key, loading ? null : next, read, initial);

  /**
   * Reads the first page, with placeholders until it is in.
   *
   * @returns {Promise<void>}
   */
  const first = async () => {
    const { signal } = controller.current;

    shown.current = new Set();
    setLoading(true);
    setWaiting([]);
    setNext(null);
    setEntries([]);
    setError(null);
    try {
      const budget = new PageBudget(1);
      setInitial(budget);
      await read(null, signal, budget);
    } catch (caught) {
      if (!signal.aborted) {
        setError(/** @type {Error} */ (caught));
      }
    }

    if (!signal.aborted) {
      setLoading(false);
    }
  };

  useEffect(() => {
    controller.current = new AbortController();
    void first();

    return () => controller.current.abort();
  }, [key]);

  useLiveEntries(
    filters,
    shown,
    liveAdder({ setEntries, setWaiting, setNext, shown })
  );

  const showWaiting = reveal(waiting, setEntries, setWaiting, first);

  return {
    entries,
    waiting,
    loading,
    paging,
    error,
    showWaiting,
    retry: first,
  };
};

/**
 * The log's table, or why it is empty, and the sentinel that requests older
 * entries.
 *
 * @param
 * {{ log: ReturnType<typeof useLog>, filters: LogFilters, names: Map<string,string> }}
 * props - The log, the filters and resolved display names
 * @returns {Markup} The list
 */
const LogList = ({ log, filters, names }) => {
  const filtered = Boolean(
    filters.category ||
    filters.level !== 'info' ||
    filters.q ||
    filters.project ||
    filters.node ||
    filters.since
  );

  const empty = !log.loading && !log.entries.length;
  if (log.error && empty) {
    return null;
  }

  if (empty && !log.paging.next) {
    if (filtered) {
      return html`<${Card}
        ><${FilteredEmpty}
          title="No matching log entries"
          onReset=${() => setQuery({ category: null, level: null, q: null, project: null, node: null, since: null })}
      /><//>`;
    }
    return html`<${Card}
      ><${Empty} title="No log entries yet">
        ${filters.level === 'debug' ? null : html`<p class="muted small">Lower the severity to see more.</p>`}
      <//><//
    >`;
  }
  return html`<${LogTable}
    rows=${log.entries.map(entry => toRow(entry, names))}
    busy=${log.loading}
    paging=${log.loading ? null : { ...log.paging, count: log.entries.length }}
  /> `;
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
  const projects = useProjects();
  /** @type {any[]} */
  const nodeList = nodes.data?.nodes ?? [];
  const names = useLogNames(log.entries, [
    ...nodeList,
    ...(projects.data?.projects ?? []),
  ]);
  return html`<${PageHeader}
      title="Logs"
      badge=${html`<${LiveBadge} />`}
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
    <${LogList} log=${log} filters=${filters} names=${names} />`;
};
