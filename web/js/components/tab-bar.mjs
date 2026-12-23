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
 * Tabs with an action at the end of their row, such as adding another of
 * what the tabs show. Tabs that do not fit scroll sideways and the action
 * stays put. Without an action, such as for
 * someone who may not take it, the row has the tabs only.
 *
 * @param
 * {{ label: string, tabs: { id: string, label: Markup }[], value: string, onChange: (id: string) => void, action?: TabBarAction | null }}
 * props - The tab list's accessible name, the tabs, the selected id, the
 * change handler and the action
 * @returns {Markup} The tab row
 */
export const TabBar = ({ label, tabs, value, onChange, action }) =>
  html`<div class="tab-bar">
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
