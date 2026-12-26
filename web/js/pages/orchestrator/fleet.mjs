import { Notice } from '../../components/notice.mjs';
import { TabBar, TabLabel } from '../../components/tab-bar.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { html } from '../../lib/html.mjs';
import { navigate } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The orchestrator the section's own fields configure; it is never removed. */
export const MAIN = 'main';

/**
 * Where an orchestrator's tab of the Orchestrators page is.
 *
 * @param {string} id - The orchestrator
 * @returns {string} The dashboard path
 */
export const orchestratorPath = id => `/orchestrator/${encodeURIComponent(id)}`;

/**
 * Opens another orchestrator's tab. Its path replaces the current one, so
 * moving along the tabs leaves no trail in the history, and focus stays on
 * the tab instead of going to the page heading.
 *
 * @param {string} id - The orchestrator
 * @returns {void}
 */
export const showTab = id =>
  navigate(orchestratorPath(id), { replace: true, keepFocus: true });

/**
 * The orchestrator whose tab is open: the one the path names, else main (the
 * name may be gone), else the first.
 *
 * @param {any[]} items - GET /orchestrators' list
 * @param {string} id - The orchestrator the path names
 * @returns {any} Its status, or undefined before the list loads
 */
export const openTab = (items, id) =>
  items.find(item => item.id === id) ??
  items.find(item => item.id === MAIN) ??
  items[0];

/**
 * Says that the orchestrator a link named is not there (any more).
 *
 * @param {{ id: string, shown: string }} props - The missing one and the one
 * shown instead
 * @returns {Markup} The notice
 */
export const MissingNotice = ({ id, shown }) =>
  html`<${Notice} tone="warn" role="status">
    <p>There is no orchestrator named ${id}; this is ${shown}.</p>
  <//>`;

/**
 * The one state a tab shows: a usage-limit pause or a switched-off
 * orchestrator says more than the session state behind it. Both are in the
 * warning tone the State card gives them.
 *
 * @param {{ item: any }} props - The orchestrator's status
 * @returns {Markup} The badge
 */
export const FleetState = ({ item }) => {
  if (item.usageLimited) {
    return html`<${Badge} tone="warn">Usage limit<//>`;
  }

  if (item.enabled === false) {
    return html`<${Badge} tone="warn">Disabled<//>`;
  }

  return html`<${StateBadge} state=${item.state} />`;
};

/**
 * One tab per orchestrator, named with its state, and the button that adds
 * another at the end of the row.
 *
 * @param
 * {{ items: any[], selected: string, onSelect: (id: string) => void, onAdd?: (() => void) | null }}
 * props - GET /orchestrators' list, the shown orchestrator and the handlers;
 * no add button without `onAdd`
 * @returns {Markup} The tab row
 */
export const FleetTabs = ({ items, selected, onSelect, onAdd }) =>
  html`<${TabBar}
    label="Orchestrators"
    tabs=${items.map(item => ({
      id: item.id,
      label: html`<${TabLabel} name=${item.id}
        ><${FleetState} item=${item}
      /><//>`,
    }))}
    value=${selected}
    onChange=${onSelect}
    action=${onAdd ? { label: 'Add orchestrator', icon: 'plus', onClick: onAdd } : null}
  />`;

/**
 * How new work is shared out, once there is more than one orchestrator to
 * share it.
 *
 * @param {{ routing?: string, count: number }} props - The routing setting
 * and how many orchestrators there are
 * @returns {Markup} The note
 */
export const RoutingNote = ({ routing, count }) =>
  routing && count > 1
    ? html`<p class="muted small routing-note">
        New requests and finished jobs go to the
        ${
          routing === 'round-robin'
            ? 'next orchestrator in turn'
            : 'one holding the least'
        };
        one paused on a usage limit hands its share to the others.
      </p>`
    : null;
