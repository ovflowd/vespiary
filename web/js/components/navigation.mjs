import { useContext } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { pageAllowed, wizardOpen } from '../lib/rights.mjs';
import { href, location } from '../lib/router.mjs';
import { status } from '../lib/status.mjs';
import { TunnelContext, tunnelState } from '../lib/tunnel.mjs';
import { Icon } from './icons.mjs';
import { MergeCount } from './merge-badge.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup, NavItem, Rights, Status } from '../types.d.ts' */

/**
 * Jobs that are queued or held by a node.
 *
 * @param {Status} current - GET /status
 * @returns {number} Queued, leased and running jobs
 */
const activeJobs = current =>
  (current.jobs.queued ?? 0) +
  (current.jobs.running ?? 0) +
  (current.jobs.leased ?? 0);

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

/** @type {NavItem[]} */
const NAV = [
  { path: '/', label: 'Overview', icon: 'overview', group: 'Operate' },
  {
    path: '/memory',
    label: 'Memory',
    icon: 'memory',
    group: 'Operate',
    count: suggestedMemories,
  },
  {
    path: '/followups',
    label: 'Follow-ups',
    icon: 'flag',
    group: 'Operate',
    count: followupsToDecide,
  },
  {
    path: '/queue',
    label: 'Queue',
    icon: 'queue',
    group: 'Operate',
    count: activeJobs,
  },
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
  },
  {
    path: '/approvals',
    label: 'Approvals',
    icon: 'approvals',
    group: 'Operate',
    count: pendingApprovals,
  },
  { path: '/logs', label: 'Logs', icon: 'logs', group: 'Observe' },
  { path: '/usage', label: 'Usage', icon: 'usage', group: 'Observe' },
  { path: '/nodes', label: 'Nodes', icon: 'nodes', group: 'Observe' },
  { path: '/tunnel', label: 'Tunnel', icon: 'link', group: 'Observe' },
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
    path: '/security',
    label: 'Security',
    icon: 'security',
    group: 'Configure',
  },
  { path: '/setup', label: 'Setup wizard', icon: 'setup', group: 'Configure' },
];

/**
 * The sidebar's groups of pages, without those the signed-in person may not
 * open.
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
          (item.path !== '/setup' || wizardOpen())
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
 * Shows the route count, including zero on a tunnel hub, and on the Queue the
 * merges beside its jobs.
 *
 * @param {{ path: string, count: number, showZero: boolean }} props - Badge data
 * @returns {Markup} The badges when visible
 */
const NavCount = ({ path, count, showZero }) =>
  html`${
    count > 0 || showZero
      ? html`<span
          class=${path === '/queue' ? 'count icon-count' : 'count'}
          data-tone=${path === '/queue' ? 'info' : undefined}
          aria-label=${`${count} active`}
          >${path === '/queue' && html`<${Icon} name="play" />`}${count}</span
        >`
      : null
  }${path === '/queue' && html`<${MergeCount} />`}`;

/**
 * One entry of the sidebar, with its count badge.
 *
 * @param {{ item: NavItem, compact: boolean }} props - The entry and layout
 * @returns {Markup} The list item
 */
const NavLink = ({ item, compact }) => {
  const current = status.value;
  const tunnel = useContext(TunnelContext);
  const hub = item.path === '/tunnel' ? tunnel : null;
  const state = hub ? tunnelState(hub.data, hub.error) : undefined;
  const count = hub?.data?.connected ?? (current && item.count?.(current)) ?? 0;

  return html`<li>
    <${Tooltip}
      content=${compact && item.label}
      description=${null}
      toggleOnClick=${false}
    >
      <a
        href=${href(item.path)}
        aria-current=${isCurrent(item.path) ? 'page' : undefined}
      >
        ${state ? html`<i class="tunnel-icon" data-state=${state}><${Icon} name=${item.icon} /><span class="sr-only">${state}</span></i>` : html`<${Icon} name=${item.icon} />`}
        <span class=${compact ? 'sr-only' : undefined}>${item.label}</span>
        <${NavCount}
          path=${item.path}
          count=${count}
          showZero=${hub?.data?.transport === 'hub'}
        />
      </a>
    <//>
  </li>`;
};

/**
 * The grouped page navigation.
 *
 * @param {{ compact?: boolean }} [props] - Whether to show icons alone
 * @returns {Markup} The nav element
 */
export const Navigation = ({ compact = false } = {}) =>
  html`<nav aria-label="Main" id="main-navigation">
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
