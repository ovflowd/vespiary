/**
 * Filtering and sorting of a runner pool's job history, kept in the address:
 * `q`, `result`, `slot` and `sort`. The API gives the whole history at once,
 * so what is done here covers all of it.
 */

/** The results a finished job can have. */
export const RESULTS = ['completed', 'cancelled', 'ended'];

/** The sort without a `sort` in the address: the newest job first. */
export const DEFAULT_SORT = '-started';

/** Every sort the column headers give, as the phone's select lists them. */
export const SORT_OPTIONS = [
  { value: '', label: 'Newest' },
  { value: 'started', label: 'Oldest' },
  { value: '-for', label: 'Longest' },
  { value: 'for', label: 'Shortest' },
  { value: 'job', label: 'Job A–Z' },
  { value: '-job', label: 'Job Z–A' },
  { value: 'slot', label: 'Slot, low first' },
  { value: '-slot', label: 'Slot, high first' },
  { value: 'result', label: 'Result A–Z' },
  { value: '-result', label: 'Result Z–A' },
];

/** What a column sorts by first. */
const FIRST = /** @type {Record<string, string>} */ ({
  started: DEFAULT_SORT,
  slot: 'slot',
  job: 'job',
  for: '-for',
  result: 'result',
});

/**
 * @param {any} job - A job
 * @returns {string} Its repository and workflow, as the table shows them
 */
const nameOf = job => `${job.repo ?? ''} ${job.workflow ?? ''}`;

/**
 * @param {string} value - A parameter of the address
 * @param {string[]} known - What it may be
 * @returns {string} The value, or empty for one that is not known
 */
const oneOf = (value, known) => (known.includes(value) ? value : '');

/**
 * The filters of the address. A result or sort nothing here offers is left
 * out, so the fields always show what applies.
 *
 * @param {URLSearchParams} query - The query of the address
 * @returns {{ q: string, result: string, slot: string, sort: string }} Them
 */
export const readFilters = query => ({
  q: query.get('q') ?? '',
  result: oneOf(query.get('result') ?? '', RESULTS),
  slot: /^\d+$/.test(query.get('slot') ?? '') ? String(query.get('slot')) : '',
  sort: oneOf(
    query.get('sort') ?? '',
    SORT_OPTIONS.map(option => option.value)
  ),
});

/**
 * @param {string} sort - The sort applied, empty for the default
 * @returns {{ column: string, descending: boolean }} What it sorts by
 */
export const sortedBy = sort => {
  const key = sort || DEFAULT_SORT;
  const descending = key.startsWith('-');

  return { column: descending ? key.slice(1) : key, descending };
};

/**
 * The sort a column header gives when activated: the column's own first
 * direction, then the other one.
 *
 * @param {string} sort - The sort applied
 * @param {string} column - The column
 * @returns {string} The new sort, empty for the default
 */
export const nextSort = (sort, column) => {
  const first = FIRST[column] ?? column;
  const other = first.startsWith('-') ? column : `-${column}`;
  const next = (sort || DEFAULT_SORT) === first ? other : first;

  return next === DEFAULT_SORT ? '' : next;
};

/**
 * @param {any} job - A job
 * @param {string} column - The column
 * @returns {string | number} What the column compares
 */
const valueOf = (job, column) => {
  switch (column) {
    case 'slot':
      return job.slot ?? 0;
    case 'job':
      return nameOf(job);
    case 'for':
      return (job.endedAt ?? Date.now()) - (job.startedAt ?? Date.now());
    case 'result':
      return job.result ?? '';
    default:
      return job.startedAt ?? 0;
  }
};

/**
 * @param {string | number} a - A value
 * @param {string | number} b - Another
 * @returns {number} Their order
 */
const compare = (a, b) =>
  typeof a === 'string' ? a.localeCompare(String(b)) : a - Number(b);

/**
 * The jobs the filters keep, in the order of the sort. Jobs that compare
 * equal stay newest first.
 *
 * @param {any[]} jobs - The history, newest first
 * @param {ReturnType<typeof readFilters>} filters - What to keep, and how to
 * order it
 * @returns {any[]} The jobs
 */
export const arrangeJobs = (jobs, { q, result, slot, sort }) => {
  const wanted = q.trim().toLowerCase();
  const { column, descending } = sortedBy(sort);
  const direction = descending ? -1 : 1;

  return jobs
    .filter(
      job =>
        (!result || job.result === result) &&
        (!slot || String(job.slot) === slot) &&
        nameOf(job).toLowerCase().includes(wanted)
    )
    .toSorted(
      (a, b) => direction * compare(valueOf(a, column), valueOf(b, column))
    );
};
