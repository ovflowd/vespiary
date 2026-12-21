import { expect, fireEvent, fn, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CommandList } from '../chat/command-picker.mjs';
import { Composer } from '../chat/composer.mjs';
import { ReferenceSuggestions } from '../chat/reference-suggestions.mjs';
import { IssuePicker } from '../reference-picker.mjs';
import { ReferenceTextarea } from '../reference-textarea.mjs';

/** @import {Reference} from '../../lib/references.d.ts' */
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

/** @type {import('@storybook/preact-vite').Meta<typeof IssuePicker>} */
export default {
  title: 'Components/ReferencePicker',
  component: IssuePicker,
  subcomponents: { CommandList, ReferenceSuggestions, ReferenceTextarea },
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

const debounceSearch = fn(
  async (
    /** @type {import('../../lib/references.d.ts').ReferenceSearch} */ _query
  ) => [item]
);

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
