import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Where a navigation key moves in a tab list.
 *
 * @param {string} key - The pressed key
 * @param {number} index - Index of the selected tab
 * @param {number} count - Number of tabs
 * @returns {number | null} Index of the tab to select, or null for keys that do
 * not move
 */
const moveTo = (key, index, count) => {
  switch (key) {
    case 'ArrowRight':
      return (index + 1) % count;
    case 'ArrowLeft':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
};

/**
 * Marks the ends a tab list scrolls past, which the stylesheet fades out:
 * `data-more` holds `start`, `end`, both or nothing.
 *
 * @param {HTMLElement} list - The tab list
 * @returns {void}
 */
export const markOverflow = list => {
  const more = [];
  if (list.scrollLeft > 1) {
    more.push('start');
  }
  if (list.scrollLeft + list.clientWidth < list.scrollWidth - 1) {
    more.push('end');
  }

  const value = more.join(' ');
  if (value) {
    list.dataset.more = value;
  } else {
    delete list.dataset.more;
  }
};

/**
 * Keeps a tab list's `data-more` current as it scrolls or resizes, and as
 * tabs come, go or change width. A ref callback, so the list needs no hooks.
 *
 * @param {HTMLElement} list - The tab list
 * @returns {() => void} Stops watching it
 */
const fadeEnds = list => {
  /** Marks the ends the list scrolls past now. */
  const mark = () => markOverflow(list);
  const resized = new ResizeObserver(mark);
  /** Watches the list and each of its tabs, and marks it now. */
  const watch = () => {
    resized.observe(list);
    for (const tab of list.children) {
      resized.observe(tab);
    }
    mark();
  };
  const changed = new MutationObserver(watch);
  watch();
  changed.observe(list, { childList: true });
  list.addEventListener('scroll', mark, { passive: true });

  return () => {
    resized.disconnect();
    changed.disconnect();
    list.removeEventListener('scroll', mark);
  };
};

/**
 * Accessible tablist (arrow keys, Home and End move between tabs).
 *
 * @param
 * {{ tabs: { id: string, label: Markup }[], value: string, onChange: (id: string) => void, label: string }}
 * props - The tabs, the selected id, the change handler and the list's
 * accessible name
 * @returns {Markup} The tab list
 */
export const Tabs = ({ tabs, value, onChange, label }) => {
  /** @param {KeyboardEvent} event - A key pressed on a tab */
  const onKeyDown = event => {
    const index = tabs.findIndex(tab => tab.id === value);
    const next = moveTo(event.key, index, tabs.length);
    if (next === null) {
      return;
    }

    event.preventDefault();
    const tab = tabs[next];
    if (!tab) {
      return;
    }

    onChange(tab.id);
    const list = /** @type {HTMLElement} */ (event.currentTarget);
    /** @type {HTMLElement | null} */ (
      list.querySelector(`[data-tab="${tab.id}"]`)
    )?.focus();
  };

  return html`<div
    ref=${fadeEnds}
    class="tabs"
    role="tablist"
    aria-label=${label}
    onKeyDown=${onKeyDown}
  >
    ${tabs.map(
      tab =>
        html`<button
          type="button"
          role="tab"
          id=${`tab-${tab.id}`}
          data-tab=${tab.id}
          aria-selected=${tab.id === value ? 'true' : 'false'}
          aria-controls=${`panel-${tab.id}`}
          tabindex=${tab.id === value ? 0 : -1}
          onClick=${() => onChange(tab.id)}
        >
          ${tab.label}
        </button>`
    )}
  </div>`;
};

/**
 * The panel of the selected tab.
 *
 * @param {{ id: string, children: Markup }} props - Id of the tab it belongs
 * to, and its content
 * @returns {Markup} The tab panel
 */
export const TabPanel = ({ id, children }) =>
  html`<div
    role="tabpanel"
    id=${`panel-${id}`}
    aria-labelledby=${`tab-${id}`}
    tabindex="0"
  >
    ${children}
  </div>`;
