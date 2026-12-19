import { useContext, useEffect, useRef, useState } from 'preact/hooks';

import {
  chatAvailable,
  chatIdentity,
  chatOpen,
  chatPreference,
  followChat,
  OPEN_KEY,
  resetChat,
} from '../lib/chat.mjs';
import { RELEASES_URL } from '../lib/constants.mjs';
import { actorLabel } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { CONNECTION_TEXT, connection } from '../lib/live.mjs';
import { pageAllowed } from '../lib/rights.mjs';
import { href, location } from '../lib/router.mjs';
import { authState, signOut } from '../lib/session.mjs';
import { status } from '../lib/status.mjs';
import { cycleTheme, theme } from '../lib/theme.mjs';
import { toastError } from '../lib/toast.mjs';
import { TunnelContext, tunnelState } from '../lib/tunnel.mjs';
import { chatShortcut } from './chat/dock.mjs';
import { ChatButton, ChatDock } from './chat/panel.mjs';
import { Icon } from './icons.mjs';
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
const NAV = [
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
      NAV.filter(item => pageAllowed(item.path, current)),
      item => item.group
    )
  ).map(([group, items = []]) => [group, items]);

const THEME_TEXT = {
  system: 'Theme: system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};
const THEME_ICONS = { system: 'monitor', light: 'sun', dark: 'moon' };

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
  const tunnel = useContext(TunnelContext);
  const hub = item.path === '/tunnel' ? tunnel : null;
  const state = hub ? tunnelState(hub.data, hub.error) : undefined;
  const count =
    hub?.data?.connected ?? (current && item.count ? item.count(current) : 0);

  return html`<li>
    <a
      href=${href(item.path)}
      aria-current=${isCurrent(item.path) ? 'page' : undefined}
    >
      ${state ? html`<i class="tunnel-icon" data-state=${state}><${Icon} name=${item.icon} /><span class="sr-only">${state}</span></i>` : html`<${Icon} name=${item.icon} />`}
      <span>${item.label}</span>
      ${count > 0 || hub?.data?.transport === 'hub' ? html`<span class="count" aria-label=${`${count} active`}>${count}</span>` : null}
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
 * Up to two letters for an avatar: the first and last word's initials.
 *
 * @param {string} name - A person's name, or a passkey's label
 * @returns {string} e.g. `CW` for Claudio Wunder, `?` for nothing
 */
export const initials = name => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    words.length > 1
      ? [words[0]?.[0], words.at(-1)?.[0]]
      : [...(words[0] ?? '')].slice(0, 2);

  return letters.join('').toUpperCase() || '?';
};

/**
 * This node: the event stream's state as a dot, its name and version, and
 * its mode and role. The state's word leads the second line unless the
 * stream is live, so the name keeps its room; screen readers always hear it.
 *
 * @returns {Markup} The node block
 */
const NodeBlock = () => {
  const current = status.value;
  const state = connection.value;
  const node = current?.node;
  const tags = node
    ? [...new Set([node.mode, node.leader ? 'leader' : null])].filter(Boolean)
    : [];

  return html`<div class="footer-node">
    <div class="footer-node-line">
      <span role="status" class=${classes('live-indicator', state)}>
        <span class="live-dot" aria-hidden="true"></span>
        <span class="sr-only">${CONNECTION_TEXT[state]}</span>
      </span>
      ${node ? html`<strong class="truncate">${node.name}</strong>` : null}
      ${
        node
          ? html`<a
              class="footer-version"
              href=${`${RELEASES_URL}/tag/v${node.version}`}
              target="_blank"
              rel="noopener"
              aria-label=${`v${node.version} release notes`}
              >v${node.version}</a
            >`
          : null
      }
    </div>
    ${
      tags.length > 0 || state !== 'open'
        ? html`<div class="footer-tags">
            ${
              state === 'open'
                ? null
                : html`<span
                    class=${classes('live-indicator', state)}
                    aria-hidden="true"
                    >${CONNECTION_TEXT[state]}</span
                  >`
            }
            ${tags.map(tag => html`<span>${tag}</span>`)}
          </div>`
        : null
    }
  </div>`;
};

/**
 * Who is signed in, with the passkey in a tooltip, and the theme and
 * sign-out buttons.
 *
 * @returns {Markup} The user row
 */
const UserRow = () => {
  const user = authState.value?.user;
  const passkey = actorLabel(user?.actor);
  const name = user?.person?.name ?? passkey;
  const who = html`<span class="avatar" aria-hidden="true"
      >${initials(name)}</span
    ><span class="truncate">${name}</span>`;

  return html`<div class="footer-user">
    ${
      user?.person && passkey
        ? html`<${Tooltip} content=${`${name} · Passkey: ${passkey}`}>
            <button type="button" class="footer-who">${who}</button>
          <//>`
        : html`<span class="footer-who" title=${name}>${who}</span>`
    }
    ${chatAvailable() ? html`<${ChatButton} class="small" />` : null}
    <${Tooltip} content=${THEME_TEXT[theme.value]}>
      <button
        type="button"
        class="ghost icon small"
        onClick=${cycleTheme}
        aria-label="Change theme"
      >
        <${Icon} name=${THEME_ICONS[theme.value]} />
      </button>
    <//>
    <${Tooltip} content="Sign out">
      <button
        type="button"
        class="ghost icon small"
        onClick=${signOutOrToast}
        aria-label="Sign out"
      >
        <${Icon} name="logout" />
      </button>
    <//>
  </div>`;
};

/**
 * Connection state and this node, then who is signed in with the theme and
 * sign-out buttons.
 *
 * @returns {Markup} The sidebar footer
 */
export const SidebarFooter = () =>
  html`<div class="sidebar-footer">
    <${NodeBlock} />
    <${UserRow} />
  </div>`;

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
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('dialog[open]')
      ) {
        event.preventDefault();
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
 * Follows the signed-in person's chat while they have one, and opens or
 * closes it with Ctrl+Shift+. (⌘⇧. on a Mac). Without one, the draft goes.
 *
 * @param {boolean} available - Whether they have a chat
 * @returns {void}
 */
const useChat = available => {
  const identity = chatIdentity.value;
  useEffect(() => {
    if (!available) {
      resetChat();

      return undefined;
    }

    chatOpen.value = chatPreference(OPEN_KEY) === 'true';
    const stop = followChat();
    window.addEventListener('keydown', chatShortcut);

    return () => {
      stop();
      window.removeEventListener('keydown', chatShortcut);
    };
  }, [available, identity]);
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
  const chat = chatAvailable();
  useChat(chat);

  return html`<div
    class="shell"
    data-nav=${navOpen ? 'open' : 'closed'}
    data-chat=${chat && chatOpen.value ? 'open' : 'closed'}
  >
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
      ${chat ? html`<${ChatButton} class="topbar-chat" />` : null}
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
    ${chat ? html`<${ChatDock} key=${chatIdentity.value} />` : null}
    <main class="main" id="main" tabindex="-1">${children}</main>
  </div>`;
};
