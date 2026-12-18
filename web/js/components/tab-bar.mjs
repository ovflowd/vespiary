import { useEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';
import { Tabs } from './tabs.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {object} TabBarAction
 * @property {string} label - What it does, e.g. `Add orchestrator`
 * @property {string} icon - Its icon, all a phone shows of it
 * @property {() => void} onClick - Does it
 */

/**
 * Scrolls a tab list sideways so that its selected tab shows whole. Only the
 * list moves: `scrollIntoView` would scroll the page too.
 *
 * @param {Element} list - The tab list
 * @returns {void}
 */
const revealSelected = list => {
  const tab = list.querySelector('[aria-selected="true"]');
  if (!tab) {
    return;
  }

  const rect = list.getBoundingClientRect();
  // Clear of the 2rem end fades. At the row's true ends the scroll stops
  // short of that, and no fade is drawn there.
  const fade =
    2 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const shown = { left: rect.left + fade, right: rect.right - fade };
  const box = tab.getBoundingClientRect();
  // Whole pixels, so a fraction of the tab's edge is never left out. A tab
  // wider than the row keeps its start in view: its name is what matters.
  if (box.left < shown.left) {
    list.scrollLeft -= Math.ceil(shown.left - box.left);
  } else if (box.right > shown.right) {
    list.scrollLeft += Math.floor(
      Math.min(box.right - shown.right, box.left - shown.left)
    );
  }
};

/**
 * Tabs with an action at the end of their row, such as adding another of
 * what the tabs show. Tabs that do not fit scroll sideways, the selected one
 * kept in view, and the action stays put. Without an action, such as for
 * someone who may not take it, the row has the tabs only.
 *
 * @param
 * {{ label: string, tabs: { id: string, label: Markup }[], value: string, onChange: (id: string) => void, action?: TabBarAction | null }}
 * props - The tab list's accessible name, the tabs, the selected id, the
 * change handler and the action
 * @returns {Markup} The tab row
 */
export const TabBar = ({ label, tabs, value, onChange, action }) => {
  const bar = useRef(/** @type {HTMLDivElement | null} */ (null));
  useEffect(() => {
    const list = bar.current?.querySelector('[role="tablist"]');
    if (!list) {
      return undefined;
    }

    /** Shows the selected tab whole again. */
    const reveal = () => revealSelected(list);
    reveal();
    // Widths settle after the first paint (web fonts, a badge that changes
    // state), which would leave the selected tab cut off again.
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    for (const tab of list.querySelectorAll('[role="tab"]')) {
      observer.observe(tab);
    }

    /** Reveals it once the page's fonts have loaded. */
    const afterFonts = async () => {
      await document.fonts?.ready;
      reveal();
    };
    void afterFonts();

    return () => observer.disconnect();
  }, [value, tabs.length]);

  return html`<div class="tab-bar" ref=${bar}>
    <${Tabs} label=${label} tabs=${tabs} value=${value} onChange=${onChange} />
    ${
      action
        ? html`<button
            type="button"
            class="ghost small"
            onClick=${action.onClick}
          >
            <${Icon} name=${action.icon} /><span class="tab-bar-text"
              >${action.label}</span
            >
          </button>`
        : null
    }
  </div>`;
};

/**
 * A tab's name with a state beside it, such as an orchestrator's. Screen
 * readers hear the two apart: "main, working".
 *
 * @param {{ name: string, children: Markup }} props - The name, and the state
 * as a badge
 * @returns {Markup} The label
 */
export const TabLabel = ({ name, children }) =>
  html`<span class="tab-label"
    ><span>${name}<span class="tab-label-sep">, </span></span>${children}</span
  >`;
