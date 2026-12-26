import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

import { chatAvailable, chatIdentity, chatOpen } from '../lib/chat/state.mjs';
import { RELEASES_URL } from '../lib/constants.mjs';
import { plural } from '../lib/format.mjs';
import { useMedia } from '../lib/hooks.mjs';
import { classes, html } from '../lib/html.mjs';
import { useKeepFocus } from '../lib/list-focus.mjs';
import { CONNECTION_TEXT, connection } from '../lib/live.mjs';
import { queueCounts } from '../lib/merge-queue.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { href, location } from '../lib/router.mjs';
import { authState, signOut } from '../lib/session.mjs';
import { status } from '../lib/status.mjs';
import { cycleTheme, theme } from '../lib/theme.mjs';
import { toastError } from '../lib/toast.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { useChat } from './chat/dock.mjs';
import { ChatButton, ChatDock } from './chat/panel.mjs';
import { Icon } from './icons.mjs';
import { JobPalette } from './job-palette.mjs';
import { Navigation } from './navigation.mjs';
import { Bell, Notifications } from './notifications.mjs';
import { Tooltip } from './tooltip.mjs';
import { FooterIdentity } from './user-link.mjs';

/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { RefObject } from 'preact' */
/** @import { Ref } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

const THEME_TEXT = {
  system: 'Theme: system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};
const THEME_ICONS = { system: 'monitor', light: 'sun', dark: 'moon' };

/**
 * This node: the event stream's state as a dot, its name and version, and
 * its mode and role. Unless the stream is live, the state's word follows the
 * dot where no name does, and leads the second line otherwise; screen readers
 * always hear it.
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
  const word = state === 'open' ? null : CONNECTION_TEXT[state];

  return html`<div class="footer-node">
    <div class="footer-node-line">
      <span role="status" class=${classes('live-indicator', state)}>
        <span class="live-dot" aria-hidden="true"></span>
        <span class=${!node && word ? undefined : 'sr-only'}
          >${CONNECTION_TEXT[state]}</span
        >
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
      node
        ? html`<div class="footer-tags">
            ${word && html`<span class=${classes('live-indicator', state)} aria-hidden="true">${word}</span>`}
            ${tags.map(tag => html`<span>${tag}</span>`)}
          </div>`
        : null
    }
  </div>`;
};

/**
 * @param {{ drawer?: boolean }} props - Whether the top bar already holds the
 * bell and the chat
 * @returns {Markup} The identity and action rows
 */
const UserFooter = ({ drawer }) =>
  html`<div class="footer-user"><${FooterIdentity} /></div>
    <div class="footer-actions control-row" data-size="small">
      ${drawer ? null : html`<${Bell} />`}
      ${!drawer && chatAvailable() ? html`<${ChatButton} class="small" />` : null}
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
 * @param {{ drawer?: boolean }} props - Whether it ends the drawer of a small
 * screen
 * @returns {Markup} The sidebar footer
 */
export const SidebarFooter = ({ drawer }) =>
  html`<div class="sidebar-footer">
    <${NodeBlock} />
    <${UserFooter} drawer=${drawer} />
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
 * The control beside the home link: it closes the drawer of a small screen,
 * and collapses the sidebar elsewhere.
 *
 * @param {{ compact: boolean, onToggle: () => void, onClose?: () => void }} props
 * - Sidebar layout, and what closes the drawer
 * @returns {Markup} The button
 */
const SidebarControl = ({ compact, onToggle, onClose }) =>
  onClose
    ? html`<${IconButton}
        label="Close navigation"
        icon="close"
        onClick=${onClose}
      />`
    : html`<${IconButton}
        label=${compact ? 'Expand sidebar' : 'Collapse sidebar'}
        icon=${compact ? 'panel-open' : 'panel-close'}
        aria-controls="main-navigation"
        expanded=${!compact}
        onClick=${onToggle}
      />`;

/**
 * The sidebar's home link and layout control.
 *
 * @param {Parameters<typeof SidebarControl>[0]} props - Sidebar layout
 * @returns {Markup} The sidebar heading
 */
const SidebarHeading = props => {
  const { compact } = props;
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
    <${SidebarControl} ...${props} />
  </div>`;
};

/**
 * Opens the drawer on small screens. While it is closed, a dot and the tooltip
 * sum up the queues it hides.
 *
 * @param {{ buttonRef: Ref<HTMLButtonElement>, open: boolean, onOpen: () => void }} props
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

/** Where the sidebar is a drawer over the page, as in the stylesheet. */
const SMALL_SCREEN = '(max-width: 900px)';

/**
 * The navigation as a drawer on a small screen. It behaves like a dialog:
 * opening it moves focus to its first page, and closing it gives focus back
 * to the menu button. Returns the drawer's state, what changes it, and refs for
 * its button and itself.
 *
 * @param {boolean} small - Whether the screen shows the drawer at all
 * @returns {{ open: boolean; setOpen: Dispatch<StateUpdater<boolean>>; close: () => void; toggle: RefObject<HTMLButtonElement | null>; sidebar: RefObject<HTMLElement | null> }} The open, set open, close and toggle.
 */
const useDrawer = small => {
  const [wanted, setOpen] = useState(false);
  const open = wanted && small;
  const toggle = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const sidebar = useRef(/** @type {HTMLElement | null} */ (null));
  const close = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }, []);
  useEscapeCloses(open, close);
  useEffect(() => {
    if (open) {
      /** @type {HTMLElement | null | undefined} */ (
        sidebar.current?.querySelector('nav a')
      )?.focus();
    }
  }, [open]);

  return { open, setOpen, close, toggle, sidebar };
};

/**
 * The signed-in frame: skip link, top bar and sidebar on small screens, and the
 * page.
 *
 * @param {{ children: Markup }} props - The page
 * @returns {Markup} The shell
 */
export const Shell = ({ children }) => {
  const [collapsed, setCollapsed] = useState(false);
  const small = useMedia(SMALL_SCREEN);
  const compact = collapsed && !small;
  const { open, setOpen, close, toggle, sidebar } = useDrawer(small);
  usePageFocus(setOpen);
  useKeepFocus();
  const chat = chatAvailable();
  useChat(chat);

  return html`<div
    class="shell"
    data-nav=${open ? 'open' : 'closed'}
    data-sidebar=${compact ? 'compact' : 'expanded'}
    data-chat=${chat && chatOpen.value ? 'open' : 'closed'}
  >
    <a class="skip-link" href="#main" onClick=${skipToContent}
      >Skip to content</a
    >
    <div class="topbar" inert=${open}>
      <${MenuButton}
        buttonRef=${toggle}
        open=${open}
        onOpen=${() => setOpen(true)}
      />
      <strong>${authState.value?.instance.name ?? 'Vespiary'}</strong>
      ${chat ? html`<${ChatButton} class="topbar-chat" />` : null}
      <${Bell} />
    </div>
    ${open ? html`<div class="scrim" onClick=${close}></div>` : null}
    <aside ref=${sidebar} class="sidebar" id="sidebar">
      <${SidebarHeading}
        compact=${compact}
        onToggle=${() => setCollapsed(!collapsed)}
        onClose=${small ? close : undefined}
      />
      <${Navigation} compact=${compact} />
      <${SidebarFooter} drawer=${small} />
    </aside>
    ${chat ? html`<${ChatDock} key=${chatIdentity.value} />` : null}
    <${Notifications} key=${chatIdentity.value} />
    <main class="main" id="main" tabindex="-1" inert=${open}>${children}</main>
    <${JobPalette} />
  </div>`;
};
