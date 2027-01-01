/**
 * Which switches of a narrowed token open each MCP tool and prompt, and what
 * the route tags (`route-tags.mjs`) are made with. `catalogue.mjs` has the
 * switches. What has no entry is closed to such a token, so a new route or
 * tool is closed until somebody tags it.
 */

/**
 * @typedef {object} Tag
 * @property {readonly string[]} any - The boxes that open it
 * @property {readonly string[]} with - Further boxes that count there: a second
 * permission its handler asks, or what a read says the caller may do
 * @property {readonly string[]} [all] - Reads it takes all of, for free text
 * that cannot be cut to some
 */

/**
 * What the feeds and free text are about. Somebody's words may be about any of
 * them, so what cannot be cut takes all.
 */
export const WORK_READS = Object.freeze([
  'jobs:read',
  'queue:read',
  'requests:read',
  'approvals:read',
  'machines:read',
  'projects:read',
]);

/**
 * What decides which notices, alerts and buttons a read shows. A person's
 * token from before switches reads them with every permission it lists.
 */
export const ACTING = [
  'jobs:write',
  'queue:write',
  'requests:write',
  'approvals:write',
  'landings:write',
  'machines:write',
  'runners:write',
  'projects:write',
  'settings:write',
  'cleanup:write',
  'server-approvals:write',
  'delete:write',
];

/**
 * One entry for several routes or tools.
 *
 * @param {string} any - The boxes that open them, space separated
 * @param {string | readonly string[]} also - The further boxes that count
 * @param {string[]} names - The routes (`GET /jobs`, under `/api/v1` unless the
 * path starts with `~`) or tool names
 * @param {readonly string[]} [all] - The reads all of which they take
 * @returns {{ names: string[], tag: Tag }} The entry
 */
export const tag = (any, also, names, all) => ({
  names,
  tag: Object.freeze({
    any: Object.freeze(any.split(' ')),
    with: Object.freeze(
      typeof also === 'string' ? also.split(' ').filter(Boolean) : [...also]
    ),
    ...(all && { all }),
  }),
});

export const ACTIVITY = 'activity:read';
export const RUNNERS = 'runners:read runners:write';
export const MERGE = 'merge:read jobs:write machines:write projects:write';
export const QUEUE_RUN = 'queue:write machines:write';
export const DECIDE = 'jobs:write projects:write server-approvals:write';

const TOOL_ENTRIES = [
  tag('jobs:read', '', [
    'jobs_list',
    'job_get',
    'job_output',
    'job_result',
    'review_context',
    'review_allowance',
    'issue_lookup',
  ]),
  tag('jobs:read', 'cleanup:write', ['followups_list']),
  tag('queue:read', '', ['queue_list', 'jobs_unacked']),
  tag('requests:read', '', ['list_requests', 'my_requests', 'get_replies']),
  tag(
    'approvals:read',
    `approvals:write landings:write cleanup:write ${DECIDE}`,
    ['approvals_pending']
  ),
  tag('machines:read', '', ['nodes_list', 'node_get', 'orchestrators_list']),
  tag(RUNNERS, '', ['runners_list', 'runner_get']),
  tag('runners:write', '', ['runner_control']),
  tag('projects:read', '', ['list_projects', 'git_overview']),
  tag('projects:read projects:write', 'projects:write', [
    'git_policy',
    'merge_queue_settings',
  ]),
  tag(MERGE, '', ['merge_queue_list']),
  tag('jobs:write machines:write projects:write', '', ['merge_queue_add']),
  tag('settings:read', '', [
    'list_integrations',
    'search_models',
    'accounts_status',
    'updates_status',
  ]),
  tag('people:read', '', ['list_people']),
  tag(ACTIVITY, '', ['get_live_status', 'usage_summary', 'usage_limits']),
  tag(ACTIVITY, ACTING, ['list_notifications']),
  tag(ACTIVITY, '', ['get_status'], WORK_READS),
  tag('memory:read', '', ['memory_search']),
  tag('audit:read', '', ['audit_list']),
  tag('queue:write', '', ['queue_enqueue', 'job_rerun', 'job_run_again']),
  // `projects:write` lends `manage`, which `confirmsOwn` asks before it takes
  // a client's own yes to a destructive call.
  tag(QUEUE_RUN, 'projects:write', [
    'queue_park',
    'queue_move',
    'queue_set_priority',
    'queue_resume',
    'job_retry',
    'queue_cancel',
  ]),
  tag('machines:write', 'projects:write', [
    'queue_clear',
    'node_drain',
    'node_undrain',
  ]),
  tag('requests:write', 'jobs:write', ['post_request']),
  tag('approvals:write', DECIDE, ['approval_deny']),
  tag('cleanup:write', '', [
    'job_delete',
    'approval_cancel',
    'followups_clean_up',
    'request_reply',
    'reply',
    'request_close',
    'notify_humans',
  ]),
  tag('projects:write', '', ['git_cleanup']),
];

/** @type {ReadonlyMap<string, Tag>} */
export const TOOL_TAGS = new Map(
  TOOL_ENTRIES.flatMap(entry =>
    entry.names.map(name => /** @type {const} */ ([name, entry.tag]))
  )
);

/** @type {ReadonlyMap<string, Tag>} */
export const PROMPT_TAGS = new Map([
  ['triage_queue', tag('queue:read', '', []).tag],
  ['pending_approvals', tag('approvals:read', '', []).tag],
]);

/**
 * @param {readonly string[]} boxes - The boxes of a token
 * @param {Tag | undefined} found - The tag of what it calls
 * @returns {string[] | null} The boxes that count there, or null when the token
 * may not call it
 */
export const lentBoxes = (boxes, found) => {
  if (
    !found?.any.some(box => boxes.includes(box)) ||
    !(found.all ?? []).every(box => boxes.includes(box))
  ) {
    return null;
  }

  return [...new Set([...found.any, ...found.with])].filter(box =>
    boxes.includes(box)
  );
};
