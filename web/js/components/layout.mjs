import { useEffect, useRef, useState } from 'preact/hooks';

import { actorLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { CONNECTION_TEXT, connection } from '../lib/live.mjs';
import { pageAllowed } from '../lib/rights.mjs';
import { href, location } from '../lib/router.mjs';
import { authState, signOut } from '../lib/session.mjs';
import { status } from '../lib/status.mjs';
import { cycleTheme, theme } from '../lib/theme.mjs';
import { toastError } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';
import { Badge } from './ui.mjs';

/** @import { Markup, NavItem, Rights, Status, Tone } from '../types.d.ts' */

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
 * Requests waiting for the orchestrator.
 *
 * @param {Status} current - GET /status
 * @returns {number} Open requests
 */
const openRequests = current => current.requests.open;

/**
 * Approvals waiting for a human.
 *
 * @param {Status} current - GET /status
 * @returns {number} Pending approvals
 */
const pendingApprovals = current => current.approvals.pending;

/** @type {NavItem[]} */
export const NAV = [
  { path: '/', label: 'Overview', icon: 'overview', group: 'Operate' },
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
    count: openRequests,
  },
  {
    path: '/approvals',
    label: 'Approvals',
    icon: 'approvals',
    group: 'Operate',
    count: pendingApprovals,
  },
  { path: '/usage', label: 'Usage', icon: 'usage', group: 'Observe' },
  { path: '/nodes', label: 'Nodes', icon: 'nodes', group: 'Observe' },
  { path: '/runners', label: 'Runners', icon: 'runners', group: 'Observe' },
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
  {
    path: '/people',
    label: 'People',
    icon: 'people',
    group: 'Configure',
  },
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
      NAV.filter(item => pageAllowed(item.path, current)),
      item => item.group
    )
  ).map(([group, items = []]) => [group, items]);

/** @type {Record<string, Tone>} */
const CONNECTION_TONES = { connecting: 'warn', open: 'ok', offline: 'danger' };
const THEME_TEXT = {
  system: 'Theme: system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};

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
 * One entry of the sidebar, with its count badge.
 *
 * @param {{ item: NavItem }} props - The entry
 * @returns {Markup} The list item
 */
const NavLink = ({ item }) => {
  const current = status.value;
  const count = current && item.count ? item.count(current) : 0;

  return html`<li>
    <a
      href=${href(item.path)}
      aria-current=${isCurrent(item.path) ? 'page' : undefined}
    >
      <${Icon} name=${item.icon} />
      <span>${item.label}</span>
      ${count > 0 ? html`<span class="count" aria-label=${`${count} active`}>${count}</span>` : null}
    </a>
  </li>`;
};

/**
 * The grouped page navigation.
 *
 * @returns {Markup} The nav element
 */
export const Navigation = () =>
  html`<nav aria-label="Main">
    ${navGroups().map(
      ([group, items]) =>
        html`<div class="nav-group" id=${`nav-${group}`}>${group}</div>
          <ul class="nav" aria-labelledby=${`nav-${group}`}>
            ${items.map(item => html`<${NavLink} item=${item} />`)}
          </ul>`
    )}
  </nav>`;

/**
 * Connection state, this node, who is signed in, and the theme and sign-out
 * buttons.
 *
 * @returns {Markup} The sidebar footer
 */
const SidebarFooter = () => {
  const current = status.value;
  const user = authState.value?.user;
  const actor = user?.actor;
  const passkey = actorLabel(actor);
  const signedIn = user?.person ? `${user.person.name} · ${passkey}` : passkey;

  return html`<div class="sidebar-footer">
    <span role="status">
      <${Badge} tone=${CONNECTION_TONES[connection.value]}>
        ${CONNECTION_TEXT[connection.value]}
      <//>
    </span>
    ${
      current
        ? html`<span
              >${current.node.name} ·
              ${current.node.mode}${current.node.leader ? ' · leader' : ''}</span
            >
            <span>v${current.node.version}</span>`
        : null
    }
    <span class="truncate" title=${actor}>${signedIn}</span>
    <div class="row">
      <button
        type="button"
        class="small"
        onClick=${cycleTheme}
        aria-label=${`${THEME_TEXT[theme.value]}. Change theme`}
      >
        <${Icon}
          name=${theme.value === 'dark' ? 'moon' : 'sun'}
        />${THEME_TEXT[theme.value]}
      </button>
      <button type="button" class="small" onClick=${signOutOrToast}>
        <${Icon} name="logout" />Sign out
      </button>
    </div>
  </div>`;
};

/**
 * Signs out; a failure becomes a toast.
 *
 * @returns {Promise<void>}
 */
const signOutOrToast = async () => {
  try {
    await signOut();
  } catch (error) {
    toastError(error);
  }
};

/**
 * Closes the mobile navigation on every page change, and moves focus to the new
 * page's title: not on first load, nor when the path changed to another tab of
 * the same page.
 *
 * @param {(open: boolean) => void} setNavOpen - Opens or closes the navigation
 * @returns {void}
 */
const usePageFocus = setNavOpen => {
  const first = useRef(true);
  const { path, keepFocus } = location.value;
  useEffect(() => {
    setNavOpen(false);

    if (first.current) {
      first.current = false;

      return;
    }

    // A click does not focus a button in every browser, so the page says
    // when it stays.
    if (keepFocus) {
      return;
    }

    requestAnimationFrame(() => {
      // The arrow keys on a tab list whose page keeps the tab in the path
      // (Integrations) must keep moving along the tabs.
      if (document.activeElement?.getAttribute('role') === 'tab') {
        return;
      }

      document.getElementById('page-title')?.focus();
    });
  }, [path]);
};

/**
 * Closes the open mobile navigation on Escape.
 *
 * @param {boolean} navOpen - Whether the navigation is open
 * @param {(open: boolean) => void} setNavOpen - Opens or closes the navigation
 * @returns {void}
 */
const useEscapeCloses = (navOpen, setNavOpen) => {
  useEffect(() => {
    if (!navOpen) {
      return undefined;
    }

    /** @param {KeyboardEvent} event - Any key press */
    const onKey = event => {
      if (event.key === 'Escape') {
        setNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen]);
};

/**
 * Moves focus to the main content (the skip link's target is not a hash route).
 *
 * @param {Event} event - The skip link's click
 * @returns {void}
 */
const skipToContent = event => {
  event.preventDefault();
  document.getElementById('main')?.focus();
};

/**
 * The signed-in frame: skip link, top bar and sidebar on small screens, and the
 * page.
 *
 * @param {{ children: Markup }} props - The page
 * @returns {Markup} The shell
 */
export const Shell = ({ children }) => {
  const [navOpen, setNavOpen] = useState(false);
  usePageFocus(setNavOpen);
  useEscapeCloses(navOpen, setNavOpen);
  const instance = authState.value?.instance.name ?? 'Vespiary';

  return html`<div class="shell" data-nav=${navOpen ? 'open' : 'closed'}>
    <a class="skip-link" href="#main" onClick=${skipToContent}
      >Skip to content</a
    >
    <div class="topbar">
      <button
        type="button"
        class="ghost icon"
        aria-label="Open navigation"
        aria-expanded=${navOpen}
        aria-controls="sidebar"
        onClick=${() => setNavOpen(true)}
      >
        <${Icon} name="menu" />
      </button>
      <strong>${instance}</strong>
    </div>
    ${navOpen ? html`<button type="button" class="scrim" aria-label="Close navigation" onClick=${() => setNavOpen(false)}></button>` : null}
    <aside class="sidebar" id="sidebar">
      <a class="brand" href=${href('/')}>
        <img src="/ui/favicon.svg" alt="" />
        <span>Vespiary<small>${instance}</small></span>
      </a>
      <${Navigation} />
      <${SidebarFooter} />
    </aside>
    <main class="main" id="main" tabindex="-1">${children}</main>
  </div>`;
};
