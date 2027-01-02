import { useContext } from 'preact/hooks';

import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { activeJobs, queueCounts } from '../lib/merge-queue.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { pageAllowed, wizardOpen } from '../lib/rights.mjs';
import { href, location } from '../lib/router.mjs';
import { status } from '../lib/status.mjs';
import {
  TunnelContext,
  tunnelConnectedCount,
  tunnelState,
} from '../lib/tunnel.mjs';
import { Icon } from './icons.mjs';
import { MergeCount } from './merge-badge.mjs';
import { markOverflow } from './tabs.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup, NavItem, Rights, Status } from '../types.d.ts' */

/**
 * Requests waiting for the signed-in owner.
 *
 * @param {Status} current - GET /status
 * @returns {number} Requests awaiting their reply
 */
const waitingForHuman = current => current.requests.waitingForHuman ?? 0;

/**
 * Approvals waiting for a human.
 *
 * @param {Status} current - GET /status
 * @returns {number} Pending approvals
 */
const pendingApprovals = current => current.approvals.pending;

/**
 * Suggested memories the signed-in person can accept or discard.
 *
 * @param {Status} current - GET /status
 * @returns {number} Pending suggestions
 */
const suggestedMemories = current => current.memories?.pending ?? 0;

/**
 * Follow-ups only a person can decide on.
 *
 * @param {Status} current - GET /status
 * @returns {number} Follow-ups agents cannot carry on with
 */
const followupsToDecide = current => current.followups?.person ?? 0;

/**
 * Jobs that have not ended.
 *
 * @param {Status} current - GET /status
 * @returns {number} As many as the Queue's active view lists
 */
const jobsToDo = current => activeJobs(current.jobs);

/** @type {NavItem[]} */
const NAV = [
  { path: '/', label: 'Overview', icon: 'overview', group: 'Operate' },
  {
    path: '/memory',
    label: 'Memory',
    icon: 'memory',
    group: 'Operate',
    count: suggestedMemories,
    counted: ['suggestion', 'suggestions'],
  },
  {
    path: '/followups',
    label: 'Follow-ups',
    icon: 'flag',
    group: 'Operate',
    count: followupsToDecide,
    counted: ['to decide'],
  },
  {
    path: '/queue',
    label: 'Queue',
    icon: 'queue',
    group: 'Operate',
    count: jobsToDo,
    counted: ['job', 'jobs'],
  },
  { path: '/tasks', label: 'Tasks', icon: 'tasks', group: 'Operate' },
  {
    path: '/orchestrator',
    label: 'Orchestrator',
    icon: 'orchestrator',
    group: 'Operate',
  },
  {
    path: '/requests',
    label: 'Requests',
    icon: 'requests',
    group: 'Operate',
    count: waitingForHuman,
    counted: ['waiting for you'],
  },
  {
    path: '/approvals',
    label: 'Approvals',
    icon: 'approvals',
    group: 'Operate',
    count: pendingApprovals,
    counted: ['waiting'],
  },
  { path: '/alerts', label: 'Alerts', icon: 'alert', group: 'Observe' },
  { path: '/logs', label: 'Logs', icon: 'logs', group: 'Observe' },
  { path: '/usage', label: 'Usage', icon: 'usage', group: 'Observe' },
  { path: '/nodes', label: 'Nodes', icon: 'nodes', group: 'Observe' },
  {
    path: '/tunnel',
    label: 'Tunnel',
    icon: 'link',
    group: 'Observe',
    counted: ['satellite connected', 'satellites connected'],
  },
  {
    path: '/primary',
    label: 'Primary',
    icon: 'history',
    group: 'Observe',
  },
  { path: '/updates', label: 'Updates', icon: 'updates', group: 'Observe' },
  {
    path: '/projects',
    label: 'Projects',
    icon: 'projects',
    group: 'Configure',
  },
  {
    path: '/integrations',
    label: 'Integrations',
    icon: 'integrations',
    group: 'Configure',
  },
  { path: '/people', label: 'People', icon: 'people', group: 'Configure' },
  {
    path: '/settings',
    label: 'Settings',
    icon: 'settings',
    group: 'Configure',
  },
  {
    path: '/system',
    label: 'System',
    icon: 'security',
    group: 'Configure',
  },
  { path: '/setup', label: 'Setup wizard', icon: 'setup', group: 'Configure' },
];

/**
 * The sidebar's groups of pages, without those the signed-in person may not
 * open, and those only a satellite has.
 *
 * @param {Rights} [current] - Their rights, the signed-in caller's by default
 * @returns {[string, NavItem[]][]} Each group with its pages
 */
export const navGroups = current =>
  Object.entries(
    Object.groupBy(
      NAV.filter(
        item =>
          pageAllowed(item.path, current) &&
          (item.path !== '/setup' || wizardOpen()) &&
          (item.path !== '/primary' || status.value?.node?.mode === 'satellite')
      ),
      item => item.group
    )
  ).map(([group, items = []]) => [group, items]);

/**
 * Whether a navigation entry is the page shown (job pages belong to the queue).
 *
 * @param {string} path - Path of the entry
 * @returns {boolean} True for the current page and the pages below it
 */
const isCurrent = path => {
  const current = location.value.path;
  if (path === '/') {
    return current === '/';
  }

  return (
    current === path ||
    current.startsWith(`${path}/`) ||
    (path === '/queue' && current.startsWith('/jobs/'))
  );
};

/**
 * What an entry shows besides its name: its count, unless that is zero, and
 * whether a node's tunnel is down, both in words too.
 *
 * @param {NavItem} item - The entry
 * @returns {{ count: number | null, alarm: boolean, said: string }} The count
 * to show, the warning, and their words
 */
const useNavState = item => {
  const current = status.value;
  const tunnel = useContext(TunnelContext);
  const [one = '', many = one] = item.counted ?? [];
  let count = (current && item.count?.(current)) || null;
  let alarm = false;
  if (item.path === '/tunnel' && tunnel) {
    const { data, error } = tunnel;
    count =
      (data?.transport === 'hub' && tunnelConnectedCount(data, error)) || null;
    alarm = tunnelState(data, error) === 'degraded';
  }

  return {
    count,
    alarm,
    said: [
      count !== null && plural(count, one, many),
      alarm && 'needs attention',
    ]
      .filter(Boolean)
      .join(', '),
  };
};

/**
 * One entry of the sidebar with what waits there: its count, the merges
 * beside the Queue's jobs, and a warning while a node's tunnel is down. The
 * compact sidebar's tooltip says all of it in words.
 *
 * @param {{ item: NavItem, compact: boolean }} props - The entry and layout
 * @returns {Markup} The list item
 */
const NavLink = ({ item, compact }) => {
  const { count, alarm, said } = useNavState(item);
  const merges = useMergeQueue().data;
  const queue = item.path === '/queue';
  const tunnel = item.path === '/tunnel';
  const words = [
    item.label,
    said,
    queue && queueCounts({}, merges).mergeText,
  ].filter(Boolean);

  return html`<li>
    <${Tooltip}
      content=${(compact || alarm || (tunnel && said)) && words.join(', ')}
      description=${null}
      toggleOnClick=${false}
    >
      <a
        href=${href(item.path)}
        aria-current=${isCurrent(item.path) ? 'page' : undefined}
      >
        <${Icon} name=${item.icon} />
        <span class=${compact ? 'sr-only' : undefined}>${item.label}</span>
        ${said && html`<span class="sr-only">, ${said}</span>`}
        ${alarm && html`<span class="nav-alarm"><${Icon} name="alert" /></span>`}
        ${count === null ? null : html`<span class=${tunnel ? 'count calm' : 'count'} data-tone=${queue ? 'info' : undefined} aria-hidden="true">${count}</span>`}
        ${queue && html`<${MergeCount} />`}
      </a>
    <//>
  </li>`;
};

/**
 * Keeps the marks of the ends the pages scroll past current. A ref callback,
 * so that every place that shows the pages has them.
 *
 * @param {HTMLElement} nav - The navigation
 * @returns {() => void} Stops watching it
 */
const followPages = nav => {
  /**
   * Marks the ends it scrolls past now.
   * @returns {void} No return value.
   */
  const mark = () => markOverflow(nav, true);
  const resized = new ResizeObserver(mark);
  for (const part of [nav, ...nav.children]) {
    resized.observe(part);
  }
  nav.addEventListener('scroll', mark, { passive: true });

  return () => {
    resized.disconnect();
    nav.removeEventListener('scroll', mark);
  };
};

/**
 * The grouped page navigation.
 *
 * @param {{ compact?: boolean }} [props] - Whether to show icons alone
 * @returns {Markup} The nav element
 */
export const Navigation = ({ compact = false } = {}) =>
  html`<nav
    aria-label="Main"
    id="main-navigation"
    data-tooltip-viewport
    ref=${followPages}
  >
    ${navGroups().map(
      ([group, items]) =>
        html`<div
            class=${compact ? 'sr-only' : 'nav-group'}
            id=${`nav-${group}`}
          >
            ${group}
          </div>
          <ul class="nav" aria-labelledby=${`nav-${group}`}>
            ${items.map(item => html`<${NavLink} key=${item.path} item=${item} compact=${compact} />`)}
          </ul>`
    )}
  </nav>`;
