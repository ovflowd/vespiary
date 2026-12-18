import { location } from '../../lib/router.mjs';
import { HISTORY_PAGE, HISTORY_STATES } from './history.mjs';

/**
 * @typedef {object} QueueQuery
 * @property {'active' | 'history'} view - The view shown
 * @property {string} project - The project filter
 * @property {string} state - The state filter
 * @property {string} q - Text the jobs' title, prompt, id or branch contains
 * @property {string} before - History cursor: jobs older than this id
 * @property {string} after - History cursor: jobs newer than this id
 */

/** The states the active view filters by; empty is any of them. */
export const ACTIVE_FILTER_STATES = [
  '',
  'queued',
  'leased',
  'running',
  'parked',
];

/** The longest search the server accepts. */
export const MAX_SEARCH = 200;

/**
 * Reads the view and filters from the URL.
 *
 * @returns {QueueQuery} View, filters and history cursor
 */
export const readQuery = () => {
  const query = location.value.query;
  const view = query.get('view') === 'history' ? 'history' : 'active';
  const state = query.get('state') ?? '';
  const states = view === 'history' ? HISTORY_STATES : ACTIVE_FILTER_STATES;

  // A hand-edited URL can name a state of the other view, which the select
  // cannot show and a history delete would refuse, or a search the server
  // would refuse.
  return {
    view,
    project: query.get('project') ?? '',
    state: states.includes(state) ? state : '',
    q: (query.get('q') ?? '').trim().slice(0, MAX_SEARCH),
    before: query.get('before') ?? '',
    after: query.get('after') ?? '',
  };
};

/**
 * The query string of a view's request: of GET /queue for the active view,
 * of a page of GET /jobs for the history.
 *
 * @param {QueueQuery} query - View, filters and history cursor
 * @returns {URLSearchParams} The parameters
 */
export const jobsParams = ({ view, project, state, q, before, after }) => {
  const params = new URLSearchParams();
  if (project) {
    params.set('project', project);
  }

  if (q) {
    params.set('q', q);
  }

  if (view === 'active') {
    if (state) {
      params.set('state', state);
    }

    return params;
  }

  for (const item of state ? [state] : HISTORY_STATES) {
    params.append('state', item);
  }

  params.set('limit', String(HISTORY_PAGE));
  if (before) {
    params.set('before', before);
  } else if (after) {
    params.set('after', after);
  }

  return params;
};

/**
 * The URL change of a new filter value: back on the first page of the
 * history.
 *
 * @param {'project' | 'state' | 'q'} key - The filter
 * @param {string} value - Its new value, empty for none
 * @returns {Record<string, string | null>} What `setQuery` sets
 */
export const filterChange = (key, value) => ({
  [key]: value,
  before: null,
  after: null,
});
