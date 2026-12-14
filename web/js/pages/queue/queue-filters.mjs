import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The project and state filters of the queue, kept in the URL.
 *
 * @param
 * {{ projects: any[], project: string, state: string, states: string[] }} props
 * - Projects to pick from, the picked project and state, and the states of the
 * view
 * @returns {Markup} The filter row
 */
export const QueueFilters = ({ projects, project, state, states }) =>
  html`<div class="row" role="group" aria-label="Filters">
    <label class="row small">
      Project
      <select
        value=${project}
        onChange=${(/** @type {any} */ event) => setQuery({ project: event.currentTarget.value })}
      >
        <option value="">All projects</option>
        ${projects.map(item => html`<option value=${item.name}>${item.name}</option>`)}
      </select>
    </label>
    <label class="row small">
      State
      <select
        value=${state}
        onChange=${(/** @type {any} */ event) => setQuery({ state: event.currentTarget.value })}
      >
        ${states.map(item => html`<option value=${item}>${item || 'Any'}</option>`)}
      </select>
    </label>
  </div>`;
