import { useEffect, useRef } from 'preact/hooks';

import { SearchField } from '../../../components/fields/search-field.mjs';
import { SelectField } from '../../../components/fields/select-field.mjs';
import { FilteredEmpty } from '../../../components/filtered-empty.mjs';
import { FilterBar } from '../../../components/list-controls.mjs';
import { RowCards } from '../../../components/row-cards.mjs';
import { SkeletonRow } from '../../../components/skeleton.mjs';
import { Card } from '../../../components/ui/card.mjs';
import { Empty } from '../../../components/ui/empty.mjs';
import { ErrorNotice } from '../../../components/ui/error-notice.mjs';
import { Time } from '../../../components/ui/time.mjs';
import { api } from '../../../lib/api.mjs';
import { DASH, plural, sentenceCase } from '../../../lib/format.mjs';
import { html } from '../../../lib/html.mjs';
import {
  arrangeJobs,
  nextSort,
  readFilters,
  RESULTS,
  SORT_OPTIONS,
  sortedBy,
} from '../../../lib/job-history.mjs';
import { sizes } from '../../../lib/pagination.mjs';
import { location, setQuery } from '../../../lib/router.mjs';
import { usePagination } from '../../../lib/use-pagination.mjs';
import { useResource } from '../../../lib/use-resource.mjs';
import { JobLink, ranFor } from './github-runners.mjs';

/** @import { Markup } from '../../../types.d.ts' */

/** The columns, by what each sorts by. */
const COLUMNS = /** @type {const} */ ([
  ['started', 'Started'],
  ['slot', 'Slot'],
  ['job', 'Job'],
  ['for', 'For'],
  ['result', 'Result'],
]);

/** A job is a whole card on a phone, so a page starts with the fewest. */
const PAGE_SIZE = sizes[0];

/**
 * Shows every job again, in the order already chosen.
 *
 * @returns {void} No value
 */
const reset = () => setQuery({ q: null, result: null, slot: null, page: null });

/**
 * @param {string} name - A parameter of the address
 * @returns {(value: string) => void} Its change handler
 */
const set = name => value => setQuery({ [name]: value || null, page: null });

/**
 * A column of the table, its header a button that sorts by it.
 *
 * @param {readonly [string, string]} column - What it sorts by, and its title
 * @param {string} sort - The sort applied
 * @returns {{ label: Markup, sort: string | undefined }} The column
 */
const sortable = ([column, label], sort) => {
  const { column: by, descending } = sortedBy(sort);
  const applied = by === column;
  const arrow = descending ? ' ↓' : ' ↑';
  const order = descending ? 'descending' : 'ascending';

  return {
    label: html`<button
      type="button"
      class="small ghost"
      onClick=${() => set('sort')(nextSort(sort, column))}
    >
      ${label}${applied ? arrow : ''}
    </button>`,
    sort: applied ? order : undefined,
  };
};

/**
 * The search and filters of the history. Its sort select shows only where the
 * table is cards, with no headers to sort by.
 *
 * @param {{ filters: ReturnType<typeof readFilters>, jobs: any[], shown:
 * number }} props - What applies, the whole history and how many jobs match
 * @returns {Markup} The filter row
 */
const JobFilters = ({ filters, jobs, shown }) => {
  const { q, result, slot, sort } = filters;
  const slots = [
    ...new Set([...jobs.map(job => String(job.slot)), ...(slot ? [slot] : [])]),
  ].toSorted((a, b) => Number(a) - Number(b));
  const all = plural(jobs.length, 'job');

  return html`<${FilterBar}
    label="Filter jobs"
    active=${[result, slot].filter(Boolean).length}
    summary=${html`<span class="muted small" aria-live="polite"
      >${shown === jobs.length ? all : `${shown} of ${all}`}</span
    >`}
  >
    <${SearchField}
      label="Search"
      value=${q}
      onChange=${set('q')}
      placeholder="Repo or job"
      maxLength=${200}
    />
    <${SelectField}
      label="Result"
      value=${result}
      onChange=${set('result')}
      options=${[{ value: '', label: 'Any' }, ...RESULTS.map(value => ({ value, label: sentenceCase(value) }))]}
    />
    <${SelectField}
      label="Slot"
      value=${slot}
      onChange=${set('slot')}
      options=${[{ value: '', label: 'Any' }, ...slots]}
    />
    <${SelectField}
      label="Sort"
      name="sort"
      value=${sort}
      onChange=${set('sort')}
      options=${SORT_OPTIONS}
    />
  <//>`;
};

/**
 * @param {{ job: any }} props - A finished job
 * @returns {Markup} Its row
 */
const JobRow = ({ job }) =>
  html`<tr>
    <td data-label="Started"><${Time} at=${job.startedAt} /></td>
    <td data-label="Slot">${job.slot}</td>
    <th scope="row"><${JobLink} job=${job} /></th>
    <td data-label="For" class="nowrap">${ranFor(job)}</td>
    <td class="row-state">
      ${sentenceCase(job.result ?? DASH)}${job.cancelledBy ? ` (${job.cancelledBy})` : ''}
    </td>
  </tr>`;

/**
 * The last jobs a GitHub pool ran, a page at a time, with search, filters and
 * sorting over all of them.
 *
 * @param {{ jobs: any[] }} props - The jobs, newest first
 * @returns {Markup} The history
 */
export const JobHistory = ({ jobs }) => {
  const filters = readFilters(location.value.query);
  const shown = arrangeJobs(jobs, filters);
  const { offset, size, anchor, footer } = usePagination(
    shown.length,
    '',
    'Job history pages',
    PAGE_SIZE
  );

  if (jobs.length === 0) {
    return html`<${Card}><${Empty} title="No jobs yet" /><//>`;
  }

  return html`<div class="stack job-history">
    <${JobFilters} filters=${filters} jobs=${jobs} shown=${shown.length} />
    ${
      shown.length === 0
        ? html`<${Card}>
            <${FilteredEmpty} title="No matching jobs" onReset=${reset} />
          <//>`
        : html`<div>
            ${anchor}<${RowCards}
              card=${true}
              caption="Recent jobs"
              columns=${COLUMNS.map(column => sortable(column, filters.sort))}
              footer=${footer}
            >
              ${shown.slice(offset, offset + size).map(job => html`<${JobRow} job=${job} />`)}
            <//>
          </div>`
    }
  </div>`;
};

/**
 * The pool's detail, read again on each report of the pool. What shows stays
 * meanwhile, so a search being typed is not lost.
 *
 * @param {any} pool - The pool
 * @returns {ReturnType<typeof useResource<any>>} The detail
 */
const usePoolDetail = pool => {
  const detail = useResource(
    signal => api.get(`/runners/${encodeURIComponent(pool.name)}`, { signal }),
    [pool.name]
  );
  const seen = useRef(pool.observedAt);

  useEffect(() => {
    if (seen.current !== pool.observedAt) {
      seen.current = pool.observedAt;
      void detail.reload();
    }
  }, [pool.observedAt]);

  return detail;
};

/**
 * A GitHub pool's recent jobs, from the pool's own route.
 *
 * @param {{ pool: any }} props - The pool
 * @returns {Markup} The history
 */
export const GithubJobs = ({ pool }) => {
  const detail = usePoolDetail(pool);

  if (detail.loading) {
    return html`<${SkeletonRow} />`;
  }

  return html`<${ErrorNotice} error=${detail.error} retry=${detail.reload} />
    ${detail.data && html`<${JobHistory} jobs=${detail.data.jobs ?? []} />`}`;
};
