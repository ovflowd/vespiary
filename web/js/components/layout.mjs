import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

import { chatAvailable, chatIdentity, chatOpen } from '../lib/chat.mjs';
import { RELEASES_URL } from '../lib/constants.mjs';
import { plural } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { CONNECTION_TEXT, connection } from '../lib/live.mjs';
import { queueCounts } from '../lib/merge-queue.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { href, location } from '../lib/router.mjs';
import { authState, signOut } from '../lib/session.mjs';
import { status } from '../lib/status.mjs';
import { cycleTheme, theme } from '../lib/theme.mjs';
import { toastError } from '../lib/toast.mjs';
import { IconButton } from './buttons.mjs';
import { useChat } from './chat/dock.mjs';
import { ChatButton, ChatDock } from './chat/panel.mjs';
import { Icon } from './icons.mjs';
import { JobPalette } from './job-palette.mjs';
import { Navigation } from './navigation.mjs';
import { Bell, Notifications } from './notifications.mjs';
import { Tooltip } from './tooltip.mjs';
import { FooterIdentity } from './user-link.mjs';

/** @import { Markup } from '../types.d.ts' */

const THEME_TEXT = {
  system: 'Theme: system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};
const THEME_ICONS = { system: 'monitor', light: 'sun', dark: 'moon' };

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

/** @returns {Markup} The identity and action rows */
const UserFooter = () =>
  html`<div class="footer-user"><${FooterIdentity} /></div>
    <div class="footer-actions control-row" data-size="small">
      <${Bell} />
      ${chatAvailable() ? html`<${ChatButton} class="small" />` : null}
      <${IconButton}
        tooltip=${THEME_TEXT[theme.value]}
        label="Change theme"
        icon=${THEME_ICONS[theme.value]}
        onClick=${cycleTheme}
      />
      <${IconButton} label="Sign out" icon="logout" onClick=${signOutOrToast} />
    </div>`;

/**
 * Connection state and this node, then who is signed in with the theme and
 * sign-out buttons.
 *
 * @returns {Markup} The sidebar footer
 */
export const SidebarFooter = () =>
  html`<div class="sidebar-footer">
    <${NodeBlock} />
    <${UserFooter} />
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
    if (first.current) {
      first.current = false;

      return;
    }

    setNavOpen(false);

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
 * @param {() => void} closeNav - Closes the navigation and restores focus
 * @returns {void}
 */
const useEscapeCloses = (navOpen, closeNav) => {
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
        closeNav();
      }
    };
    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen, closeNav]);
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
 * The sidebar's home link and layout control.
 *
 * @param {{ compact: boolean, onToggle: () => void }} props - Sidebar layout
 * @returns {Markup} The sidebar heading
 */
const SidebarHeading = ({ compact, onToggle }) => {
  const layoutLabel = compact ? 'Expand sidebar' : 'Collapse sidebar';
  return html`<div class="sidebar-heading">
    <${Tooltip}
      content=${compact && 'Vespiary home'}
      description=${null}
      toggleOnClick=${false}
    >
      <a class="brand" href=${href('/')}>
        <img src="/ui/favicon.svg" alt="" />
        <span class=${compact ? 'sr-only' : undefined}
          >Vespiary<small
            >${authState.value?.instance.name ?? 'Vespiary'}</small
          ></span
        >
      </a>
    <//>
    <${Tooltip} content=${layoutLabel} toggleOnClick=${false}>
      <button
        type="button"
        class="ghost icon small"
        aria-label=${layoutLabel}
        aria-controls="main-navigation"
        aria-expanded=${!compact}
        onClick=${onToggle}
      >
        <${Icon} name=${compact ? 'panel-open' : 'panel-close'} />
      </button>
    <//>
  </div>`;
};

/**
 * Opens the drawer on small screens. While it is closed, a dot and the tooltip
 * sum up the queues it hides.
 *
 * @param {{ buttonRef: import('preact').Ref<HTMLButtonElement>, open: boolean, onOpen: () => void }} props
 * - Where to keep the button, whether the drawer is open and how to open it
 * @returns {Markup} The menu button
 */
const MenuButton = ({ buttonRef, open, onOpen }) => {
  const merges = useMergeQueue().data;
  const { active, tone, mergeText } = queueCounts(status.value?.jobs, merges);
  const jobText = active ? plural(active, 'active job') : '';
  const summary = open ? '' : [jobText, mergeText].filter(Boolean).join('. ');

  return html`<${Tooltip}
    content=${summary || 'Open navigation'}
    toggleOnClick=${false}
  >
    <button
      ref=${buttonRef}
      type="button"
      class="ghost icon"
      aria-label="Open navigation"
      aria-expanded=${open}
      aria-controls="sidebar"
      onClick=${onOpen}
    >
      <${Icon} name="menu" />
      ${summary && html`<span class="merge-dot" data-tone=${tone}></span>`}
    </button>
  <//>`;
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
  const [compact, setCompact] = useState(false);
  const navToggle = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const closeNav = useCallback(() => {
    setNavOpen(false);
    navToggle.current?.focus();
  }, []);
  usePageFocus(setNavOpen);
  useEscapeCloses(navOpen, closeNav);
  const chat = chatAvailable();
  useChat(chat);

  return html`<div
    class="shell"
    data-nav=${navOpen ? 'open' : 'closed'}
    data-sidebar=${compact ? 'compact' : 'expanded'}
    data-chat=${chat && chatOpen.value ? 'open' : 'closed'}
  >
    <a class="skip-link" href="#main" onClick=${skipToContent}
      >Skip to content</a
    >
    <div class="topbar">
      <${MenuButton}
        buttonRef=${navToggle}
        open=${navOpen}
        onOpen=${() => setNavOpen(true)}
      />
      <strong>${authState.value?.instance.name ?? 'Vespiary'}</strong>
      ${chat ? html`<${ChatButton} class="topbar-chat" />` : null}
      <${Bell} />
    </div>
    ${navOpen ? html`<button type="button" class="scrim" aria-label="Close navigation" onClick=${closeNav}></button>` : null}
    <aside class="sidebar" id="sidebar" data-tooltip-viewport>
      <${SidebarHeading}
        compact=${compact}
        onToggle=${() => setCompact(!compact)}
      />
      <${Navigation} compact=${compact} />
      <${SidebarFooter} />
    </aside>
    ${chat ? html`<${ChatDock} key=${chatIdentity.value} />` : null}
    <${Notifications} key=${chatIdentity.value} />
    <main class="main" id="main" tabindex="-1">${children}</main>
    <${JobPalette} />
  </div>`;
};
