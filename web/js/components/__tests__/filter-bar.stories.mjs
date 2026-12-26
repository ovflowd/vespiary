import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { SearchField } from '../fields/search-field.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FilterBar } from '../list-controls.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * Filters that apply as they change, with a count at the end.
 *
 * @returns {any} The filter row
 */
const LiveFilters = () => {
  const [state, setState] = useState('');

  return html`<${FilterBar}
    summary=${html`<span class="muted small">12 jobs</span>`}
  >
    <${SelectField}
      label="Project"
      value=""
      onChange=${() => {}}
      options=${[{ value: '', label: 'All projects' }]}
    />
    <${SelectField}
      label="State"
      value=${state}
      onChange=${setState}
      options=${['', 'queued', 'running'].map(item => ({ value: item, label: item || 'Any' }))}
    />
  <//>`;
};

/**
 * The queue's filters: selects and a search that applies as typing pauses.
 *
 * @returns {any} The filter row
 */
const WithSearchField = () => {
  const [q, setQ] = useState('deploy');

  return html`<${FilterBar}
    summary=${html`<span class="muted small">3 jobs</span>`}
  >
    <${SelectField}
      label="Project"
      value=""
      onChange=${() => {}}
      options=${[{ value: '', label: 'All projects' }]}
    />
    <${SelectField}
      label="State"
      value=""
      onChange=${() => {}}
      options=${[{ value: '', label: 'Any' }]}
    />
    <${SearchField}
      label="Search jobs"
      value=${q}
      onChange=${setQ}
      placeholder="Title, prompt, id or branch"
    />
  <//>`;
};

/**
 * Filters applied by their submit button.
 *
 * @returns {any} The filter form
 */
const SubmittedFilters = () => {
  const [action, setAction] = useState('');

  return html`<${FilterBar} label="Audit log filters" onSubmit=${() => {}}>
    <${TextField}
      label="Action"
      value=${action}
      onInput=${setAction}
      placeholder="job.cancel"
    />
    <button type="submit">Filter</button>
  <//>`;
};

/** @type {Meta<typeof FilterBar>} */
export default {
  title: 'Navigation/FilterBar',
  component: FilterBar,
};

/** @type {StoryObj<typeof FilterBar>} */
export const AppliedAsTheyChange = { render: () => html`<${LiveFilters} />` };

/** @type {StoryObj<typeof FilterBar>} */
export const AppliedOnSubmit = { render: () => html`<${SubmittedFilters} />` };

/** @type {StoryObj<typeof FilterBar>} */
export const WithSearch = { render: () => html`<${WithSearchField} />` };
