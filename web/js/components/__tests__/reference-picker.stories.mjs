import { useState } from 'preact/hooks';
import { expect, fireEvent, fn, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CommandList } from '../chat/command-picker.mjs';
import { Composer } from '../chat/composer.mjs';
import { ReferenceSuggestions } from '../chat/reference-suggestions.mjs';
import { JobLinkFields, linkFields } from '../forms/job-links.mjs';
import { IssuePicker } from '../reference-picker.mjs';
import { ReferenceTextarea } from '../reference-textarea.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta } from '@storybook/preact-vite' */
/** @import { Reference, ReferenceSearch } from '../../lib/references.d.ts' */
/** @type {Reference} */
const item = {
  title: 'Add reference suggestions',
  url: 'https://github.com/acme/demo/issues/42',
  state: 'open',
  host: 'github',
  path: 'acme/demo',
  kind: 'issue',
  key: '42',
};

/** @type {Meta<typeof IssuePicker>} */
export default {
  title: 'Components/ReferencePicker',
  component: IssuePicker,
  subcomponents: {
    CommandList,
    JobLinkFields,
    ReferenceSuggestions,
    ReferenceTextarea,
  },
  args: { selected: [], onPick: () => {}, load: async () => [item] },
};

export const IssueSearch = {
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'Linked issues' }),
      'refer'
    );
    const result = await canvas.findByRole('button', { name: /demo#42/ });
    await expect(result).toBeVisible();
  },
};

export const IssueAutocomplete = {
  render: () =>
    html`<${Composer}
      canAttach=${false}
      onSend=${async () => {}}
      referenceSearch=${async () => [item]}
    />`,
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    const field = canvas.getByRole('textbox', { name: 'Message' });
    await userEvent.type(field, 'Fix acme/demo#4');
    const option = await canvas.findByRole('option');
    await expect(option).toHaveTextContent('demo#42');
    await userEvent.keyboard('{Enter}');
    await expect(field).toHaveValue(`Fix ${item.url} `);
  },
};

export const PeopleAutocomplete = {
  render: () =>
    html`<${Composer}
      canAttach=${false}
      onSend=${async () => {}}
      referenceSearch=${async () => [
        {
          id: 'pe_test',
          title: 'Alice',
          roles: ['Owner'],
          url: '#/profile/pe_test',
        },
      ]}
    />`,
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    const field = canvas.getByRole('textbox', { name: 'Message' });
    await userEvent.type(field, '@Al');
    const option = await canvas.findByRole('option');
    await expect(option).toHaveTextContent('Owner');
  },
};

const debounceSearch = fn(async (/** @type {ReferenceSearch} */ _query) => [
  item,
]);

export const DebouncedSearch = {
  beforeEach: () => {
    debounceSearch.mockClear();
  },
  render: () =>
    html`<${Composer}
      canAttach=${false}
      onSend=${async () => {}}
      referenceSearch=${debounceSearch}
    />`,
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    const field = canvas.getByRole('textbox', { name: 'Message' });
    fireEvent.input(field, { target: { value: '#' } });
    fireEvent.input(field, { target: { value: '#4' } });
    fireEvent.input(field, { target: { value: '#42' } });
    await canvas.findByRole('option');
    await expect(debounceSearch).toHaveBeenCalledTimes(1);
    await expect(debounceSearch.mock.calls[0]?.[0]).toMatchObject({ q: '42' });
  },
};

/**
 * The issue and grouping fields, with the links they add to a queued job.
 * @returns {VNode} Markup for the job link fields.
 */
const LinkForm = () => {
  const [draft, setDraft] = useState({
    project: 'demo',
    board: '',
    milestone: '',
  });
  const [issues, setIssues] = useState(/** @type {Reference[]} */ ([item]));
  /**
   * @param {string} key - Draft field
   * @returns {(value: string) => void} A setter bound to the given draft key.
   */
  const set = key => (/** @type {string} */ value) =>
    setDraft(current => ({ ...current, [key]: value }));
  return html`<${JobLinkFields}
      draft=${draft}
      set=${set}
      form=${{ issues, setIssues }}
    />
    <output>${JSON.stringify(linkFields(draft, issues))}</output>`;
};

export const JobLinks = {
  render: () => html`<${LinkForm} />`,
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'Board (optional)' }),
      'Roadmap'
    );
    const output = canvas.getByRole('status');
    await expect(output).toHaveTextContent('"board":"Roadmap"');
    await userEvent.click(
      canvas.getByRole('button', { name: /^Remove .*demo#42$/ })
    );
    await expect(output).toHaveTextContent('"issues":[]');
  },
};
